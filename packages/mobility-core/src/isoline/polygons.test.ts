import { assert, describe, expect, it } from "vitest";
import { planIsochroneLattice } from "./lattice.js";
import { traceContourRings } from "./marching-squares.js";
import { ringsToGeometry, simplifyRing } from "./polygons.js";

const LATTICE = planIsochroneLattice({
  bbox: [13.3, 52.45, 13.5, 52.55],
  maxSamples: 400,
  minSpacingMetres: 10,
});

/** Axis-aligned square ring in Mercator metres, counter-clockwise. */
function square(cx: number, cy: number, half: number): [number, number][] {
  return [
    [cx - half, cy - half],
    [cx + half, cy - half],
    [cx + half, cy + half],
    [cx - half, cy + half],
    [cx - half, cy - half],
  ];
}

function xy(position: GeoJSON.Position | undefined): [number, number] {
  const [x, y] = position ?? [];
  assert.isDefined(x);
  assert.isDefined(y);
  return [x, y];
}

function signedArea(ring: GeoJSON.Position[] | undefined): number {
  assert.isDefined(ring);
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const [x0, y0] = xy(ring[i]);
    const [x1, y1] = xy(ring[i + 1]);
    sum += x0 * y1 - x1 * y0;
  }
  return sum / 2;
}

function pointInRingLngLat(point: [number, number], ring: GeoJSON.Position[]): boolean {
  let contained = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i, i += 1) {
    const [xi, yi] = xy(ring[i]);
    const [xj, yj] = xy(ring[j]);
    if (
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
    ) {
      contained = !contained;
    }
  }
  return contained;
}

describe("ringsToGeometry", () => {
  it("returns null for no rings", () => {
    expect(ringsToGeometry([], LATTICE)).toBeNull();
  });

  it("emits a Polygon with a counter-clockwise exterior", () => {
    const geometry = ringsToGeometry([square(0, 0, 5_000)], LATTICE);
    expect(geometry?.type).toBe("Polygon");
    expect(signedArea((geometry as GeoJSON.Polygon).coordinates[0])).toBeGreaterThan(0);
  });

  it("nests a contained ring as a clockwise hole", () => {
    const geometry = ringsToGeometry([square(0, 0, 5_000), square(0, 0, 1_000)], LATTICE);
    expect(geometry?.type).toBe("Polygon");
    const rings = (geometry as GeoJSON.Polygon).coordinates;
    expect(rings).toHaveLength(2);
    expect(signedArea(rings[0])).toBeGreaterThan(0);
    expect(signedArea(rings[1])).toBeLessThan(0);
  });

  it("emits a MultiPolygon for disjoint exteriors", () => {
    const geometry = ringsToGeometry([square(0, 0, 1_000), square(50_000, 0, 1_000)], LATTICE);
    expect(geometry?.type).toBe("MultiPolygon");
    expect((geometry as GeoJSON.MultiPolygon).coordinates).toHaveLength(2);
  });

  it("emits WGS84 coordinates near the lattice", () => {
    const geometry = ringsToGeometry(
      [square(LATTICE.originX + 500, LATTICE.originY + 500, 200)],
      LATTICE,
    );
    const [lng, lat] = xy((geometry as GeoJSON.Polygon).coordinates[0]?.[0]);
    expect(lng).toBeGreaterThan(13);
    expect(lng).toBeLessThan(14);
    expect(lat).toBeGreaterThan(52);
    expect(lat).toBeLessThan(53);
  });
});

describe("simplifyRing", () => {
  it("drops collinear staircase points", () => {
    const ring: [number, number][] = [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [3, 3],
      [0, 3],
      [0, 0],
    ];
    expect(simplifyRing(ring, 0.5).length).toBeLessThan(ring.length);
  });

  it("keeps the ring closed", () => {
    const ring = square(0, 0, 1_000);
    const simplified = simplifyRing(ring, 100);
    expect(simplified[0]).toEqual(simplified[simplified.length - 1]);
  });

  it("never returns fewer than four positions", () => {
    const ring = square(0, 0, 10);
    expect(simplifyRing(ring, 1_000).length).toBeGreaterThanOrEqual(4);
  });

  it("keeps a ring simple: simplification never introduces a self-intersection", () => {
    const spiky: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [5, 0.1],
      [0, 10],
      [0, 0],
    ];
    const simplified = simplifyRing(spiky, 5);
    for (let i = 0; i < simplified.length - 1; i += 1) {
      for (let j = i + 2; j < simplified.length - 1; j += 1) {
        if (i === 0 && j === simplified.length - 2) continue;
        const orient = (p: [number, number], q: [number, number], r: [number, number]) =>
          Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
        const [a, b, c, d] = [
          xy(simplified[i]),
          xy(simplified[i + 1]),
          xy(simplified[j]),
          xy(simplified[j + 1]),
        ];
        const crosses = orient(a, b, c) !== orient(a, b, d) && orient(c, d, a) !== orient(c, d, b);
        expect(crosses).toBe(false);
      }
    }
  });
});

