import { describe, expect, it } from "vitest";
import { releaseProvenance } from "../__fixtures__/release-provenance";
import * as releases from "../release-manifest";

const digest = `sha256:${"a".repeat(64)}`;
describe("explicit release selection", () => {
  it.each(["stable", "main", "preview", "v0.1.0-alpha.1", "v2027.1.0", digest])(
    "resolves %s in the configured namespace",
    (selector) => {
      expect(
        releases.normalizeReleaseSelection(selector, "registry.example/team/release-manifest"),
      ).toMatchObject({
        kind: selector.startsWith("v")
          ? "version"
          : selector.startsWith("sha256:")
            ? "digest"
            : selector,
        manifestImage: `registry.example/team/release-manifest${selector.startsWith("sha256:") ? "@" : ":"}${selector.replace(/^v/, "")}`,
        imagePrefix: "registry.example/team",
      });
    },
  );
  it("keeps the Git tag as the expected identity when pulling a beta by image tag", () => {
    const selection = releases.normalizeReleaseSelection("v2027.1.0-beta.1");
    expect(selection).toMatchObject({
      manifestImage: "ghcr.io/openmapx/release-manifest:2027.1.0-beta.1",
      expectedVersion: "v2027.1.0-beta.1",
    });
    const beta = {
      ...manifest,
      release: "v2027.1.0-beta.1",
      product: {
        migrationLockSha256: "f".repeat(64),
        migrationCount: 2,
        upgradeOrigins: [],
        upgradeHistory: [],
        version: "2027.1.0-beta.1",
      },
    };
    releases.validateResolvedSelection(selection, beta, digest);
    releases.validateResolvedSelection(releases.normalizeReleaseSelection("preview"), beta, digest);
  });
  it("accepts stable and defaults to it, permitting only explicit local opt-out", () => {
    expect(releases.normalizeReleaseSelection()).toMatchObject({
      kind: "stable",
      manifestImage: "ghcr.io/openmapx/release-manifest:stable",
    });
    expect(releases.normalizeReleaseSelection("stable")).toMatchObject({
      kind: "stable",
      manifestImage: "ghcr.io/openmapx/release-manifest:stable",
    });
    expect(releases.normalizeReleaseSelection("local")).toEqual({ kind: "local" });
  });
  it.each([
    "",
    "latest",
    "v1.0",
    "v01.0.0",
    "v1.0.0-beta",
    "v0.1.0-alpha.01",
    "main;whoami",
    "sha256:bad",
  ])("rejects unsupported selector %j", (selector) => {
    expect(() => releases.normalizeReleaseSelection(selector)).toThrow();
  });
  it.each([
    "ghcr.io/team/release-manifest:main",
    "https://registry.example/team/release-manifest",
    "ghcr.io/team/../release-manifest",
    "ghcr.io/team/other",
  ])("rejects ambiguous repository %s", (repository) => {
    expect(() => releases.normalizeReleaseSelection("preview", repository)).toThrow();
  });
  it("freezes one pull digest and rejects missing or ambiguous output", () => {
    expect(
      releases.releaseDigestFromPull(`Digest: ${digest}\nStatus: Downloaded newer image`),
    ).toBe(digest);
    expect(() => releases.releaseDigestFromPull("downloaded")).toThrow();
    expect(() =>
      releases.releaseDigestFromPull(`Digest: ${digest}\nDigest: sha256:${"b".repeat(64)}`),
    ).toThrow();
  });
});

