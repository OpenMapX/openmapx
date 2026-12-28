/** Readiness must be metadata-backed, never directory presence. */
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectDataInventory } from "./data-inventory";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omx-data-inventory-"));
  roots.push(root);
  const data = join(root, "infra/docker/data");
  mkdirSync(join(data, "osm"), { mode: 0o755, recursive: true });
  return { root, data };
}
/** Links a file for a consumer. That changes its ctime, but only once the clock has ticked. */
function linkToConsumer(data: string, path: string) {
  const { ctimeMs } = statSync(path);
  for (let link = 0; statSync(path).ctimeMs === ctimeMs; link++)
    linkSync(path, join(data, `consumer-${link}`));
}
it("pages every extract with stable IDs and does not call unrecorded bytes verified", async () => {
  const { data } = fixture();
  writeFileSync(join(data, "osm/z.osm.pbf"), "z", { mode: 0o644 });
  writeFileSync(join(data, "osm/a.osm.pbf"), "aa", { mode: 0o644 });
  const first = await inspectDataInventory(data, { osmLimit: 1, osmOffset: 0 }),
    second = await inspectDataInventory(data, { osmLimit: 1, osmOffset: 1 });
  expect(first.osm).toMatchObject({
    total: 2,
    offset: 0,
    limit: 1,
    unavailable: false,
    items: [{ filename: "a.osm.pbf", fingerprintState: "missing", sourceFingerprint: null }],
  });
  expect(second.osm.items[0]?.filename).toBe("z.osm.pbf");
  expect(second.osm.items[0]?.artifactId).not.toBe(first.osm.items[0]?.artifactId);
});
it("reports empty prepared directories incomplete and database-backed stores unknown", async () => {
  const { data } = fixture();
  for (const p of [
    "osrm-graph",
    "otp-graph",
    "tile-mbtiles",
    "motis/live",
    "nominatim",
    "photon",
    "overpass",
  ])
    mkdirSync(join(data, p), { mode: 0o755, recursive: true });
  const inventory = await inspectDataInventory(data);
  for (const target of ["osrm", "otp", "tiles"])
    expect(inventory.builds.find((x) => x.target === target)).toMatchObject({
      built: false,
      readiness: "incomplete",
    });
  for (const target of ["nominatim", "photon", "overpass", "motis"])
    expect(inventory.builds.find((x) => x.target === target)).toMatchObject({
      built: false,
      readiness: "unknown",
    });
});
it("reports legacy build records as unknown rather than verified readiness", async () => {
  const { data } = fixture();
  mkdirSync(join(data, "otp-graph"), { mode: 0o755 });
  writeFileSync(join(data, "otp-graph/graph.obj"), "graph", { mode: 0o644 });
  mkdirSync(join(data, ".openmapx-builds"), { mode: 0o755 });
  writeFileSync(
    join(data, ".openmapx-builds/otp.json"),
    JSON.stringify({
      schemaVersion: 1,
      service: "otp",
      builtAt: new Date().toISOString(),
      runtimeImages: { otp: `example.test/otp@sha256:${"a".repeat(64)}` },
      toolImages: {},
    }),
    { mode: 0o644 },
  );
  expect((await inspectDataInventory(data)).builds.find((x) => x.target === "otp")).toMatchObject({
    readiness: "unknown",
    buildRecordVersion: null,
    built: false,
  });
});
it("surfaces unsafe OSM directories as unavailable, without exposing host paths", async () => {
  const { data } = fixture();
  renameSync(join(data, "osm"), join(data, "saved"));
  writeFileSync(join(data, "osm"), "not a directory", { mode: 0o644 });
  const result = await inspectDataInventory(data);
  expect(result.osm).toMatchObject({ unavailable: true, items: [] });
  expect(JSON.stringify(result)).not.toContain(data);
});
it.each(["output", "source"] as const)(
  "keeps a build ready when its %s is linked and invalidates a same-size replacement",
  async (changed) => {
    const { data } = fixture();
    const { capturePreparedBuildEvidence, hashDataFile, osmArtifactId } = await import(
      "@openmapx/core/build-artifacts"
    );
    mkdirSync(join(data, "osrm-graph"), { mode: 0o755 });
    for (const file of [
      "region.osrm",
      "region.osrm.partition",
      "region.osrm.cells",
      "region.osrm.mldgr",
    ])
      writeFileSync(join(data, "osrm-graph", file), "graph bytes", { mode: 0o644 });
    const path = "osm/europe-germany.osm.pbf";
    writeFileSync(join(data, path), "pbf bytes", { mode: 0o644 });
    const source = await hashDataFile(join(data, path));
    const record = await capturePreparedBuildEvidence({
      dataRoot: data,
      record: {
        schemaVersion: 2,
        service: "osrm",
        builtAt: new Date().toISOString(),
        region: "europe/germany",
        sourcePbf: { name: "europe-germany.osm.pbf", sizeBytes: source.sizeBytes },
        runtimeImages: { osrm: `example.test/osrm@sha256:${"a".repeat(64)}` },
        toolImages: {},
        sourceFingerprints: [
          {
            id: osmArtifactId("europe-germany.osm.pbf"),
            sha256: source.sha256,
            sizeBytes: source.sizeBytes,
          },
        ],
        artifactFingerprint: "0".repeat(64),
      },
      inputs: [
        {
          path,
          sha256: source.sha256,
          device: source.device,
          inode: source.inode,
          sizeBytes: source.sizeBytes,
          modifiedAtMs: source.modifiedAtMs,
          changedAtMs: source.changedAtMs,
        },
      ],
    });
    writeFileSync(join(data, ".openmapx-builds/osrm.json"), JSON.stringify(record), {
      mode: 0o644,
    });
    const replaced = join(data, changed === "output" ? "osrm-graph/region.osrm" : path),
      bytes = changed === "output" ? "other bytes" : "new bytes";
    linkToConsumer(data, replaced);
    expect(
      (await inspectDataInventory(data)).builds.find((x) => x.target === "osrm"),
    ).toMatchObject({
      built: true,
      readiness: "ready",
      buildRecordVersion: 2,
      region: "europe/germany",
    });
    writeFileSync(`${replaced}.replacement`, bytes, { mode: 0o644 });
    renameSync(`${replaced}.replacement`, replaced);
    expect(
      (await inspectDataInventory(data)).builds.find((x) => x.target === "osrm"),
    ).toMatchObject({ built: false, readiness: "stale" });
  },
);
it("keeps a download fingerprint when the extract is linked and invalidates a replacement", async () => {
  const { data } = fixture();
  const { fileIdentity, osmArtifactId } = await import("@openmapx/core/build-artifacts");
  const { lstatSync } = await import("node:fs");
  const name = "europe-germany.osm.pbf",
    path = join(data, "osm", name);
  writeFileSync(path, "before", { mode: 0o644 });
  writeFileSync(
    `${path}.openmapx.json`,
    JSON.stringify({
      schemaVersion: 1,
      artifactId: osmArtifactId(name),
      region: "europe/germany",
      sha256: "c".repeat(64),
      ...fileIdentity(lstatSync(path, { bigint: true })),
    }),
    { mode: 0o644 },
  );
  linkToConsumer(data, path);
  expect((await inspectDataInventory(data)).osm.items[0]).toMatchObject({
    fingerprintState: "verified",
    sourceFingerprint: "c".repeat(64),
  });
  writeFileSync(`${path}.replacement`, "after!", { mode: 0o644 });
  renameSync(`${path}.replacement`, path);
  expect((await inspectDataInventory(data)).osm.items[0]).toMatchObject({
    fingerprintState: "stale",
    sourceFingerprint: null,
  });
});
it("does not silently truncate extracts at the previous first page", async () => {
  const { data } = fixture();
  for (let i = 0; i < 501; i++)
    writeFileSync(join(data, "osm", `${String(i).padStart(4, "0")}.osm.pbf`), "x", { mode: 0o644 });
  const page = await inspectDataInventory(data, { osmOffset: 500, osmLimit: 50 });
  expect(page.osm).toMatchObject({ total: 501, offset: 500, unavailable: false });
  expect(page.osm.items.map((x) => x.filename)).toEqual(["0500.osm.pbf"]);
});
it("checks changed source evidence even outside the displayed OSM page", async () => {
  const { data } = fixture();
  const { capturePreparedBuildEvidence, fileIdentity, osmArtifactId } = await import(
    "@openmapx/core/build-artifacts"
  );
  const { lstatSync } = await import("node:fs");
  mkdirSync(join(data, "otp-graph"), { mode: 0o755 });
  writeFileSync(join(data, "otp-graph/graph.obj"), "graph", { mode: 0o644 });
  for (let i = 0; i < 50; i++)
    writeFileSync(join(data, "osm", `a${i}.osm.pbf`), "x", { mode: 0o644 });
  const name = "zz.osm.pbf",
    path = join(data, "osm", name);
  writeFileSync(path, "new source", { mode: 0o644 });
  writeFileSync(
    `${path}.openmapx.json`,
    JSON.stringify({
      schemaVersion: 1,
      artifactId: osmArtifactId(name),
      region: "zz",
      sha256: "d".repeat(64),
      ...fileIdentity(lstatSync(path, { bigint: true })),
    }),
    { mode: 0o644 },
  );
  const record = await capturePreparedBuildEvidence({
    dataRoot: data,
    record: {
      schemaVersion: 2,
      service: "otp",
      builtAt: new Date().toISOString(),
      sourcePbf: { name, sizeBytes: 10 },
      runtimeImages: { otp: "example.test/otp" },
      toolImages: {},
      sourceFingerprints: [{ id: osmArtifactId(name), sha256: "e".repeat(64), sizeBytes: 10 }],
      artifactFingerprint: "0".repeat(64),
    },
  });
  writeFileSync(join(data, ".openmapx-builds/otp.json"), JSON.stringify(record), { mode: 0o644 });
  const inventory = await inspectDataInventory(data);
  expect(inventory.osm.items).toHaveLength(50);
  expect(inventory.osm.items.some((item) => item.filename === name)).toBe(false);
  expect(inventory.builds.find((item) => item.target === "otp")).toMatchObject({
    built: false,
    readiness: "stale",
  });
});
it("reports a disappeared listed extract as unavailable, not an empty successful scan", async () => {
  const { data } = fixture(),
    file = join(data, "osm/vanishing.osm.pbf");
  writeFileSync(file, "bytes", { mode: 0o644 });
  const { AnchoredDirectory } = await import(
    "../../../packages/core/src/build-artifacts/filesystem"
  );
  const { unlinkSync } = await import("node:fs");
  const { vi } = await import("vitest");
  const list = AnchoredDirectory.prototype.listBounded;
  const spy = vi.spyOn(AnchoredDirectory.prototype, "listBounded").mockImplementation(function (
    this: InstanceType<typeof AnchoredDirectory>,
    maximum: number,
  ) {
    const names = list.call(this, maximum);
    if (this.path.endsWith("/osm") && names.includes("vanishing.osm.pbf")) unlinkSync(file);
    return names;
  });
  try {
    expect((await inspectDataInventory(data)).osm).toMatchObject({ unavailable: true, items: [] });
  } finally {
    spy.mockRestore();
  }
});
it("preserves the legacy top-level extract fallback when managed OSM storage is absent", async () => {
  const { data } = fixture();
  rmSync(join(data, "osm"), { recursive: true });
  writeFileSync(join(data, "legacy-latest.osm.pbf"), "legacy", { mode: 0o644 });
  expect((await inspectDataInventory(data)).osm).toMatchObject({
    unavailable: false,
    total: 1,
    items: [{ filename: "legacy-latest.osm.pbf", fingerprintState: "missing", region: null }],
  });
});