describe("contour nesting", () => {
  it("keeps a lower threshold strictly inside a higher one", () => {
    const centreColumn = (LATTICE.nx - 1) / 2;
    const centreRow = (LATTICE.ny - 1) / 2;
    const field: (number | null)[] = [];
    for (let row = 0; row < LATTICE.ny; row += 1) {
      for (let column = 0; column < LATTICE.nx; column += 1) {
        field.push(Math.hypot(column - centreColumn, row - centreRow) * 100);
      }
    }
    const inner = ringsToGeometry(traceContourRings(field, LATTICE, 200), LATTICE);
    const outer = ringsToGeometry(traceContourRings(field, LATTICE, 500), LATTICE);
    const innerRing = (inner as GeoJSON.Polygon).coordinates[0];
    const outerRing = (outer as GeoJSON.Polygon).coordinates[0];
    assert.isDefined(innerRing);
    assert.isDefined(outerRing);
    for (const vertex of innerRing) {
      expect(pointInRingLngLat(xy(vertex), outerRing)).toBe(true);
    }
  });

  it("matches recursive Douglas-Peucker and brute-force self-intersection checks on large rings", () => {
    const orient = (p: [number, number], q: [number, number], r: [number, number]) =>
      Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
    const naiveSelfIntersects = (ring: readonly [number, number][]): boolean => {
      for (let i = 0; i < ring.length - 1; i += 1) {
        for (let j = i + 2; j < ring.length - 1; j += 1) {
          if (i === 0 && j === ring.length - 2) continue;
          const a = ring[i];
          const b = ring[i + 1];
          const c = ring[j];
          const d = ring[j + 1];
          if (
            a &&
            b &&
            c &&
            d &&
            orient(a, b, c) !== orient(a, b, d) &&
            orient(c, d, a) !== orient(c, d, b)
          ) {
            return true;
          }
        }
      }
      return false;
    };
    const naiveDp = (
      points: readonly [number, number][],
      tolerance: number,
    ): [number, number][] => {
      const start = points[0];
      const end = points.at(-1);
      if (points.length < 3 || !start || !end) return [...points];
      let maxDistance = -1;
      let index = 0;
      const dx = end[0] - start[0];
      const dy = end[1] - start[1];
      const span = Math.hypot(dx, dy);
      for (let i = 1; i < points.length - 1; i += 1) {
        const point = points[i];
        if (!point) continue;
        const distance =
          span === 0
            ? Math.hypot(point[0] - start[0], point[1] - start[1])
            : Math.abs(dy * point[0] - dx * point[1] + end[0] * start[1] - end[1] * start[0]) /
              span;
        if (distance > maxDistance) {
          maxDistance = distance;
          index = i;
        }
      }
      if (maxDistance <= tolerance) return [start, end];
      return [
        ...naiveDp(points.slice(0, index + 1), tolerance).slice(0, -1),
        ...naiveDp(points.slice(index), tolerance),
      ];
    };
    const naiveSimplify = (ring: readonly [number, number][], tolerance: number) => {
      if (ring.length <= 4) return [...ring];
      const simplified = naiveDp(ring, tolerance);
      if (simplified.length < 4) return [...ring];
      const first = simplified[0];
      const last = simplified.at(-1);
      if (!first || !last) return [...ring];
      if (first[0] !== last[0] || first[1] !== last[1]) simplified.push([first[0], first[1]]);
      if (simplified.length < 4) return [...ring];
      if (naiveSelfIntersects(simplified)) return [...ring];
      return simplified;
    };

    // Exercise >32 segments (sweep-line path) for both clean rings and self-crossing rings.
    for (const count of [24, 64, 240]) {
      const clean: [number, number][] = [];
      const crossing: [number, number][] = [];
      for (let i = 0; i < count; i += 1) {
        const angle = (i / count) * Math.PI * 2;
        const r = 2_000 + Math.sin(angle * 7) * 180;
        clean.push([Math.cos(angle) * r, Math.sin(angle) * r]);
        const rCross = i === Math.floor(count / 2) ? -1_500 : r;
        crossing.push([Math.cos(angle) * rCross, Math.sin(angle) * rCross]);
      }
      const firstClean = clean[0];
      const firstCrossing = crossing[0];
      if (firstClean) clean.push([firstClean[0], firstClean[1]]);
      if (firstCrossing) crossing.push([firstCrossing[0], firstCrossing[1]]);

      for (const tolerance of [2, 15, 80]) {
        expect(simplifyRing(clean, tolerance)).toEqual(naiveSimplify(clean, tolerance));
        expect(simplifyRing(crossing, tolerance)).toEqual(naiveSimplify(crossing, tolerance));
      }
    }
  });

  it("classifies nested exteriors, holes, and islands inside holes with bbox pre-filtering", () => {
    const outer = square(0, 0, 10_000);
    const hole = square(0, 0, 5_000);
    const island = square(0, 0, 1_500);
    const sibling = square(40_000, 0, 2_000);
    const geometry = ringsToGeometry([island, sibling, outer, hole], LATTICE);
    expect(geometry?.type).toBe("MultiPolygon");
    const polygons = (geometry as GeoJSON.MultiPolygon).coordinates;
    expect(polygons).toHaveLength(3);
    // Largest polygon has outer CCW ring and CW hole.
    expect(polygons[0]).toHaveLength(2);
    expect(signedArea(polygons[0]?.[0])).toBeGreaterThan(0);
    expect(signedArea(polygons[0]?.[1])).toBeLessThan(0);
    // Sibling and nested island are separate CCW exteriors.
    expect(signedArea(polygons[1]?.[0])).toBeGreaterThan(0);
    expect(signedArea(polygons[2]?.[0])).toBeGreaterThan(0);
  });
});
