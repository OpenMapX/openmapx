import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { classify } from "./admission";
import { assertReleaseApplicable } from "./configuration-release-preflight";

const readDatabaseFingerprint = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/server")>();
  return { ...actual, services: { ...actual.services, readDatabaseFingerprint } };
});

let infraDir: string;
beforeEach(() => {
  vi.stubEnv("OPENMAPX_RELEASE", "stable");
  infraDir = mkdtempSync(join(tmpdir(), "openmapx-release-applicable-"));
});
afterEach(() => {
  rmSync(infraDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  readDatabaseFingerprint.mockReset();
});

function release(version: string, digit: string, sourceSequence: number, migrationWhen: number) {
  return services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: `v${version}`,
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((name) => [
          name,
          `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      sourceSequence,
      databaseMigrationHead: {
        tag: `${String(sourceSequence).padStart(4, "0")}_head`,
        when: migrationWhen,
      },
      product: { version },
    }),
  );
}

async function newerCandidate() {
  await services.commitConfigurationGeneration({
    infraDir,
    services: [],
    input: {
      domain: "localhost",
      selectedRoots: [],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    release: release("1.2.0", "1", 12, 1_700_000_000_000),
  });
  const cached = services.cacheReleaseManifest(
    infraDir,
    release("1.3.0", "2", 13, 1_700_000_001_000),
    { ociDigest: `sha256:${"a".repeat(64)}` },
  );
  return { releaseId: cached.releaseId, manifestDigest: cached.manifestDigest };
}

it("refuses a candidate when the database cannot be read, after core's default retry", async () => {
  const selection = await newerCandidate();
  readDatabaseFingerprint.mockRejectedValue(new Error("Database fingerprint unavailable"));
  const refused = await assertReleaseApplicable(infraDir, selection, {
    signal: new AbortController().signal,
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(services.ReleaseRefusedError);
  expect((refused as services.ReleaseRefusedError).refusal.code).toBe("schema_older");
  expect((refused as Error).message).toMatch(/database could not be read/i);
  expect(classify(refused)).toEqual({ errorClass: "release_refused", statusCode: 409 });
  expect(readDatabaseFingerprint).toHaveBeenCalledTimes(1);
  expect(readDatabaseFingerprint.mock.calls[0]?.[1]).not.toHaveProperty("retryForMs");
});

it("refuses at once without retrying when the caller asks for no retry", async () => {
  const selection = await newerCandidate();
  readDatabaseFingerprint.mockRejectedValue(new Error("Database fingerprint unavailable"));
  const refused = await assertReleaseApplicable(infraDir, selection, {
    signal: new AbortController().signal,
    fingerprintRetryForMs: 0,
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(services.ReleaseRefusedError);
  expect(readDatabaseFingerprint.mock.calls[0]?.[1]).toMatchObject({ retryForMs: 0 });
});

it("checks the candidate against the database's schema", async () => {
  const selection = await newerCandidate();
  readDatabaseFingerprint.mockResolvedValue({
    newestMigrationAt: 1_700_000_002_000,
    extensionMigrations: { count: 0, newestAppliedAt: null },
  });
  await expect(assertReleaseApplicable(infraDir, selection)).rejects.toMatchObject({
    errorClass: "release_refused",
    refusal: { code: "schema_older" },
  });
  readDatabaseFingerprint.mockResolvedValue({
    newestMigrationAt: 1_700_000_000_000,
    extensionMigrations: { count: 0, newestAppliedAt: null },
  });
  await expect(assertReleaseApplicable(infraDir, selection)).resolves.toMatchObject({
    releaseId: "v1.3.0",
  });
});