const manifest = {
  schemaVersion: 1 as const,
  release: `${"a".repeat(40)}-123`,
  images: Object.fromEntries(
    releases.RELEASE_IMAGE_NAMES.map((name) => [name, `ghcr.io/openmapx/${name}@${digest}`]),
  ) as releases.ReleaseManifest["images"],
  ...releaseProvenance(),
};
it("retains producer and actual reused image metadata in canonical authority", () => {
  const input = {
    ...manifest,
    producer: {
      repository: "OpenMapX/openmapx",
      workflowPath: ".github/workflows/ci.yml" as const,
      sourceRevision: "a".repeat(40),
      runId: 123,
      runAttempt: 1,
      event: "push" as const,
    },
    buildMetadata: {
      version: 1 as const,
      images: {
        api: {
          sourceRevision: "c".repeat(40),
          inputHash: "d".repeat(64),
          builtAt: "2026-10-17T10:00:00Z",
          coldRefreshedAt: "2026-10-17T10:00:00Z",
        },
      },
    },
  };
  expect(
    JSON.parse(
      releases.canonicalReleaseManifest(releases.parseReleaseManifest(JSON.stringify(input))),
    ),
  ).toEqual(input);
  expect(
    releases.canonicalReleaseManifest(releases.parseReleaseManifest(JSON.stringify(manifest))),
  ).toBe(JSON.stringify(manifest));
});
it("rejects selected named versions when the registry returns a different release", () => {
  expect(() =>
    releases.validateResolvedSelection(
      releases.normalizeReleaseSelection("v0.1.0-alpha.1"),
      manifest,
      digest,
    ),
  ).toThrow(/version/);
  expect(() =>
    releases.validateResolvedSelection(
      releases.normalizeReleaseSelection(`sha256:${"b".repeat(64)}`),
      manifest,
      digest,
    ),
  ).toThrow(/digest/);
});
it("refuses a prerelease or unnamed manifest on the stable channel and accepts a stable product release", () => {
  expect(() =>
    releases.validateResolvedSelection(
      releases.normalizeReleaseSelection("stable"),
      {
        ...manifest,
        release: "v2027.1.0-beta.1",
        product: {
          migrationLockSha256: "f".repeat(64),
          migrationCount: 2,
          upgradeOrigins: [],
          upgradeHistory: [],
          version: "2027.1.0-beta.1",
        },
      },
      digest,
    ),
  ).toThrow();
  expect(() =>
    releases.validateResolvedSelection(
      releases.normalizeReleaseSelection("stable"),
      manifest,
      digest,
    ),
  ).toThrow();
  expect(() =>
    releases.validateResolvedSelection(
      releases.normalizeReleaseSelection("stable"),
      {
        ...manifest,
        release: "v2027.1.0",
        product: {
          migrationLockSha256: "f".repeat(64),
          migrationCount: 2,
          upgradeOrigins: [],
          upgradeHistory: [],
          version: "2027.1.0",
        },
      },
      digest,
    ),
  ).not.toThrow();
});

describe("an unpublished stable channel", () => {
  it("recognizes the registry's missing-manifest answer", () => {
    expect(
      releases.isMissingReleaseManifestOutput(
        "Error response from daemon: manifest for ghcr.io/openmapx/release-manifest:stable not found: manifest unknown: manifest unknown",
      ),
    ).toBe(true);
    expect(releases.isMissingReleaseManifestOutput("manifest unknown")).toBe(true);
    expect(
      releases.isMissingReleaseManifestOutput("Error response from daemon: Get: dial tcp: timeout"),
    ).toBe(false);
  });

  it("refuses with the message that names the other channels", () => {
    const error = new releases.StableReleaseUnpublishedError();
    expect(error.errorClass).toBe("release_unpublished");
    expect(error.message).toBe(releases.STABLE_RELEASE_UNPUBLISHED_MESSAGE);
    expect(releases.STABLE_RELEASE_UNPUBLISHED_MESSAGE).toBe(
      "No stable release has been published yet. Choose `preview` to follow named prereleases or `main` for development builds.",
    );
  });
});

it("requires named upgrade evidence through a bare digest", () => {
  const selection = releases.normalizeReleaseSelection(digest);
  const candidate = { ...manifest, release: "v2027.1.0-beta.1" };
  for (const product of [
    undefined,
    { version: "2027.1.0-beta.1" },
    { version: "2027.1.0-beta.1", upgradeHistory: [], upgradeOrigins: ["unknown"] },
  ])
    expect(() =>
      releases.validateResolvedSelection(selection, { ...candidate, product }, digest),
    ).toThrow();
});
