import { describe, expect, it } from "vitest";
import type { DecodedTile, TileFeature } from "../web/derive/decode";
import {
  FOREST_SPACING_GROUND_M,
  forestSpacing,
  INSTANCE_STRIDE,
  type Instances,
  InstanceWriter,
  plantForest,
} from "../web/derive/forest";
import { distanceToPolyline, type Pt, pointInPolygon, ringArea } from "../web/derive/geometry";
import { hash2, unit } from "../web/derive/hash";
import { EARTH_CIRCUMFERENCE_M, tileCentreLat } from "../web/derive/units";
import { basemapFixture, GRUNEWALD, GRUNEWALD_SOUTH } from "./fixtures";

const EXTENT = 4096;
/** The z14 tile over Grunewald (52.47°N) and its z16 cells. */
const TILE = { z: 14, x: 8795, y: 5376 };

const square = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const wood = (...rings: Pt[][]): TileFeature => ({
  type: 3,
  geometry: rings,
  props: { class: "wood", subclass: "forest" },
});
function basemap(layers: Partial<Record<string, TileFeature[]>>): DecodedTile {
  return {
    extent: EXTENT,
    layers: {
      landcover: [],
      landuse: [],
      transportation: [],
      building: [],
      water: [],
      ...layers,
    } as Record<string, TileFeature[]>,
  };
}
const FULL_WOOD = basemap({ landcover: [wood(square(-64, -64, EXTENT + 64, EXTENT + 64))] });

interface Tree {
  kind: string;
  x: number;
  y: number;
  heading: number;
  height: number;
  crown: number;
}
function trees(instances: Instances[]): Tree[] {
  return instances.flatMap((set) =>
    Array.from({ length: set.count }, (_, i) => {
      const d = set.data.subarray(i * INSTANCE_STRIDE, (i + 1) * INSTANCE_STRIDE);
      return {
        kind: set.kind,
        x: d[0] as number,
        y: d[1] as number,
        heading: d[2] as number,
        height: d[3] as number,
        crown: d[4] as number,
      };
    }),
  );
}
const cellSize = (cellY: number) =>
  (EARTH_CIRCUMFERENCE_M * Math.cos((tileCentreLat(16, cellY) * Math.PI) / 180)) / 2 ** 16;

