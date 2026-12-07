import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalReleaseManifest,
  parseReleaseManifest,
  releaseImpacts,
  releaseManifestDigest,
  releaseUpgradeFloor,
} from "../release-manifest";

// Frozen once released: a change here is a manifest format change.
const PINNED_FIXTURE_DIGEST = "585d726a07de10db5aa6d9cf9d665acf56a6f38bd0e7942d3ad6e7c18b872b17";

const fixture = readFileSync(
  new URL("../__fixtures__/release-manifest-v1.json", import.meta.url),
  "utf8",
);

describe("release manifest v1 contract", () => {
  it("parses the frozen version-1 fixture with its ordering fields", () => {
    const manifest = parseReleaseManifest(fixture, "ghcr.io/openmapx");
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      sourceSequence: 4211,
      createdAt: "2026-12-01T04:23:00.000Z",
      upgradeFloor: {
        sourceSequence: 4000,
        release: "v1.0.0",
        reason: "Migration baseline squashed",
      },
    });
  });

  it("keeps the fixture's digest, so no release changes the canonical form", () => {
    expect(releaseManifestDigest(parseReleaseManifest(fixture, "ghcr.io/openmapx"))).toBe(
      PINNED_FIXTURE_DIGEST,
    );
  });

  it("places the ordering fields in the sorted remainder of the canonical form", () => {
    const canonical = canonicalReleaseManifest(parseReleaseManifest(fixture, "ghcr.io/openmapx"));
    expect(canonical.indexOf('"stateEpoch"')).toBeLessThan(canonical.indexOf('"createdAt"'));
    expect(canonical.indexOf('"createdAt"')).toBeLessThan(canonical.indexOf('"sourceSequence"'));
    expect(canonical.indexOf('"sourceSequence"')).toBeLessThan(canonical.indexOf('"upgradeFloor"'));
  });

  it("keeps unknown top-level fields in the digest", () => {
    const extra = JSON.stringify({ ...JSON.parse(fixture), laterField: { a: 1 } });
    expect(releaseManifestDigest(parseReleaseManifest(extra, "ghcr.io/openmapx"))).not.toBe(
      PINNED_FIXTURE_DIGEST,
    );
    expect(canonicalReleaseManifest(parseReleaseManifest(extra, "ghcr.io/openmapx"))).toContain(
      '"laterField"',
    );
  });

  it("parses a manifest whose upgradeFloor has an extra field and keeps it in the digest", () => {
    const raw = JSON.parse(fixture);
    const later = JSON.stringify({
      ...raw,
      upgradeFloor: { ...raw.upgradeFloor, minimumAgent: 3 },
    });
    expect(canonicalReleaseManifest(parseReleaseManifest(later, "ghcr.io/openmapx"))).toContain(
      '"minimumAgent":3',
    );
  });

  it("parses a manifest whose product.impacts holds 20 entries and an unknown value; releaseImpacts returns the valid ones", () => {
    const raw = JSON.parse(fixture);
    const impacts = ["security", "Breaking", 7, ...Array.from({ length: 17 }, (_, i) => `x${i}`)];
    const manifest = parseReleaseManifest(
      JSON.stringify({ ...raw, product: { ...raw.product, impacts } }),
      "ghcr.io/openmapx",
    );
    expect(releaseImpacts(manifest)).toEqual([
      "security",
      ...Array.from({ length: 15 }, (_, i) => `x${i}`),
    ]);
  });

  it("reads upgradeFloor tolerantly and truncates overlong reasons", () => {
    const raw = JSON.parse(fixture);
    const parsed = parseReleaseManifest(fixture, "ghcr.io/openmapx");
    expect(releaseUpgradeFloor(parsed)).toEqual({
      sourceSequence: 4000,
      release: "v1.0.0",
      reason: "Migration baseline squashed",
    });

    const withoutFloor = parseReleaseManifest(
      JSON.stringify({ ...raw, upgradeFloor: undefined }),
      "ghcr.io/openmapx",
    );
    expect(releaseUpgradeFloor(withoutFloor)).toBeNull();

    const malformed = parseReleaseManifest(
      JSON.stringify({
        ...raw,
        upgradeFloor: { sourceSequence: "4000", release: "1.0.0", reason: "r".repeat(600) },
      }),
      "ghcr.io/openmapx",
    );
    expect(releaseUpgradeFloor(malformed)).toEqual({
      sourceSequence: null,
      release: null,
      reason: "r".repeat(500),
    });

    const missingReason = parseReleaseManifest(
      JSON.stringify({ ...raw, upgradeFloor: { sourceSequence: 4000, release: "v1.0.0" } }),
      "ghcr.io/openmapx",
    );
    expect(releaseUpgradeFloor(missingReason)).toEqual({
      sourceSequence: 4000,
      release: "v1.0.0",
      reason: "",
    });
  });

  it("refuses schemaVersion 2, a missing sourceSequence and a missing createdAt", () => {
    const raw = JSON.parse(fixture);
    expect(() =>
      parseReleaseManifest(JSON.stringify({ ...raw, schemaVersion: 2 }), "ghcr.io/openmapx"),
    ).toThrow("Unsupported release lockfile schemaVersion");
    expect(() =>
      parseReleaseManifest(
        JSON.stringify({ ...raw, sourceSequence: undefined }),
        "ghcr.io/openmapx",
      ),
    ).toThrow("lacks sourceSequence");
    expect(() =>
      parseReleaseManifest(JSON.stringify({ ...raw, createdAt: undefined }), "ghcr.io/openmapx"),
    ).toThrow("lacks createdAt");
  });
});
