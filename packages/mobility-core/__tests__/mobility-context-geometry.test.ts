import { describe, expect, it } from "vitest";
import {
  classifyMobilityRules,
  normalizeAndClipMobilityGeometry,
} from "../src/mobility-context-geometry.js";

const bbox = { west: 0, south: 0, east: 10, north: 10 };

describe("mobility context geometry", () => {
  it("clips using only the coordinates observed during validation", () => {
    let reads = 0;
    const point = [2, 1];
    Object.defineProperty(point, 0, { get: () => (++reads === 1 ? 2 : 20) });
    const geometry = normalizeAndClipMobilityGeometry(
      { type: "Polygon", coordinates: [[[1, 1], point, [1, 2], [1, 1]]] },
      bbox,
    );
    expect(geometry?.coordinates).toEqual([
      [
        [1, 1],
        [2, 1],
        [1, 2],
        [1, 1],
      ],
    ]);
    expect(reads).toBe(1);
  });

  it("iterates the MultiPolygon coordinates that passed the array check", () => {
    const ring = [
      [1, 1],
      [2, 1],
      [1, 2],
      [1, 1],
    ];
    let reads = 0;
    const geometry = normalizeAndClipMobilityGeometry(
      {
        type: "MultiPolygon",
        get coordinates() {
          return ++reads === 1 ? [[ring]] : [];
        },
      },
      bbox,
    );
    expect(geometry).toEqual({ type: "MultiPolygon", coordinates: [[ring]] });
    expect(reads).toBe(1);
  });

  it.each(["west", "east", "south", "north"])("rejects a non-finite %s bound", (edge) => {
    const polygon = {
      type: "Polygon" as const,
      coordinates: [
        [
          [1, 1],
          [2, 1],
          [1, 2],
          [1, 1],
        ],
      ],
    };
    for (const bound of [Number.NaN, Infinity, -Infinity]) {
      expect(normalizeAndClipMobilityGeometry(polygon, { ...bbox, [edge]: bound })).toBeNull();
    }
  });

  it("clips polygons deterministically while preserving holes", () => {
    const geometry = normalizeAndClipMobilityGeometry(
      {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [-2, -2],
              [12, -2],
              [12, 12],
              [-2, 12],
              [-2, -2],
            ],
            [
              [2, 2],
              [4, 2],
              [4, 4],
              [2, 4],
              [2, 2],
            ],
          ],
        ],
      },
      bbox,
    );
    expect(geometry?.type).toBe("MultiPolygon");
    expect(geometry?.coordinates[0]).toHaveLength(2);
    expect(geometry?.coordinates[0]?.[0]).toEqual([
      [0, 10],
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]);
  });

  it("rejects malformed geometry without affecting other features", () => {
    expect(
      normalizeAndClipMobilityGeometry(
        {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, "bad"],
              [1, 1],
              [0, 0],
            ],
          ],
        },
        bbox,
      ),
    ).toBeNull();
  });

  it("applies restriction precedence before explicit slow zones", () => {
    expect(
      classifyMobilityRules([
        {
          rideStartAllowed: true,
          rideEndAllowed: false,
          rideThroughAllowed: true,
          stationParking: true,
          maximumSpeedKph: 10,
        },
      ]),
    ).toEqual({ zoneClass: "no_parking", maximumSpeedKph: 10 });
    expect(
      classifyMobilityRules([
        {
          rideStartAllowed: true,
          rideEndAllowed: true,
          rideThroughAllowed: true,
          maximumSpeedKph: 10,
        },
      ]),
    ).toEqual({ zoneClass: "slow_zone", maximumSpeedKph: 10 });
  });
});

it("intersects a diagonal with the top edge before clamping to the corner", () => {
  // The segment crosses x=0 above the box at (0,12), then y=10 at (2,10).
  const geometry = normalizeAndClipMobilityGeometry(
    {
      type: "Polygon",
      coordinates: [
        [
          [-2, 14],
          [6, 6],
          [6, 14],
          [-2, 14],
        ],
      ],
    },
    bbox,
  );
  expect(geometry?.coordinates[0]).toContainEqual([2, 10]);
  expect(geometry?.coordinates[0]).not.toContainEqual([0, 10]);
});