describe("forest grid", () => {
  it("spaces trees 11 m / cos(latitude of the z10 tile centre) in Mercator metres", () => {
    const cellY = TILE.y * 4;
    const lat = tileCentreLat(10, Math.floor(cellY / 64));
    expect(forestSpacing(cellY)).toBeCloseTo(
      FOREST_SPACING_GROUND_M / Math.cos((lat * Math.PI) / 180),
      9,
    );
    expect(FOREST_SPACING_GROUND_M).toBe(11);
  });

  it("is deterministic", () => {
    const cell = { x: TILE.x * 4 + 1, y: TILE.y * 4 + 2 };
    expect(plantForest(FULL_WOOD, TILE, cell)).toEqual(plantForest(FULL_WOOD, TILE, cell));
  });

  it("keeps trees inside the cell, without duplicates or a seam between cells", () => {
    const west = { x: TILE.x * 4 + 1, y: TILE.y * 4 + 1 };
    const east = { x: west.x + 1, y: west.y };
    const size = cellSize(west.y);
    const a = trees(plantForest(FULL_WOOD, TILE, west));
    const b = trees(plantForest(FULL_WOOD, TILE, east)).map((t) => ({ ...t, x: t.x + size }));
    for (const t of [...a, ...b.map((t) => ({ ...t, x: t.x - size }))]) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThan(size);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeLessThan(size);
    }
    const all = [...a, ...b];
    const keys = new Set(all.map((t) => `${t.x.toFixed(3)},${t.y.toFixed(3)}`));
    expect(keys.size).toBe(all.length);
    // Trees per strip parallel to the shared edge, two grid spacings (about 22 m) wide so
    // strips do not alias with the grid: the strips touching the edge hold as many trees
    // as interior strips.
    const width = 2 * forestSpacing(west.y) * Math.cos((tileCentreLat(16, west.y) * Math.PI) / 180);
    const strip = (from: number) => all.filter((t) => t.x >= from && t.x < from + width).length;
    const interior = [2, 5, 9, 20, 25, 29].map((k) => strip(k * width));
    const mean = interior.reduce((s, n) => s + n, 0) / interior.length;
    for (const edge of [size - width, size])
      expect(Math.abs(strip(edge) - mean) / mean).toBeLessThan(0.15);
  });

  it("keeps clear of roads, buildings, water and settled land, and out of holes", () => {
    const cell = { x: TILE.x * 4, y: TILE.y * 4 };
    const mpu = cellSize(cell.y) / (EXTENT / 4);
    const metresToUnits = (m: number) => m / mpu;
    const hole = square(200, 200, 600, 600);
    const tile = basemap({
      landcover: [wood(square(-64, -64, EXTENT + 64, EXTENT + 64), [...hole].reverse())],
      transportation: [
        {
          type: 2,
          geometry: [
            [
              [0, 800],
              [1024, 800],
            ],
          ],
          props: { class: "primary" },
        },
      ],
      building: [{ type: 3, geometry: [square(700, 100, 760, 160)], props: {} }],
      water: [{ type: 3, geometry: [square(100, 900, 200, 1000)], props: { class: "lake" } }],
      landuse: [
        { type: 3, geometry: [square(800, 400, 1000, 600)], props: { class: "residential" } },
      ],
    });
    const planted = trees(plantForest(tile, TILE, cell));
    expect(planted.length).toBeGreaterThan(500);
    // Back to basemap tile units (y down) for the checks.
    const units = planted.map((t) => [t.x / mpu, EXTENT / 4 - t.y / mpu] as Pt);
    const inside = (p: Pt, r: Pt[], margin: number) =>
      p[0] > (r[0] as Pt)[0] - margin &&
      p[0] < (r[2] as Pt)[0] + margin &&
      p[1] > (r[0] as Pt)[1] - margin &&
      p[1] < (r[2] as Pt)[1] + margin;
    for (const p of units) {
      expect(Math.abs(p[1] - 800)).toBeGreaterThanOrEqual(metresToUnits(12) - 1e-6);
      expect(inside(p, square(700, 100, 760, 160), metresToUnits(3))).toBe(false);
      expect(inside(p, square(100, 900, 200, 1000), metresToUnits(2))).toBe(false);
      expect(inside(p, square(800, 400, 1000, 600), 0)).toBe(false);
      expect(inside(p, hole, 0)).toBe(false);
    }
  });

  it("mixes in conifers by latitude and keeps heights and crowns in range", () => {
    const share = (lat: number) => {
      const y = Math.floor(
        ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** 14,
      );
      const tile = { z: 14, x: 8795, y };
      const planted: Tree[] = [];
      for (let i = 0; i < 4 && planted.length < 10_000; i++)
        for (let j = 0; j < 4 && planted.length < 10_000; j++)
          planted.push(
            ...trees(plantForest(FULL_WOOD, tile, { x: tile.x * 4 + i, y: tile.y * 4 + j })),
          );
      expect(planted.length).toBeGreaterThan(10_000 * 0.9);
      for (const t of planted) {
        expect(t.height).toBeGreaterThanOrEqual(14);
        expect(t.height).toBeLessThanOrEqual(24);
        expect(t.crown / t.height).toBeGreaterThanOrEqual(0.45 - 1e-6);
        expect(t.crown / t.height).toBeLessThanOrEqual(0.6 + 1e-6);
      }
      return planted.filter((t) => t.kind === "conifer").length / planted.length;
    };
    expect(Math.abs(share(50) - 0.3)).toBeLessThan(0.05);
    expect(Math.abs(share(60) - 0.6)).toBeLessThan(0.05);
  });
});

describe("Grunewald fixtures", () => {
  it("plants on both sides of the z14 edge without doubling trees", () => {
    const north = basemapFixture(GRUNEWALD);
    const south = basemapFixture(GRUNEWALD_SOUTH);
    const southTile = { z: 14, x: 8795, y: 5377 };
    const column = TILE.x * 4 + 1;
    const above = { x: column, y: TILE.y * 4 + 3 };
    const below = { x: column, y: southTile.y * 4 };
    const a = trees(plantForest(north, TILE, above));
    const b = trees(plantForest(south, southTile, below));
    expect(a.length).toBeGreaterThan(100);
    expect(b.length).toBeGreaterThan(100);
    const sizeA = cellSize(above.y);
    // In a shared frame (metres north of the lower cell's south edge) no two trees coincide.
    const shared = [...a.map((t) => [t.x, t.y + cellSize(below.y)]), ...b.map((t) => [t.x, t.y])];
    const keys = new Set(shared.map(([x, y]) => `${x?.toFixed(1)},${y?.toFixed(1)}`));
    expect(keys.size).toBe(shared.length);
    expect(sizeA).toBeGreaterThan(0);
  });
});

