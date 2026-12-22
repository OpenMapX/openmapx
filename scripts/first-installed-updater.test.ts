import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  PROVIDER_POLICY_BASELINE,
  providerBaselineRefusal,
  updateRefusal,
} from "../packages/cli/src/lib/provider-baseline";
import { releaseProvenance } from "../packages/core/src/services/__fixtures__/release-provenance";
import {
  normalizeReleaseSelection,
  parseReleaseManifest,
  releaseManifestDigest,
  validateResolvedSelection,
} from "../packages/core/src/services/release-manifest";
import { privateCandidate, privateHistory } from "./fixtures/private-successor";
import { planProductRelease } from "./product-release-plan.mjs";
import { manifestSha256, upgradeHistory } from "./product-upgrades.mjs";

it("freezes the candidate SQL, writer and first installed reader at the same journal head", () => {
  const input = privateCandidate();
  const first = planProductRelease(input).manifest;
  expect(first.product.upgradeOrigins).toEqual([]);
  expect(first.databaseMigrationHead).toEqual(releaseProvenance().databaseMigrationHead);
  expect(first.databaseMigrationHead.when).toBe(PROVIDER_POLICY_BASELINE);
  expect(providerBaselineRefusal(1797885780452)?.code).toBe("schema_older");
  input.migrations.sql["0001_database_objects"] += " ";
  expect(() => planProductRelease(input)).toThrow(/migration/i);
});

it("keeps the original reader pinned after preparing a later release", () => {
  const input = privateCandidate((file: string) => {
    const contents = readFileSync(join(import.meta.dirname, "..", file), "utf8");
    if (file === "scripts/product-release.json") {
      return JSON.stringify({
        ...JSON.parse(contents),
        version: "2027.1.0-beta.2",
        upgradeOrigins: ["2027.1.0-beta.1"],
      });
    }
    const key = file.endsWith("_journal.json")
      ? "entries"
      : file.endsWith("released-migrations.json")
        ? "migrations"
        : null;
    if (!key) return contents;
    const value = JSON.parse(contents);
    value[key].push({ tag: "0002_future", when: PROVIDER_POLICY_BASELINE + 1 });
    return JSON.stringify(value);
  });
  const first = planProductRelease(input).manifest;
  expect(first.release).toBe("v2027.1.0-beta.1");
  expect(first.product.migrationCount).toBe(2);
  expect(first.databaseMigrationHead.when).toBe(PROVIDER_POLICY_BASELINE);
});

it("rehearses the first installed reader against a private append and alternate selections", () => {
  const { first, second, third, direct } = privateHistory();
  function read(candidate: typeof first, selector = candidate.release) {
    const manifest = parseReleaseManifest(JSON.stringify(candidate), "ghcr.io/openmapx");
    const digest = `sha256:${"d".repeat(64)}`;
    validateResolvedSelection(normalizeReleaseSelection(selector), manifest, digest);
    const manifestDigest = releaseManifestDigest(manifest);
    expect(manifestDigest).toBe(manifestSha256(candidate));
    return { manifest, manifestDigest };
  }
  const a = read(first),
    b = read(second, "preview");
  expect(updateRefusal({ current: a, candidate: b, fingerprint: null })).toBeNull();
  for (const selector of [third.release, `sha256:${"d".repeat(64)}`, "preview"]) {
    const c = read(third, selector);
    expect(updateRefusal({ current: a, candidate: c, fingerprint: null })).toMatchObject({
      code: "unsupported_origin",
      message: expect.stringContaining(second.release),
    });
    expect(updateRefusal({ current: b, candidate: c, fingerprint: null })).toBeNull();
    expect(
      updateRefusal({ current: a, candidate: read(direct, selector), fingerprint: null }),
    ).toBeNull();
  }
  expect(() => upgradeHistory([first, second], "2027.1.0", [], first)).toThrow(/migration/i);
  const unpublished = privateCandidate();
  unpublished.configuration = {
    ...unpublished.configuration,
    version: third.product.version,
    notesPath: "docs/docs/releases/2027.1.0-beta.3.md",
    upgradeOrigins: [second.product.version],
  };
  expect(() => planProductRelease(unpublished)).toThrow(/unpublished/i);
});
