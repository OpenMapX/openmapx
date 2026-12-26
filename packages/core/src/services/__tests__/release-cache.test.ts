import { chmodSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { releaseProvenance } from "../__fixtures__/release-provenance";
import {
  cachedReleases,
  cacheReleaseManifest,
  readCachedReleaseManifest,
  readCachedReleaseOciDigest,
  readCheckedConfigurationRelease,
  releaseCacheDirectory,
} from "../release-cache";
import {
  canonicalReleaseManifest,
  RELEASE_IMAGE_NAMES,
  type ReleaseManifest,
  releaseChannel,
  releaseManifestDigest,
} from "../release-manifest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function infra(): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-cache-"));
  roots.push(root);
  return root;
}
function manifest(release: string, digit = "a"): ReleaseManifest {
  return {
    schemaVersion: 1,
    release,
    images: Object.fromEntries(
      RELEASE_IMAGE_NAMES.map((name) => [
        name,
        `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
      ]),
    ) as ReleaseManifest["images"],
    ...releaseProvenance(),
  };
}
const channel = releaseChannel("main", "ghcr.io/openmapx/release-manifest");

it("caches a checked manifest under its digest and reads it back by that digest", () => {
  const root = infra();
  const first = manifest("release-1");
  const cached = cacheReleaseManifest(root, first, { ociDigest: null });
  expect(cached).toEqual({
    releaseId: "release-1",
    manifestDigest: releaseManifestDigest(first),
    ociDigest: null,
  });
  expect(readdirSync(releaseCacheDirectory(root))).toEqual([`${cached.manifestDigest}.json`]);
  expect(readCachedReleaseManifest(root, cached.manifestDigest, "ghcr.io/openmapx")).toEqual(first);
  // Caching the same release again is a no-op that marks it the newest.
  expect(cacheReleaseManifest(root, first, { ociDigest: null })).toEqual(cached);
  expect(readCheckedConfigurationRelease(root, cached, channel)).toMatchObject({
    releaseId: "release-1",
    serviceImages: { api: first.images.api },
  });
});

it("refuses a cached file whose bytes are not the manifest its name says", () => {
  const root = infra();
  const cached = cacheReleaseManifest(root, manifest("release-1"), { ociDigest: null });
  const path = join(releaseCacheDirectory(root), `${cached.manifestDigest}.json`);
  chmodSync(path, 0o600);
  writeFileSync(path, canonicalReleaseManifest(manifest("release-2")));
  expect(() => readCachedReleaseManifest(root, cached.manifestDigest, "ghcr.io/openmapx")).toThrow(
    /changed/,
  );
  expect(() => cacheReleaseManifest(root, manifest("release-1"), { ociDigest: null })).toThrow(
    /another manifest/,
  );
  expect(() =>
    readCheckedConfigurationRelease(root, { ...cached, releaseId: "release-2" }, channel),
  ).toThrow();
});

it("lists the releases of the configured repository, the one checked last first", () => {
  const root = infra();
  const older = cacheReleaseManifest(root, manifest("release-1", "1"), { ociDigest: null });
  const newer = cacheReleaseManifest(root, manifest("release-2", "2"), { ociDigest: null });
  for (const [cached, secondsAgo] of [
    [older, 120],
    [newer, 60],
  ] as const) {
    const checked = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(
      join(releaseCacheDirectory(root), `${cached.manifestDigest}.json`),
      checked,
      checked,
    );
  }
  expect(cachedReleases(root, "ghcr.io/openmapx").map((entry) => entry.manifestDigest)).toEqual([
    newer.manifestDigest,
    older.manifestDigest,
  ]);
  // Checking the older release again makes it the newest.
  cacheReleaseManifest(root, manifest("release-1", "1"), { ociDigest: null });
  expect(cachedReleases(root, "ghcr.io/openmapx")[0]?.manifest.release).toBe("release-1");
  expect(cachedReleases(root, "registry.example.org/fork")).toEqual([]);
});

it("keeps at most 64 manifests, dropping the oldest", () => {
  const root = infra();
  for (let index = 0; index < 66; index += 1) {
    const cached = cacheReleaseManifest(
      root,
      manifest(`release-${index}`, (index % 10).toString()),
      { ociDigest: null },
    );
    const at = new Date(Date.now() - (66 - index) * 1000);
    utimesSync(join(releaseCacheDirectory(root), `${cached.manifestDigest}.json`), at, at);
  }
  const releases = cachedReleases(root, "ghcr.io/openmapx");
  expect(releases).toHaveLength(64);
  expect(releases.map((entry) => entry.manifest.release)).not.toContain("release-0");
  expect(releases[0]?.manifest.release).toBe("release-65");
});

it("refuses a cache directory others can reach and a disabled channel", () => {
  const root = infra();
  const cached = cacheReleaseManifest(root, manifest("release-1"), { ociDigest: null });
  expect(() => readCheckedConfigurationRelease(root, cached, releaseChannel("local"))).toThrow(
    /disabled/,
  );
  chmodSync(releaseCacheDirectory(root), 0o755);
  expect(() => readCachedReleaseManifest(root, cached.manifestDigest, "ghcr.io/openmapx")).toThrow(
    /Unsafe release cache/,
  );
});

function oci(index: number): string {
  return `sha256:${index.toString(16).padStart(64, "e")}`;
}

it("stores the registry digest beside the canonical manifest", () => {
  const root = infra();
  const first = manifest("release-1");
  const registryDigest = `sha256:${"e".repeat(64)}`;
  const cached = cacheReleaseManifest(root, first, { ociDigest: registryDigest });
  expect(cached.manifestDigest).toBe(releaseManifestDigest(first));
  expect(cached.ociDigest).toBe(registryDigest);
  expect(readCachedReleaseOciDigest(root, cached.manifestDigest)).toBe(registryDigest);
  expect(readCachedReleaseOciDigest(root, "0".repeat(64))).toBeNull();
  writeFileSync(
    join(releaseCacheDirectory(root), `${cached.manifestDigest}.oci`),
    "not-a-digest\n",
    {
      mode: 0o600,
    },
  );
  expect(readCachedReleaseOciDigest(root, cached.manifestDigest)).toBeNull();
});

it("never prunes a retained entry and removes pruned sidecars", () => {
  const root = infra();
  const pinned = cacheReleaseManifest(root, manifest("release-pinned", "0"), { ociDigest: oci(0) });
  const pinnedTime = new Date(Date.now() - 120_000);
  utimesSync(
    join(releaseCacheDirectory(root), `${pinned.manifestDigest}.json`),
    pinnedTime,
    pinnedTime,
  );
  const prunedDigests: string[] = [];
  for (let i = 1; i <= 70; i += 1) {
    const cached = cacheReleaseManifest(root, manifest(`release-${i}`, (i % 10).toString()), {
      ociDigest: oci(i),
      retain: [pinned.manifestDigest],
    });
    const at = new Date(Date.now() - (71 - i) * 1000);
    utimesSync(join(releaseCacheDirectory(root), `${cached.manifestDigest}.json`), at, at);
    if (i <= 5) prunedDigests.push(cached.manifestDigest);
  }
  expect(readCachedReleaseOciDigest(root, pinned.manifestDigest)).toBe(oci(0));
  expect(readCachedReleaseManifest(root, pinned.manifestDigest, "ghcr.io/openmapx").release).toBe(
    "release-pinned",
  );
  for (const dropped of prunedDigests) {
    expect(readCachedReleaseOciDigest(root, dropped)).toBeNull();
  }
});