/** Unindexed brute-force reference for differential parity tests. */
function referencePlantForest(
  basemapTileData: DecodedTile,
  basemapTile: { z: number; x: number; y: number },
  cell: { x: number; y: number },
): Instances[] {
  const ROAD_CLEARANCE_M: Record<string, number> = {
    motorway: 16,
    trunk: 16,
    primary: 12,
    secondary: 9,
    tertiary: 9,
    minor: 5,
    service: 5,
    busway: 5,
    track: 3,
    path: 2,
  };
  const SETTLED = new Set(["residential", "commercial", "industrial", "retail"]);
  const boxOf = (pts: readonly Pt[]): [number, number, number, number] => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [x, y] of pts) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    return [minX, minY, maxX, maxY];
  };
  const polys = (features: TileFeature[]) => {
    const out: { outer: Pt[]; holes: Pt[][]; box: [number, number, number, number] }[] = [];
    for (const feature of features) {
      if (feature.type !== 3) continue;
      let cur: { outer: Pt[]; holes: Pt[][]; box: [number, number, number, number] } | null = null;
      for (const ring of feature.geometry) {
        if (ring.length < 3) continue;
        if (ringArea(ring) > 0) {
          cur = { outer: ring, holes: [], box: boxOf(ring) };
          out.push(cur);
        } else if (cur) {
          cur.holes.push(ring);
        }
      }
    }
    return out;
  };
  const overlaps = (a: readonly number[], b: readonly number[], m: number) =>
    (a[0] as number) - m <= (b[2] as number) &&
    (a[2] as number) + m >= (b[0] as number) &&
    (a[1] as number) - m <= (b[3] as number) &&
    (a[3] as number) + m >= (b[1] as number);
  const extent = basemapTileData.extent;
  const scale = 2 ** (16 - basemapTile.z);
  const lat = tileCentreLat(16, cell.y);
  const cellMetres = (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / 2 ** 16;
  const metresPerUnit = (cellMetres * scale) / extent;
  const cellUnits = extent / scale;
  const cellX0 = (cell.x - basemapTile.x * scale) * cellUnits;
  const cellY0 = (cell.y - basemapTile.y * scale) * cellUnits;
  const cellBox = [cellX0, cellY0, cellX0 + cellUnits, cellY0 + cellUnits];
  const near = (
    list: { outer: Pt[]; holes: Pt[][]; box: [number, number, number, number] }[],
    marginM: number,
  ) => list.filter((p) => overlaps(p.box, cellBox, marginM / metresPerUnit));
  const woods = near(
    polys((basemapTileData.layers.landcover ?? []).filter((f) => f.props.class === "wood")),
    0,
  );
  if (woods.length === 0) return [];
  const settled = near(
    polys((basemapTileData.layers.landuse ?? []).filter((f) => SETTLED.has(String(f.props.class)))),
    0,
  );
  const buildings = near(polys(basemapTileData.layers.building ?? []), 3);
  const water = near(polys(basemapTileData.layers.water ?? []), 2);
  const roads = (basemapTileData.layers.transportation ?? []).flatMap((feature) => {
    const clearance = ROAD_CLEARANCE_M[String(feature.props.class)];
    if (feature.type !== 2 || clearance === undefined) return [];
    const radius = clearance / metresPerUnit;
    return feature.geometry
      .filter((line) => overlaps(boxOf(line), cellBox, radius))
      .map((line) => ({ line, radius }));
  });
  const blocked = (
    p: Pt,
    list: { outer: Pt[]; holes: Pt[][]; box: [number, number, number, number] }[],
    marginM: number,
  ) => {
    const margin = marginM / metresPerUnit;
    return list.some(
      (polygon) =>
        overlaps(polygon.box, [p[0], p[1], p[0], p[1]], margin) &&
        (pointInPolygon(p, polygon.outer, polygon.holes) ||
          (margin > 0 &&
            distanceToPolyline(p, [...polygon.outer, polygon.outer[0] as Pt]).d < margin)),
    );
  };
  const spacing = forestSpacing(cell.y) / EARTH_CIRCUMFERENCE_M;
  const n = 2 ** 16;
  const west = cell.x / n;
  const east = (cell.x + 1) / n;
  const north = cell.y / n;
  const south = (cell.y + 1) / n;
  const reach = 0.4 * spacing;
  const coniferShare = lat > 55 ? 0.6 : 0.3;
  const writer = new InstanceWriter();
  for (
    let i = Math.floor((west - reach) / spacing);
    i <= Math.floor((east + reach) / spacing);
    i++
  ) {
    for (
      let j = Math.floor((north - reach) / spacing);
      j <= Math.floor((south + reach) / spacing);
      j++
    ) {
      const h = hash2(i, j);
      const wx = (i + 0.5 + (unit(h, 0) - 0.5) * 0.8) * spacing;
      const wy = (j + 0.5 + (unit(h, 1) - 0.5) * 0.8) * spacing;
      if (wx < west || wx >= east || wy < north || wy >= south) continue;
      const p: Pt = [cellX0 + (wx - west) * n * cellUnits, cellY0 + (wy - north) * n * cellUnits];
      if (
        !woods.some(
          (w) =>
            overlaps(w.box, [p[0], p[1], p[0], p[1]], 0) && pointInPolygon(p, w.outer, w.holes),
        )
      )
        continue;
      if (blocked(p, settled, 0) || blocked(p, buildings, 3) || blocked(p, water, 2)) continue;
      if (roads.some((road) => distanceToPolyline(p, road.line).d < road.radius)) continue;
      const height = 14 + 10 * unit(h, 3);
      writer.push(unit(h, 2) < coniferShare ? "conifer" : "broadleaf", [
        (wx - west) * n * cellMetres,
        (south - wy) * n * cellMetres,
        2 * Math.PI * unit(h, 5),
        height,
        height * (0.45 + 0.15 * unit(h, 4)),
        Math.floor(unit(h, 7) * 4),
        (unit(h, 6) - 0.5) * 0.12,
        0,
      ]);
    }
  }
  return writer.finish();
}

