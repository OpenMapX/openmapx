import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseReleaseManifest, releaseManifestDigest } from "../services/release-manifest";
import {
  encodeReleaseRecord,
  parseReleaseProgress,
  parseUpdateStatusFile,
  RELEASE_HELPER_BUDGET_MS,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_ENTRY,
  RELEASE_HELPER_IMAGE_LABEL,
  RELEASE_HELPER_INTERFACE_VERSIONS,
  RELEASE_HELPER_MODES,
  RELEASE_HELPER_STOP_GRACE_MS,
  RELEASE_MIGRATION_LABEL,
  RELEASE_OUTCOMES,
  releaseAttemptRecordSchema,
  releasePlanAttemptSchema,
  releasePlanRecordSchema,
  releaseProgressSchema,
  releaseUpdateRecordSchema,
  updateStatusFileSchema,
} from "./release-helper-records";

const dir = new URL("./__fixtures__/release-helper-v1/", import.meta.url);
const raw = (name: string) => readFileSync(new URL(name, dir), "utf8");
const read = (name: string) => JSON.parse(raw(name));

function sha256SumsOf(directory: URL): string {
  return readdirSync(fileURLToPath(directory))
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(new URL(name, directory)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}

describe("release-helper interface version 1", () => {
  it("keeps the version-1 fixtures byte for byte", () => {
    // Frozen once released: a change here is a release-helper interface change.
    expect(sha256SumsOf(dir)).toBe(raw("SHA256SUMS"));
  });

  it("parses every fixture and ignores unknown fields", () => {
    expect(releaseUpdateRecordSchema.parse({ ...read("update.json"), later: 1 })).toMatchObject({
      version: 1,
      backupId: "pre-update-0193",
    });
    expect(releaseAttemptRecordSchema.parse(read("attempt-host-cli.json"))).toMatchObject({
      launchedBy: "host-cli",
      leaseChild: null,
    });
    expect(releaseAttemptRecordSchema.parse(read("attempt-apply.json"))).toMatchObject({
      mode: "apply",
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    expect(releasePlanAttemptSchema.parse(read("attempt-plan.json"))).toMatchObject({
      mode: "plan",
      to: { releaseId: "v1.0.1" },
    });
    expect(releasePlanRecordSchema.parse(read("plan.json")).recreate).toEqual([
      "postgis",
      "web",
      "api",
      "ops-agent",
    ]);
    expect(updateStatusFileSchema.parse(read("update-status.json")).state).toBe("failed");
    expect(parseUpdateStatusFile(read("update-status.json")).state).toBe("failed");
    expect(
      updateStatusFileSchema.parse({ ...read("update-status.json"), later: true }),
    ).toMatchObject({ outcome: "partial" });
  });

  it("names the canonical digest and the registry digest in update.json", () => {
    const manifest = parseReleaseManifest(
      readFileSync(
        new URL("../services/__fixtures__/release-manifest-v1.json", import.meta.url),
        "utf8",
      ),
      "ghcr.io/openmapx",
    );
    const update = releaseUpdateRecordSchema.parse(read("update.json"));
    expect(update.to.manifestDigest).toBe(`sha256:${releaseManifestDigest(manifest)}`);
    expect(update.to.ociDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(update.to.ociDigest).not.toBe(update.to.manifestDigest);
  });

  it("refuses an update whose manifest does not match its canonical digest", () => {
    const update = read("update.json");
    expect(() =>
      releaseUpdateRecordSchema.parse({
        ...update,
        to: { ...update.to, manifest: `${update.to.manifest} ` },
      }),
    ).toThrow();
  });

  it("parses a plan with a tag-and-digest reference and refuses one without a digest", () => {
    expect(releasePlanRecordSchema.parse(read("plan.json")).images).toContain(
      `ghcr.io/baosystems/postgis:18@sha256:${"d".repeat(64)}`,
    );
    expect(() =>
      releasePlanRecordSchema.parse({ ...read("plan.json"), images: ["busybox:latest"] }),
    ).toThrow();
  });

  it("bounds the manifest, the plan lists, the phase and the message", () => {
    const update = read("update.json");
    const manifest = "x".repeat(32769);
    expect(() =>
      releaseUpdateRecordSchema.parse({ ...update, to: { ...update.to, manifest } }),
    ).toThrow();
    const image = `ghcr.io/openmapx/api@sha256:${"a".repeat(64)}`;
    expect(() =>
      releasePlanRecordSchema.parse({ version: 1, images: Array(129).fill(image), recreate: [] }),
    ).toThrow();
    expect(() =>
      releasePlanRecordSchema.parse({ version: 1, images: [], recreate: Array(129).fill("api") }),
    ).toThrow();
    const progress = read("progress-committed.json");
    expect(() => releaseProgressSchema.parse({ ...progress, phase: "p".repeat(65) })).toThrow();
    expect(() => releaseProgressSchema.parse({ ...progress, message: "é".repeat(513) })).toThrow();
    expect(parseReleaseProgress({ ...progress, message: "é".repeat(513) }).message).toBeNull();
  });

  it("reads a progress file of a later release with an unknown phase and fields", () => {
    expect(parseReleaseProgress(read("progress-partial-later.json"))).toMatchObject({
      outcome: "partial",
      phase: "draining-queues",
      failedService: "api",
      services: [{ id: "postgis" }, { id: "api", phase: "health-timeout" }],
    });
  });

  it("records each service's final observation", () => {
    const [postgis, , api] = parseReleaseProgress(read("progress-committed.json")).services;
    expect(postgis).toEqual({
      id: "postgis",
      phase: "verified",
      imageId: `sha256:${"aaaa1111".repeat(8)}`,
      containerId: "1f".repeat(32),
      generation: "cfg1_kmzNClTz7fPYwP3h44VdRMtk756CRzx7RyH2yyI5SGA",
      state: "running",
      health: "healthy",
    });
    expect(api).toMatchObject({ state: "running", health: null });
    expect(parseReleaseProgress(read("progress-partial-later.json")).services[1]).toMatchObject({
      containerId: null,
      generation: null,
      state: null,
      health: null,
    });
  });

  it("reads an invalid observation field as null and keeps the service, and writes only valid ones", () => {
    const progress = read("progress-committed.json");
    const [first, ...rest] = progress.services;
    for (const broken of [
      { containerId: "abc" },
      { generation: "generations/x" },
      { state: "s".repeat(17) },
      { health: 42 },
    ]) {
      const services = [{ ...first, ...broken }, ...rest];
      const [key] = Object.keys(broken);
      const parsed = parseReleaseProgress({ ...progress, services }).services;
      expect(parsed).toHaveLength(rest.length + 1);
      expect(parsed[0]).toMatchObject({ id: "postgis", [key ?? ""]: null });
      expect(() => releaseProgressSchema.parse({ ...progress, services })).toThrow();
    }
  });

  it("is strict on version, updateId, attemptId, outcome and updatedAt", () => {
    const base = read("progress-committed.json");
    for (const broken of [
      { version: 2 },
      { updateId: "x" },
      { attemptId: 1 },
      { outcome: "finished" },
      { updatedAt: "yesterday" },
    ])
      expect(() => parseReleaseProgress({ ...base, ...broken })).toThrow();
  });

  it("ignores an unparsable optional field instead of refusing the file", () => {
    expect(
      parseReleaseProgress({
        ...read("progress-committed.json"),
        failedService: 42,
        services: "x",
      }),
    ).toMatchObject({ failedService: null, services: [] });
  });

  it("reads an update status a later release names as updating, and writes only known states", () => {
    const status = {
      version: 1,
      state: "draining",
      fromRelease: "v1.0.0",
      toRelease: "v1.1.0",
      outcome: null,
      updatedAt: "2026-12-01T05:00:00.000Z",
    };
    expect(parseUpdateStatusFile(status)).toMatchObject({ state: "updating", toRelease: "v1.1.0" });
    expect(parseUpdateStatusFile({ ...status, state: "none" }).state).toBe("none");
    expect(() => parseUpdateStatusFile({ ...status, state: 1 })).toThrow();
    expect(() => parseUpdateStatusFile({ ...status, version: 2 })).toThrow();
    expect(() => encodeReleaseRecord(updateStatusFileSchema, status)).toThrow();
  });

  it("refuses a plan or progress file of an interface version it does not know", () => {
    expect(() => releasePlanRecordSchema.parse({ ...read("plan.json"), version: 2 })).toThrow();
    expect(() =>
      releaseAttemptRecordSchema.parse({ ...read("attempt-apply.json"), version: 2 }),
    ).toThrow();
  });

  it("writes only known fields, in the fixture's bytes", () => {
    for (const [name, schema] of [
      ["update.json", releaseUpdateRecordSchema],
      ["attempt-apply.json", releaseAttemptRecordSchema],
      ["attempt-host-cli.json", releaseAttemptRecordSchema],
      ["attempt-plan.json", releasePlanAttemptSchema],
      ["plan.json", releasePlanRecordSchema],
      ["progress-committed.json", releaseProgressSchema],
      ["update-status.json", updateStatusFileSchema],
    ] as const) {
      expect(encodeReleaseRecord(schema, { ...read(name), later: 1 })).toBe(raw(name));
    }
    const later = read("progress-partial-later.json");
    expect(encodeReleaseRecord(releaseProgressSchema, later)).not.toContain("queueDrain");
    expect(encodeReleaseRecord(releaseProgressSchema, later)).not.toContain("restartCount");
    expect(encodeReleaseRecord(releaseProgressSchema, later)).not.toContain("checksum");
  });

  it("keeps the outcome set closed and the interface constants", () => {
    expect(RELEASE_OUTCOMES).toEqual([
      "committed",
      "contained",
      "rolled_back",
      "partial",
      "reverted",
      "unknown",
    ]);
    expect(RELEASE_HELPER_MODES).toEqual(["plan", "apply", "resolve", "finish", "revert"]);
    expect(RELEASE_HELPER_INTERFACE_VERSIONS).toEqual([1]);
    expect(RELEASE_HELPER_BUDGET_MS).toBe(86_400_000);
    expect(RELEASE_HELPER_STOP_GRACE_MS).toBe(3_600_000);
    expect(RELEASE_HELPER_IMAGE_LABEL).toBe("openmapx.release-helper.versions");
    expect(RELEASE_HELPER_CONTAINER_LABEL).toBe("openmapx.release-helper");
    expect(RELEASE_HELPER_ENTRY).toBe("dist/release-helper.mjs");
    expect(RELEASE_MIGRATION_LABEL).toBe("org.openmapx.migration");
  });
});