it("does not promote a hole to a service area or return a zone inside its own exclusion", () => {
  const ring = [
    [-1, -1],
    [11, -1],
    [11, 11],
    [-1, 11],
    [-1, -1],
  ];
  const outer = [
    [-2, -2],
    [12, -2],
    [12, 12],
    [-2, 12],
    [-2, -2],
  ];
  for (const shell of [outer, [[1, "bad"]]]) {
    expect(
      normalizeAndClipMobilityGeometry({ type: "Polygon", coordinates: [shell, ring] }, bbox),
    ).toBeNull();
  }
});

it("matches reference Sutherland-Hodgman clipping across 500+ mixed geometries and edge cases", () => {
  type Pos = [number, number];
  type Boundary = "west" | "east" | "south" | "north";
  const same = (a: Pos, b: Pos) => a[0] === b[0] && a[1] === b[1];
  const open = (r: Pos[]) => {
    const f = r[0];
    const l = r.at(-1);
    return r.length > 1 && f && l && same(f, l) ? r.slice(0, -1) : r.slice();
  };
  const dedupeRef = (r: Pos[]) => {
    const out: Pos[] = [];
    for (const p of r) {
      const prev = out.at(-1);
      if (!prev || !same(prev, p)) out.push(p);
    }
    return open(out);
  };
  const areaRef = (r: Pos[]) => {
    let a = 0;
    let prev = r.at(-1);
    for (const p of r) {
      if (prev) a += prev[0] * p[1] - p[0] * prev[1];
      prev = p;
    }
    return a / 2;
  };
  const insideRef = (p: Pos, b: Boundary) =>
    b === "west"
      ? p[0] >= bbox.west
      : b === "east"
        ? p[0] <= bbox.east
        : b === "south"
          ? p[1] >= bbox.south
          : p[1] <= bbox.north;
  const intersectRef = (s: Pos, e: Pos, b: Boundary): Pos => {
    if (b === "west" || b === "east") {
      const x = b === "west" ? bbox.west : bbox.east;
      const t = s[0] === e[0] ? 0 : (x - s[0]) / (e[0] - s[0]);
      return [x, s[1] + (e[1] - s[1]) * t];
    }
    const y = b === "south" ? bbox.south : bbox.north;
    const t = s[1] === e[1] ? 0 : (y - s[1]) / (e[1] - s[1]);
    return [s[0] + (e[0] - s[0]) * t, y];
  };
  const clipRingRef = (ring: Pos[]): Pos[] | null => {
    let clipped = open(ring);
    for (const b of ["west", "east", "south", "north"] as const) {
      let prev = clipped.at(-1);
      if (!prev) return null;
      const out: Pos[] = [];
      let prevIn = insideRef(prev, b);
      for (const cur of clipped) {
        const curIn = insideRef(cur, b);
        if (curIn) {
          if (!prevIn) out.push(intersectRef(prev, cur, b));
          out.push(cur);
        } else if (prevIn) {
          out.push(intersectRef(prev, cur, b));
        }
        prev = cur;
        prevIn = curIn;
      }
      clipped = dedupeRef(out);
      if (clipped.length === 0) return null;
    }
    const norm = dedupeRef(open(clipped));
    const first = norm[0];
    if (!first || norm.length < 3 || Math.abs(areaRef(norm)) < 1e-10) return null;
    return [...norm, [first[0], first[1]]];
  };
  const parseRingRef = (v: unknown): Pos[] | null => {
    if (!Array.isArray(v)) return null;
    const res: Pos[] = [];
    for (const raw of v) {
      if (
        !Array.isArray(raw) ||
        raw.length < 2 ||
        typeof raw[0] !== "number" ||
        typeof raw[1] !== "number" ||
        !Number.isFinite(raw[0]) ||
        !Number.isFinite(raw[1])
      ) {
        return null;
      }
      res.push([raw[0], raw[1]]);
    }
    return res.length > 0 ? open(res) : null;
  };
  const refClip = (geometry: { type: "Polygon" | "MultiPolygon"; coordinates: unknown }) => {
    const parsePoly = (v: unknown) => {
      if (!Array.isArray(v)) return null;
      const rings = v.map(parseRingRef);
      return rings.length > 0 && rings.every((r) => r !== null) ? rings : null;
    };
    const polys =
      geometry.type === "Polygon"
        ? (() => {
            const p = parsePoly(geometry.coordinates);
            return p ? [p] : null;
          })()
        : Array.isArray(geometry.coordinates)
          ? geometry.coordinates.map(parsePoly).filter((p): p is Pos[][] => p !== null)
          : null;
    if (!polys || polys.length === 0) return null;
    const clipped = polys
      .map((poly) => {
        const outer = poly[0] ? clipRingRef(poly[0]) : null;
        if (!outer) return null;
        const holes = poly
          .slice(1)
          .map(clipRingRef)
          .filter((h): h is Pos[] => h !== null);
        const area = Math.abs(areaRef(outer)) - holes.reduce((s, h) => s + Math.abs(areaRef(h)), 0);
        return area > 1e-10 ? [outer, ...holes] : null;
      })
      .filter((p): p is Pos[][] => p !== null);
    const first = clipped[0];
    if (!first) return null;
    return geometry.type === "Polygon"
      ? { type: "Polygon" as const, coordinates: first }
      : { type: "MultiPolygon" as const, coordinates: clipped };
  };

  let seed = 0x13579bdf;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const circle = (cx: number, cy: number, rx: number, ry: number, n: number): Pos[] => {
    const pts: Pos[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2;
      pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
    }
    const first = pts[0];
    if (first) pts.push([first[0], first[1]]);
    return pts;
  };

  const cases: Array<{ type: "Polygon" | "MultiPolygon"; coordinates: unknown }> = [];
  for (let i = 0; i < 520; i += 1) {
    const kind = i % 10;
    if (kind < 4) {
      // Exterior on all 4 sides
      const cx = kind === 0 ? -5 - rand() * 3 : kind === 1 ? 15 + rand() * 3 : 5;
      const cy = kind === 2 ? -5 - rand() * 3 : kind === 3 ? 15 + rand() * 3 : 5;
      cases.push({ type: "Polygon", coordinates: [circle(cx, cy, 1.5, 1.5, 16)] });
    } else if (kind < 6) {
      // Strictly interior (with and without hole)
      const cx = 2 + rand() * 6;
      const cy = 2 + rand() * 6;
      const outer = circle(cx, cy, 1.2, 1.2, 18);
      const hole = circle(cx, cy, 0.3, 0.3, 10);
      cases.push({ type: "Polygon", coordinates: kind === 4 ? [outer] : [outer, hole] });
    } else if (kind < 9) {
      // Crossing 1, 2, 3, or 4 edges
      const cx = (rand() - 0.1) * 12;
      const cy = (rand() - 0.1) * 12;
      const r = 1.5 + rand() * 6;
      const outer = circle(cx, cy, r, r, 20);
      const hole = circle(cx + 0.5, cy - 0.5, r * 0.35, r * 0.35, 12);
      cases.push({ type: "Polygon", coordinates: i % 2 === 0 ? [outer, hole] : [outer] });
    } else {
      // MultiPolygon mixing exterior, interior, crossing, and invalid polygons
      cases.push({
        type: "MultiPolygon",
        coordinates: [
          [circle(-4, 5, 1, 1, 10)],
          [circle(5, 5, 1.5, 1.5, 12)],
          [circle(0, 5, 2, 2, 14), circle(0.2, 5, 0.5, 0.5, 8)],
          [circle(5, 5, 1, 1, 8), [[1, Number.NaN]]],
        ],
      });
    }
  }
  // Explicit boundary touch, sliver, duplicate vertex, and malformed hole cases
  cases.push(
    {
      type: "Polygon",
      coordinates: [
        [
          [-1, 0],
          [5, 0],
          [5, 4],
          [-1, 4],
          [-1, 0],
        ],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [2, 2],
          [2, 2],
          [6, 2],
          [6, 6],
          [6, 6],
          [2, 6],
          [2, 2],
        ],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [1, 1],
          [2, 1],
          [2, 1 + 1e-12],
          [1, 1],
        ],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [1, 1],
          [8, 1],
          [8, 8],
          [1, 8],
          [1, 1],
        ],
        [],
      ],
    },
  );

  for (const [idx, geometry] of cases.entries()) {
    expect(normalizeAndClipMobilityGeometry(geometry, bbox), `case #${idx}`).toEqual(
      refClip(geometry),
    );
  }
});
