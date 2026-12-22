import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatasetStateStore } from "@openmapx/core/build-artifacts";
import { coverageFor } from "@openmapx/core/utils/osm-query-state";
import { expect, it } from "vitest";
import { buildBoundaries } from "../src/lib/active-coverage";

const square = (west: number, east: number) => ({
  outer: [
    [
      [west, 0],
      [east, 0],
      [east, 1],
      [west, 1],
      [west, 0],
    ],
  ] as [number, number][][],
  exclusions: [],
});
const a = square(4, 8);
const b = square(11, 12);
const source = { id: "region", sha256: "a".repeat(64), sizeBytes: 4 };

it("matches every build input by bytes, rejects ambiguous, missing and unsplit dateline boundaries", () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-coverage-"));
  try {
    const store = new DatasetStateStore(root);
    const record = {
      ...source,
      type: "osm-pbf" as const,
      path: "/data/region.osm.pbf",
      downloadedAt: "now",
      osmBoundary: a,
    };
    const other = { ...record, id: "second", sha256: "b".repeat(64), osmBoundary: b };
    store.upsert(record);
    expect(buildBoundaries(root, [source])).toEqual([a]);
    expect(buildBoundaries(root, [other])).toBeUndefined();
    store.upsert(other);
    expect(buildBoundaries(root, [source, other])).toEqual([a, b]);
    store.upsert({ ...other, osmBoundary: square(179, -179) });
    expect(buildBoundaries(root, [source, other])).toBeUndefined();
    store.upsert({ ...other, sha256: source.sha256 });
    expect(buildBoundaries(root, [source])).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires a live matching observation independent of staging, restarts, rollback and import", () => {
  const first = {
    serviceId: "valhalla" as const,
    artifactDigest: "a".repeat(64),
    boundaryDigest: "c".repeat(64),
    polygons: [a],
  };
  const second = {
    ...first,
    artifactDigest: "b".repeat(64),
    boundaryDigest: "d".repeat(64),
    polygons: [b],
  };
  const map = { ...second, serviceId: "tileserver" as const };
  const observed = (build: typeof first | typeof map, generation: string) => ({
    ...build,
    generation,
    expiresAt: Date.now() + 10_000,
  });
  const boot = observed(first, "boot-1");
  const reboot = observed(first, "boot-2");
  const applied = observed(second, "boot-3");
  const rollback = observed(first, "boot-4");
  for (const [build, live] of [
    [first, boot],
    [first, reboot],
    [second, applied],
    [first, rollback],
    [map, observed(map, "map")],
  ] as const) {
    expect(coverageFor(build.serviceId, { build, live })).toMatchObject({
      state: "verified",
      artifactDigest: live.artifactDigest,
      generation: live.generation,
      polygons: build.polygons,
    });
  }
  for (const snapshot of [
    { build: first },
    { build: first, live: applied },
    { build: first, live: { ...boot, expiresAt: 0 } },
    { build: second, live: observed(map, "map") },
    { build: first, live: { ...boot, boundaryDigest: second.boundaryDigest } },
  ]) {
    expect(coverageFor("valhalla", snapshot).state).toBe("unknown");
  }
  expect(coverageFor("osrm", { build: first, live: boot }).state).toBe("unknown");
});

it("mounts both TileServer aliases on one immutable regional archive, including rollback", async () => {
  const { applyHardlinkPlan } = await import("@openmapx/hardlinks");
  const { mkdirSync, writeFileSync, renameSync, readFileSync, readdirSync } = await import(
    "node:fs"
  );
  const root = mkdtempSync(join(tmpdir(), "openmapx-map-generation-"));
  try {
    const source = join(root, "tile-mbtiles"),
      target = join(root, "tileserver/tile-mbtiles");
    mkdirSync(source);
    function apply(bytes: string) {
      writeFileSync(join(source, "new"), bytes);
      renameSync(join(source, "new"), join(source, "tiles.mbtiles"));
      applyHardlinkPlan(
        [
          {
            source: "data/tile-mbtiles",
            target: "data/tileserver/tile-mbtiles",
            dataType: "tile-mbtiles",
            consumerService: "tileserver",
          },
        ],
        { rootDir: root },
      );
      const names = readdirSync(target).filter((file) => file.startsWith(".openmapx-regional-"));
      expect(names).toHaveLength(1);
      expect(readFileSync(join(target, names[0] ?? ""), "utf8")).toBe(bytes);
      const { regionalConfig } = createRequire(import.meta.url)(
        "../../../services/tileserver/config/reload.cjs",
      );
      const config = regionalConfig(target, { data: {} });
      const id = Object.keys(config.data).find((key) => key.startsWith("omx_"));
      expect(id).toContain(createHash("sha256").update(bytes).digest("hex"));
      expect(config.data.openmapx).toEqual({ mbtiles: names[0] });
      expect(config.data[id ?? ""]).toEqual(config.data.openmapx);
      return names[0];
    }
    const ids = [apply("A"), apply("B"), apply("A")];
    expect(new Set(ids).size).toBe(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
