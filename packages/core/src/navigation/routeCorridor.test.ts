import type { Geometry, Position } from "geojson";
import { describe, expect, it } from "vitest";
import type { LngLat } from "../types/geometry";
import { itemAt } from "../utils/itemAt";
import { isNearRoute, ROUTE_CORRIDOR_METERS } from "./routeCorridor";
import { type PreparedRouteMatcher, prepareRouteMatcher, snapPreparedRoute } from "./routeMatcher";

// A west-east route along latitude 50 (about 7 km long).
const route = prepareRouteMatcher([
  [6.0, 50.0],
  [6.1, 50.0],
]);
// 0.001° of latitude ≈ 111 m.
const north = (metres: number) => 50 + metres / 111_320;

describe("isNearRoute", () => {
  it("rechecks an enclosing polygon after an in-place route edit of the same length", () => {
    const start: LngLat = [6, 50];
    const end: LngLat = [6.1, 50];
    const matcher = prepareRouteMatcher([start, end]);
    const area: Geometry = {
      type: "Polygon",
      coordinates: [
        [
          [9.9, 49.9],
          [10.2, 49.9],
          [10.2, 50.1],
          [9.9, 50.1],
          [9.9, 49.9],
        ],
      ],
    };
    expect(isNearRoute(area, matcher)).toBe(false);
    start[0] = 10;
    end[0] = 10.1;
    expect(isNearRoute(area, matcher)).toBe(true);
    expect(isNearRoute({ type: "Point", coordinates: [10.05, 50] }, matcher)).toBe(true);
  });

  it("keeps events on and beside the route", () => {
    expect(isNearRoute({ type: "Point", coordinates: [6.05, 50.0] }, route)).toBe(true);
    expect(isNearRoute({ type: "Point", coordinates: [6.05, north(600)] }, route)).toBe(true);
  });

  it("drops events further away", () => {
    expect(
      isNearRoute(
        { type: "Point", coordinates: [6.05, north(ROUTE_CORRIDOR_METERS + 500)] },
        route,
      ),
    ).toBe(false);
    // Beyond the route's end, not just beside it.
    expect(isNearRoute({ type: "Point", coordinates: [6.2, 50.0] }, route)).toBe(false);
  });

  it("keeps a line that only touches the corridor", () => {
    const line = {
      type: "LineString" as const,
      coordinates: Array.from({ length: 100 }, (_, i) => [6.05, north(5000 - i * 50)]),
    };
    expect(isNearRoute(line, route)).toBe(true);
  });

  it("keeps a long line crossing the route between distant vertices", () => {
    const crossing = {
      type: "LineString" as const,
      coordinates: [
        [6.05, north(-20_000)],
        [6.05, north(20_000)],
      ],
    };
    expect(isNearRoute(crossing, route)).toBe(true);
  });

  it("keeps an area the route runs through even with every edge far away", () => {
    const area = {
      type: "Polygon" as const,
      coordinates: [
        [
          [5.9, north(-20_000)],
          [6.2, north(-20_000)],
          [6.2, north(20_000)],
          [5.9, north(20_000)],
          [5.9, north(-20_000)],
        ],
      ],
    };
    expect(isNearRoute(area, route)).toBe(true);
    const elsewhere = {
      type: "Polygon" as const,
      coordinates: [
        [
          [7.0, 51.0],
          [7.1, 51.0],
          [7.1, 51.1],
          [7.0, 51.0],
        ],
      ],
    };
    expect(isNearRoute(elsewhere, route)).toBe(false);
  });

  it("stays bounded for huge or malformed geometry from a feed", () => {
    const huge = {
      type: "LineString" as const,
      coordinates: Array.from({ length: 200_000 }, (_, i) => [6 + (i % 2) * 100, 50]),
    };
    const start = Date.now();
    isNearRoute(huge, route);
    expect(Date.now() - start).toBeLessThan(2000);
    // Out-of-range coordinates are ignored rather than interpolated across.
    const malformed = {
      type: "LineString" as const,
      coordinates: [
        [1e9, 1e9],
        [-1e9, -1e9],
      ],
    };
    expect(isNearRoute(malformed, route)).toBe(false);
  });

  it("stays bounded for countless short lines or points", () => {
    const lines = {
      type: "MultiLineString" as const,
      coordinates: Array.from({ length: 300_000 }, (_, i) => [
        [6 + (i % 100) * 0.001, 51],
        [6 + (i % 100) * 0.001, 51.001],
      ]),
    };
    const points = {
      type: "MultiPoint" as const,
      coordinates: Array.from({ length: 300_000 }, () => [6, 51]),
    };
    const start = Date.now();
    expect(isNearRoute(lines, route)).toBe(false);
    expect(isNearRoute(points, route)).toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("treats missing or empty geometry as not near", () => {
    expect(isNearRoute(null, route)).toBe(false);
    expect(isNearRoute({ type: "MultiPoint", coordinates: [] }, route)).toBe(false);
  });
});

// Unmodified origin/main reference implementation for differential parity tests.
function isNearRouteReference(
  geometry: Geometry | null | undefined,
  prepared: PreparedRouteMatcher,
  corridorMeters: number = ROUTE_CORRIDOR_METERS,
): boolean {
  if (!geometry) return false;
  const MAX_VERTICES = 1000;
  const MAX_INTERIOR = 400;
  const MAX_RINGS = 32;
  const MAX_RING_VERTICES = 5000;
  const MAX_ROUTE_PROBES = 64;
  const METERS_PER_DEGREE = 111_320;

  type Parts = { points: Position[]; lines: Position[][]; rings: Position[][] };
  const append = <T>(into: T[], items: T[]): void => {
    for (const item of items) into.push(item);
  };
  const collect = (g: Geometry, parts: Parts): Parts => {
    switch (g.type) {
      case "Point":
        parts.points.push(g.coordinates);
        break;
      case "MultiPoint":
        append(parts.points, g.coordinates);
        break;
      case "LineString":
        parts.lines.push(g.coordinates);
        break;
      case "MultiLineString":
        append(parts.lines, g.coordinates);
        break;
      case "Polygon":
        append(parts.lines, g.coordinates);
        append(parts.rings, g.coordinates);
        break;
      case "MultiPolygon":
        for (const polygon of g.coordinates) {
          append(parts.lines, polygon);
          append(parts.rings, polygon);
        }
        break;
      case "GeometryCollection":
        for (const child of g.geometries) collect(child, parts);
        break;
    }
    return parts;
  };
  const validPairs = (positions: Position[]): LngLat[] => {
    const pairs: LngLat[] = [];
    for (const [lng, lat] of positions) {
      if (
        lng !== undefined &&
        lat !== undefined &&
        Number.isFinite(lng) &&
        Number.isFinite(lat) &&
        Math.abs(lng) <= 180 &&
        Math.abs(lat) <= 90
      ) {
        pairs.push([lng, lat]);
      }
    }
    return pairs;
  };
  const thin = <T>(items: T[], max: number): T[] => {
    if (items.length <= max) return items;
    const step = items.length / max;
    return Array.from({ length: max }, (_, i) => itemAt(items, Math.floor(i * step)));
  };
  const metres = (a: LngLat, b: LngLat): number => {
    const kx = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
    return Math.hypot((b[0] - a[0]) * kx, b[1] - a[1]) * METERS_PER_DEGREE;
  };
  const parts = collect(geometry, { points: [], lines: [], rings: [] });
  const kept = thin(parts.lines, MAX_VERTICES / 2);
  const total = kept.reduce((n, line) => n + line.length, 0);
  const lines = kept.map((line) =>
    thin(validPairs(line), Math.max(2, Math.floor((MAX_VERTICES * line.length) / total))),
  );
  const out: LngLat[] = thin(validPairs(parts.points), MAX_VERTICES);
  let length = 0;
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) length += metres(itemAt(line, i - 1), itemAt(line, i));
  }
  const spacing = Math.max(corridorMeters, length / MAX_INTERIOR);
  for (const line of lines) {
    for (const [i, a] of line.entries()) {
      out.push(a);
      const b = line[i + 1];
      if (!b) continue;
      const steps = Math.min(MAX_INTERIOR, Math.floor(metres(a, b) / spacing));
      for (let k = 1; k <= steps; k++) {
        const t = k / (steps + 1);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  for (const p of out) {
    const snap = snapPreparedRoute(prepared, p);
    if (snap.segmentIndex >= 0 && snap.deviationMeters <= corridorMeters) return true;
  }
  const outer = parts.rings
    .flatMap((ring) => {
      if (ring.length < 4 || ring.length > MAX_RING_VERTICES) return [];
      const pairs = validPairs(ring);
      return pairs.length === ring.length ? [pairs] : [];
    })
    .slice(0, MAX_RINGS);
  if (outer.length === 0) return false;
  const inRing = (point: LngLat, ring: LngLat[]): boolean => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = itemAt(ring, i);
      const [xj, yj] = itemAt(ring, j);
      if (
        yi > point[1] !== yj > point[1] &&
        point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
      ) {
        inside = !inside;
      }
    }
    return inside;
  };
  const step = Math.max(1, Math.ceil(prepared.geometry.length / MAX_ROUTE_PROBES));
  for (let i = 0; i < prepared.geometry.length; i += step) {
    const vertex = prepared.geometry[i];
    if (vertex && outer.some((ring) => inRing(vertex, ring))) return true;
  }
  return false;
}

describe("isNearRoute differential parity", () => {
  it("matches reference across normal, boundary, GeometryCollection, huge, and degenerate inputs", () => {
    const diagonalRoute = prepareRouteMatcher(
      Array.from({ length: 200 }, (_, i) => [6.0 + i * 0.005, 50.0 + i * 0.003] as LngLat),
    );
    const farSquare = (lng: number, lat: number, size = 0.05): Position[] => [
      [lng, lat],
      [lng + size, lat],
      [lng + size, lat + size],
      [lng, lat + size],
      [lng, lat],
    ];
    const enclosingRing: Position[] = [
      [5.5, 49.5],
      [7.5, 49.5],
      [7.5, 51.0],
      [5.5, 51.0],
      [5.5, 49.5],
    ];
    const hugeEnclosing: Geometry = {
      type: "Polygon",
      coordinates: [
        [
          [-10, 35],
          [25, 35],
          [25, 65],
          [-10, 65],
          [-10, 35],
        ],
      ],
    };
    // 33 far rings followed by an enclosing ring tests MAX_RINGS=32 parity.
    const overRingBudget: Geometry = {
      type: "MultiPolygon",
      coordinates: [
        ...Array.from({ length: 33 }, (_, i) => [farSquare(12 + i * 0.1, 55)]),
        [enclosingRing],
      ],
    };

    const geometries: (Geometry | null | undefined)[] = [
      null,
      undefined,
      { type: "Point", coordinates: [6.5, 50.3] },
      { type: "Point", coordinates: [6.5, 50.3 + 995 / 111_195] },
      { type: "Point", coordinates: [6.5, 50.3 + 1005 / 111_195] },
      { type: "Point", coordinates: [12.0, 48.0] },
      { type: "Point", coordinates: [Number.NaN, 50.0] },
      { type: "Point", coordinates: [181, 50.0] },
      { type: "Point", coordinates: [6.5, -91] },
      {
        type: "MultiPoint",
        coordinates: [
          [999, 999],
          [6.5, 50.3],
        ],
      },
      {
        type: "LineString",
        coordinates: [
          [6.5, 50.1],
          [6.5, 50.5],
        ],
      },
      {
        type: "LineString",
        coordinates: [
          [10.0, 52.0],
          [10.2, 52.1],
        ],
      },
      {
        type: "MultiLineString",
        coordinates: [
          [
            [11.0, 48.0],
            [11.1, 48.1],
          ],
          [
            [6.49, 50.29],
            [6.51, 50.31],
          ],
        ],
      },
      { type: "Polygon", coordinates: [enclosingRing] },
      { type: "Polygon", coordinates: [farSquare(10.0, 52.0)] },
      hugeEnclosing,
      overRingBudget,
      {
        type: "GeometryCollection",
        geometries: [
          { type: "Point", coordinates: [13.4, 52.5] },
          { type: "Polygon", coordinates: [enclosingRing] },
        ],
      },
      {
        type: "GeometryCollection",
        geometries: [
          { type: "Point", coordinates: [Number.POSITIVE_INFINITY, 50] },
          { type: "LineString", coordinates: [] },
        ],
      },
    ];

    const corridors = [0, -50, Number.NaN, Number.POSITIVE_INFINITY, 250, 1000, 50_000, 5_000_000];
    let mismatches = 0;
    for (const corridorMeters of corridors) {
      for (const geom of geometries) {
        const expected = isNearRouteReference(geom, diagonalRoute, corridorMeters);
        const actual = isNearRoute(geom, diagonalRoute, corridorMeters);
        if (actual !== expected) mismatches++;
      }
    }
    expect(mismatches).toBe(0);
  });

  it("matches reference on antimeridian, polar, long-segment, and NaN-vertex routes", () => {
    const antimeridianRoute = prepareRouteMatcher([
      [179.95, 10.0],
      [-179.95, 10.0],
    ]);
    const polarRoute = prepareRouteMatcher([
      [10.0, 88.0],
      [12.0, 88.2],
      [14.0, 88.0],
    ]);
    const longSegmentRoute = prepareRouteMatcher([
      [5.0, 48.0],
      [7.5, 50.5],
      [10.0, 52.0],
    ]);
    const highLatRoute = prepareRouteMatcher([
      [10.0, 84.9],
      [10.5, 84.95],
      [11.0, 84.9],
    ]);
    const nanVertexRoute = prepareRouteMatcher([
      [6.0, 50.0],
      [Number.NaN, 50.0],
      [6.1, 50.0],
    ]);

    const cases: { route: PreparedRouteMatcher; geometries: Geometry[] }[] = [
      {
        route: antimeridianRoute,
        geometries: [
          { type: "Point", coordinates: [179.99, 10.0] },
          { type: "Point", coordinates: [-179.99, 10.0] },
          { type: "Point", coordinates: [0.0, 10.0] },
          {
            type: "LineString",
            coordinates: [
              [179.9, 9.9],
              [179.9, 10.1],
            ],
          },
        ],
      },
      {
        route: polarRoute,
        geometries: [
          { type: "Point", coordinates: [12.0, 88.2] },
          { type: "Point", coordinates: [12.0, 88.5] },
          { type: "Point", coordinates: [-168.0, 88.2] },
          {
            type: "Polygon",
            coordinates: [
              [
                [9.0, 87.5],
                [15.0, 87.5],
                [15.0, 89.0],
                [9.0, 89.0],
                [9.0, 87.5],
              ],
            ],
          },
        ],
      },
      {
        route: longSegmentRoute,
        geometries: [
          { type: "Point", coordinates: [7.5, 50.5] },
          { type: "Point", coordinates: [7.5, 50.6] },
          { type: "Point", coordinates: [20.0, 40.0] },
          {
            type: "LineString",
            coordinates: [
              [6.0, 50.0],
              [9.0, 49.0],
            ],
          },
        ],
      },
      {
        route: highLatRoute,
        geometries: [
          { type: "Point", coordinates: [10.5, 84.95] },
          { type: "Point", coordinates: [10.58, 84.95] },
          { type: "Point", coordinates: [10.9, 84.95] },
          { type: "Point", coordinates: [12.0, 84.95] },
        ],
      },
    ];

    let mismatches = 0;
    for (const { route: targetRoute, geometries } of cases) {
      for (const geom of geometries) {
        for (const corridor of [0, 1000, 10_000]) {
          const expected = isNearRouteReference(geom, targetRoute, corridor);
          const actual = isNearRoute(geom, targetRoute, corridor);
          if (actual !== expected) mismatches++;
        }
      }
    }
    expect(mismatches).toBe(0);

    // A route containing NaN disables bbox pruning so it preserves the exact reference behavior.
    const pointGeom: Geometry = { type: "Point", coordinates: [6.05, 50.0] };
    expect(() => isNearRouteReference(pointGeom, nanVertexRoute)).toThrow();
    expect(() => isNearRoute(pointGeom, nanVertexRoute)).toThrow();
    expect(isNearRoute({ type: "Point", coordinates: [999, 999] }, nanVertexRoute)).toBe(false);
  });

  it("matches reference on a heavy 5,000-vertex route with 200 mixed geometries", () => {
    const heavyRoute = prepareRouteMatcher(
      Array.from(
        { length: 5000 },
        (_, i) => [6.0 + i * 0.0005, 48.0 + i * 0.0008 + Math.sin(i / 40) * 0.02] as LngLat,
      ),
    );
    const geometries: Geometry[] = Array.from({ length: 200 }, (_, i) => {
      if (i % 5 === 0) {
        const v = itemAt(heavyRoute.geometry, (i * 23) % heavyRoute.geometry.length);
        const offsetDeg = ((i % 7) - 3) * 0.004;
        return {
          type: "LineString",
          coordinates: [
            [v[0] + offsetDeg, v[1] - 0.005],
            [v[0] + offsetDeg, v[1] + 0.005],
          ],
        };
      }
      if (i % 11 === 0) {
        const v = itemAt(heavyRoute.geometry, (i * 31) % heavyRoute.geometry.length);
        return {
          type: "Polygon",
          coordinates: [
            [
              [v[0] - 0.02, v[1] - 0.02],
              [v[0] + 0.02, v[1] - 0.02],
              [v[0] + 0.02, v[1] + 0.02],
              [v[0] - 0.02, v[1] + 0.02],
              [v[0] - 0.02, v[1] - 0.02],
            ],
          ],
        };
      }
      return {
        type: "Point",
        coordinates: [10.0 + (i % 20) * 0.2, 47.0 + Math.floor(i / 20) * 0.3],
      };
    });

    let mismatches = 0;
    for (const geom of geometries) {
      const expected = isNearRouteReference(geom, heavyRoute, ROUTE_CORRIDOR_METERS);
      const actual = isNearRoute(geom, heavyRoute, ROUTE_CORRIDOR_METERS);
      if (actual !== expected) mismatches++;
    }
    expect(mismatches).toBe(0);
  });
});