function regularPolygon(cx: number, cy: number, radius: number, sides: number, ccw = false): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < sides; i++) {
    const angle = (ccw ? -1 : 1) * ((i * 2 * Math.PI) / sides);
    pts.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  return pts;
}

describe("forest spatial index parity", () => {
  it("matches brute-force output bit-for-bit on Grunewald fixtures", () => {
    for (const [fixture, coords] of [
      [basemapFixture(GRUNEWALD), TILE],
      [basemapFixture(GRUNEWALD_SOUTH), { z: 14, x: 8795, y: 5377 }],
    ] as const) {
      for (const [dx, dy] of [
        [0, 0],
        [1, 2],
        [2, 1],
        [3, 3],
      ] as const) {
        const cell = { x: coords.x * 4 + dx, y: coords.y * 4 + dy };
        expect(plantForest(fixture, coords, cell)).toEqual(
          referencePlantForest(fixture, coords, cell),
        );
      }
    }
  });

  it("matches brute-force output with many-vertex polygons, holes, degenerate roads, and grazing clearances", () => {
    const cell = { x: TILE.x * 4 + 1, y: TILE.y * 4 + 1 };
    const cx0 = 1024;
    const cy0 = 1024;
    // 24-vertex outer wood polygon (triggers Y-slab indexing) with two 16-vertex holes.
    const woodOuter = regularPolygon(cx0 + 512, cy0 + 512, 600, 24, false);
    const holeA = regularPolygon(cx0 + 350, cy0 + 350, 90, 16, true);
    const holeB = regularPolygon(cx0 + 700, cy0 + 650, 75, 16, true);
    const tile = basemap({
      landcover: [wood(woodOuter, holeA, holeB)],
      building: Array.from({ length: 12 }, (_, i) => ({
        type: 3 as const,
        geometry: [
          square(
            cx0 + 120 + i * 70,
            cy0 + 180 + (i % 3) * 200,
            cx0 + 150 + i * 70,
            cy0 + 210 + (i % 3) * 200,
          ),
        ],
        props: {},
      })),
      water: [
        { type: 3, geometry: [regularPolygon(cx0 + 250, cy0 + 760, 80, 16, false)], props: {} },
      ],
      landuse: [
        {
          type: 3,
          geometry: [square(cx0 + 820, cy0 + 200, cx0 + 980, cy0 + 420)],
          props: { class: "residential" },
        },
      ],
      transportation: [
        // Diagonal multi-cell road + degenerate zero-length segment.
        {
          type: 2,
          geometry: [
            [
              [cx0 - 50, cy0 + 100],
              [cx0 + 400, cy0 + 400],
              [cx0 + 400, cy0 + 400],
              [cx0 + 1080, cy0 + 900],
            ],
          ],
          props: { class: "primary" },
        },
        {
          type: 2,
          geometry: [
            [
              [cx0 + 100, cy0 + 800],
              [cx0 + 900, cy0 + 200],
            ],
          ],
          props: { class: "track" },
        },
      ],
    });
    expect(plantForest(tile, TILE, cell)).toEqual(referencePlantForest(tile, TILE, cell));

    // Mutating a layer array in place must invalidate the WeakMap cache.
    const beforeCount = trees(plantForest(tile, TILE, cell)).length;
    tile.layers.landuse?.push({
      type: 3,
      geometry: [square(cx0, cy0, cx0 + 1024, cy0 + 1024)],
      props: { class: "commercial" },
    });
    expect(plantForest(tile, TILE, cell)).toEqual([]);
    expect(beforeCount).toBeGreaterThan(0);
  });
});
