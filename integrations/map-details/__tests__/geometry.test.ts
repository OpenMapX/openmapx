import { describe, expect, it } from "vitest";
import {
  bufferPolyline,
  clipRingsToSquare,
  clipRingToSquare,
  convexHull,
  dashes,
  distanceToPolyline,
  minAreaRect,
  offsetPolyline,
  type Pt,
  pointInPolygon,
  polylineLength,
  type Ring,
  ringArea,
  slice,
  transformTemplate,
} from "../web/derive/geometry";

const totalArea = (rings: Ring[]) => rings.reduce((sum, ring) => sum + Math.abs(ringArea(ring)), 0);

function expectPoint(actual: Pt | undefined, expected: Pt, digits = 9) {
  expect(actual?.[0]).toBeCloseTo(expected[0], digits);
  expect(actual?.[1]).toBeCloseTo(expected[1], digits);
}

const REF_EPSILON = 1e-9;
const REF_FAN_STEP_RAD = Math.PI / 6;
const REF_MITRE_LIMIT = 2;

function refDedupe(line: readonly Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of line) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > REF_EPSILON || Math.abs(last[1] - p[1]) > REF_EPSILON) {
      out.push([p[0], p[1]]);
    }
  }
  return out;
}

function refDirection(a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  return [dx / length, dy / length];
}

function refRightNormal(d: Pt): Pt {
  return [-d[1], d[0]];
}

function refDashes(line: readonly Pt[], dash: number, gap: number): Pt[][] {
  const total = polylineLength(line);
  const pieces: Pt[][] = [];
  for (let start = 0; start < total - REF_EPSILON; start += dash + gap) {
    const piece = slice(line, start, Math.min(start + dash, total));
    if (piece.length >= 2) pieces.push(piece);
  }
  return pieces;
}

function refBufferPolyline(line: readonly Pt[], halfWidth: number): Ring[] {
  const points = refDedupe(line);
  const rings: Ring[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Pt;
    const b = points[i] as Pt;
    const [nx, ny] = refRightNormal(refDirection(a, b));
    const ox = nx * halfWidth;
    const oy = ny * halfWidth;
    rings.push([
      [a[0] + ox, a[1] + oy],
      [b[0] + ox, b[1] + oy],
      [b[0] - ox, b[1] - oy],
      [a[0] - ox, a[1] - oy],
    ]);
  }
  for (let i = 1; i < points.length - 1; i++) {
    const v = points[i] as Pt;
    const d1 = refDirection(points[i - 1] as Pt, v);
    const d2 = refDirection(v, points[i + 1] as Pt);
    const turn = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(turn) < REF_EPSILON && d1[0] * d2[0] + d1[1] * d2[1] > 0) continue;
    const side = turn > 0 ? -1 : 1;
    const n1 = refRightNormal(d1);
    const n2 = refRightNormal(d2);
    let a1 = Math.atan2(n1[1] * side, n1[0] * side);
    const a2 = Math.atan2(n2[1] * side, n2[0] * side);
    let sweep = a2 - a1;
    while (sweep > Math.PI) sweep -= 2 * Math.PI;
    while (sweep < -Math.PI) sweep += 2 * Math.PI;
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / REF_FAN_STEP_RAD));
    const fan: Ring = [[v[0], v[1]]];
    for (let s = 0; s <= steps; s++) {
      fan.push([v[0] + Math.cos(a1) * halfWidth, v[1] + Math.sin(a1) * halfWidth]);
      a1 += sweep / steps;
    }
    rings.push(fan);
  }
  return rings;
}

function refOffsetPolyline(line: readonly Pt[], offset: number): Pt[] {
  const points = refDedupe(line);
  if (points.length < 2) return points;
  const out: Pt[] = [];
  for (let i = 0; i < points.length; i++) {
    const v = points[i] as Pt;
    const before = i > 0 ? refRightNormal(refDirection(points[i - 1] as Pt, v)) : null;
    const after =
      i < points.length - 1 ? refRightNormal(refDirection(v, points[i + 1] as Pt)) : null;
    const n1 = before ?? (after as Pt);
    const n2 = after ?? (before as Pt);
    let mx = n1[0] + n2[0];
    let my = n1[1] + n2[1];
    const length = Math.hypot(mx, my);
    let scale = 1;
    if (length < REF_EPSILON) {
      mx = n1[0];
      my = n1[1];
    } else {
      mx /= length;
      my /= length;
      scale = Math.min(REF_MITRE_LIMIT, 1 / Math.max(mx * n1[0] + my * n1[1], REF_EPSILON));
    }
    out.push([v[0] + mx * offset * scale, v[1] + my * offset * scale]);
  }
  return out;
}

function refClipEdge(
  ring: Ring,
  inside: (p: Pt) => boolean,
  intersect: (a: Pt, b: Pt) => Pt,
): Ring {
  if (ring.length === 0) return [];
  const out: Ring = [];
  let prev = ring[ring.length - 1] as Pt;
  let inPrev = inside(prev);
  for (const cur of ring) {
    const inCur = inside(cur);
    if (inCur !== inPrev) out.push(intersect(prev, cur));
    if (inCur) out.push(cur);
    prev = cur;
    inPrev = inCur;
  }
  return out;
}

function refClipRingToSquare(ring: Ring, min: number, max: number): Ring | null {
  let clipped = refClipEdge(
    ring,
    (p) => p[0] >= min,
    (a, b) => [min, a[1] + ((b[1] - a[1]) * (min - a[0])) / (b[0] - a[0])],
  );
  clipped = refClipEdge(
    clipped,
    (p) => p[0] <= max,
    (a, b) => [max, a[1] + ((b[1] - a[1]) * (max - a[0])) / (b[0] - a[0])],
  );
  clipped = refClipEdge(
    clipped,
    (p) => p[1] >= min,
    (a, b) => [a[0] + ((b[0] - a[0]) * (min - a[1])) / (b[1] - a[1]), min],
  );
  clipped = refClipEdge(
    clipped,
    (p) => p[1] <= max,
    (a, b) => [a[0] + ((b[0] - a[0]) * (max - a[1])) / (b[1] - a[1]), max],
  );
  return clipped.length >= 3 && Math.abs(ringArea(clipped)) > REF_EPSILON ? clipped : null;
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("geometry", () => {
  it("keeps a single-vertex fan when a malformed vertex makes the turn undefined", () => {
    const line: Pt[] = [
      [0, 0],
      [1, 0],
      [NaN, 1],
    ];
    const rings = bufferPolyline(line, 1);
    expect(rings.at(-1)).toEqual([[1, 0]]);
    expect(rings).toEqual(refBufferPolyline(line, 1));
  });

  it.each([NaN, Infinity])("discards earlier dashes when a later segment ends at %s", (x) => {
    const line: Pt[] = [
      [0, 0],
      [10, 0],
      [x, 0],
    ];
    expect(dashes(line, 3, 6)).toEqual([]);
    expect(dashes(line, 3, -1)).toEqual([]);
  });

  it.each([
    [NaN, 10],
    [0, NaN],
  ])("rejects invalid clipping bounds %s and %s", (min, max) => {
    const ring: Ring = [
      [1, 1],
      [4, 1],
      [4, 4],
      [1, 4],
    ];
    expect(clipRingToSquare(ring, min, max)).toBeNull();
    expect(clipRingsToSquare([ring], min, max)).toEqual([]);
  });

  it("measures ring area with the shoelace formula", () => {
    expect(
      ringArea([
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ]),
    ).toBe(12);
  });

  it("buffers a straight line into a flat-capped strip", () => {
    const rings = bufferPolyline(
      [
        [0, 0],
        [10, 0],
      ],
      3,
    );
    expect(Math.abs(totalArea(rings) - 60)).toBeLessThan(0.01);
  });

  it("fills the outer side of a bend with a fan", () => {
    const rings = bufferPolyline(
      [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
      1,
    );
    // Two 10 × 2 quads plus a quarter disc of radius 1 at the corner.
    expect(Math.abs(totalArea(rings) - (40 + Math.PI / 4))).toBeLessThan(0.05);
  });

  it("offsets to the right of travel and keeps a right angle at the mitre point", () => {
    const line = offsetPolyline(
      [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
      1,
    );
    expect(line).toHaveLength(3);
    expectPoint(line[0], [0, 1]);
    expectPoint(line[1], [9, 1]);
    expectPoint(line[2], [9, 10]);
  });

  it("limits the mitre to twice the offset on sharp turns", () => {
    const line = offsetPolyline(
      [
        [0, 0],
        [10, 0],
        [0, 0.5],
      ],
      1,
    );
    const corner = line[1] as Pt;
    expect(Math.hypot(corner[0] - 10, corner[1])).toBeLessThanOrEqual(2 + 1e-9);
  });

  it("measures, slices and dashes polylines", () => {
    const line: Pt[] = [
      [0, 0],
      [60, 0],
      [60, 40],
    ];
    expect(polylineLength(line)).toBe(100);
    expect(slice(line, 50, 70)).toEqual([
      [50, 0],
      [60, 0],
      [60, 10],
    ]);
    const pieces = dashes(line, 3, 6);
    expect(pieces).toHaveLength(12);
    expect(polylineLength(pieces[0] as Pt[])).toBeCloseTo(3, 9);
    expect(polylineLength(pieces[11] as Pt[])).toBeCloseTo(1, 9);
  });

  it("clips rings to a square", () => {
    const rings = clipRingsToSquare(
      [
        [
          [-5, 0],
          [5, 0],
          [5, 10],
          [-5, 10],
        ],
        [
          [20, 20],
          [30, 20],
          [30, 30],
        ],
      ],
      0,
      10,
    );
    expect(rings).toHaveLength(1);
    expect(Math.abs(ringArea(rings[0] as Ring))).toBeCloseTo(50, 9);
  });

  it("tests points against polygons with holes", () => {
    const outer: Ring = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    const hole: Ring = [
      [4, 4],
      [6, 4],
      [6, 6],
      [4, 6],
    ];
    expect(pointInPolygon([2, 2], outer, [hole])).toBe(true);
    expect(pointInPolygon([5, 5], outer, [hole])).toBe(false);
    expect(pointInPolygon([12, 5], outer, [hole])).toBe(false);
  });

  it("finds the nearest point on a polyline", () => {
    const result = distanceToPolyline(
      [5, 3],
      [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
    );
    expect(result).toEqual({ d: 3, segment: 0, t: 0.5 });
  });

  it("fits the minimum-area rectangle of a rotated pitch within a centimetre", () => {
    const angle = 0.37;
    const axis: Pt = [Math.cos(angle), Math.sin(angle)];
    const across: Pt = [-axis[1], axis[0]];
    const corner = (u: number, v: number): Pt => [
      100 + axis[0] * u + across[0] * v,
      50 + axis[1] * u + across[1] * v,
    ];
    const points = [
      corner(-52.5, -34),
      corner(52.5, -34),
      corner(52.5, 34),
      corner(-52.5, 34),
      corner(0, 0),
      corner(10, 5),
    ];
    const rect = minAreaRect(convexHull(points));
    expect(Math.abs(rect.length - 105)).toBeLessThan(0.01);
    expect(Math.abs(rect.width - 68)).toBeLessThan(0.01);
    expect(Math.abs(rect.centre[0] - 100)).toBeLessThan(0.01);
    expect(Math.abs(rect.centre[1] - 50)).toBeLessThan(0.01);
    expect(Math.abs(Math.abs(rect.axis[0] * axis[0] + rect.axis[1] * axis[1]) - 1)).toBeLessThan(
      1e-6,
    );
  });

  it("places a template along an axis", () => {
    const [ring] = transformTemplate(
      [
        [
          [0, 0],
          [0, 10],
        ],
      ],
      [100, 200],
      [1, 0],
      2,
    );
    expectPoint(ring?.[0], [100, 200]);
    expectPoint(ring?.[1], [120, 200]);
  });

  describe("differential parity and edge cases", () => {
    it("matches reference dashes across edge cases and 200+ vertex polylines", () => {
      expect(dashes([], 3, 6)).toEqual([]);
      expect(dashes([[1, 2]], 3, 6)).toEqual([]);
      expect(
        dashes(
          [
            [0, 0],
            [10, 0],
          ],
          0,
          6,
        ),
      ).toEqual([]);
      expect(
        dashes(
          [
            [0, 0],
            [10, 0],
          ],
          -3,
          6,
        ),
      ).toEqual([]);
      expect(
        dashes(
          [
            [0, 0],
            [10, 0],
          ],
          3,
          -3,
        ),
      ).toEqual([]);
      expect(
        dashes(
          [
            [0, 0],
            [10, 0],
          ],
          3,
          -5,
        ),
      ).toEqual([]);

      const cases: Array<{ line: Pt[]; dash: number; gap: number }> = [
        {
          line: [
            [5, 5],
            [5, 5],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [1e-10, 0],
            [10, 0],
            [10, 5e-10],
            [20, 0],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [2, 0],
          ],
          dash: 5,
          gap: 3,
        },
        {
          line: [
            [0, 0],
            [9, 0],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [9 + 1e-10, 0],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [9 + 2e-9, 0],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [3, 0],
            [9, 0],
            [12, 0],
            [21, 0],
          ],
          dash: 3,
          gap: 6,
        },
        {
          line: [
            [0, 0],
            [3, 4],
            [9, 12],
            [15, 20],
          ],
          dash: 5,
          gap: 5,
        },
        {
          line: [
            [0, 0],
            [20, 0],
          ],
          dash: 5,
          gap: -2,
        },
      ];
      for (const tc of cases) {
        expect(dashes(tc.line, tc.dash, tc.gap)).toEqual(refDashes(tc.line, tc.dash, tc.gap));
      }

      const rand = makeRng(101);
      for (let i = 0; i < 40; i++) {
        const vertices = i < 10 ? 220 : 2 + Math.floor(rand() * 50);
        const line: Pt[] = [];
        let x = (rand() - 0.5) * 100;
        let y = (rand() - 0.5) * 100;
        line.push([x, y]);
        for (let v = 1; v < vertices; v++) {
          if (rand() < 0.1) {
            line.push([x + (rand() - 0.5) * 1e-10, y + (rand() - 0.5) * 1e-10]);
          } else {
            x += (rand() - 0.5) * 15;
            y += (rand() - 0.5) * 15;
            line.push([x, y]);
          }
        }
        const dash = 1 + rand() * 7;
        const gap = rand() * 12;
        expect(dashes(line, dash, gap)).toEqual(refDashes(line, dash, gap));
      }
    });

    it("matches reference bufferPolyline on hairpins, collinear segments, duplicates and single segments", () => {
      const cases: Array<{ line: Pt[]; halfWidth: number }> = [
        { line: [], halfWidth: 1 },
        { line: [[4, 5]], halfWidth: 1 },
        {
          line: [
            [4, 5],
            [4, 5],
          ],
          halfWidth: 1,
        },
        {
          line: [
            [0, 0],
            [10, 5],
          ],
          halfWidth: 2.5,
        },
        {
          line: [
            [0, 0],
            [5, 0],
            [10, 0],
            [15, 0],
          ],
          halfWidth: 1,
        },
        {
          line: [
            [0, 0],
            [10, 0],
            [0, 0],
          ],
          halfWidth: 1,
        },
        {
          line: [
            [0, 0],
            [10, 0],
            [0, 0.05],
          ],
          halfWidth: 1,
        },
        {
          line: [
            [0, 0],
            [5, 0],
            [5, 0],
            [5 + 1e-11, 0],
            [5, 5],
          ],
          halfWidth: 1.2,
        },
      ];
      for (const tc of cases) {
        expect(bufferPolyline(tc.line, tc.halfWidth)).toEqual(
          refBufferPolyline(tc.line, tc.halfWidth),
        );
      }

      const rand = makeRng(202);
      for (let i = 0; i < 40; i++) {
        const vertices = 2 + Math.floor(rand() * 40);
        const line: Pt[] = [];
        for (let v = 0; v < vertices; v++) {
          if (v > 0 && rand() < 0.1) line.push([...(line[v - 1] as Pt)]);
          else line.push([(rand() - 0.5) * 150, (rand() - 0.5) * 150]);
        }
        const halfWidth = 0.075 + rand() * 4;
        expect(bufferPolyline(line, halfWidth)).toEqual(refBufferPolyline(line, halfWidth));
      }
    });

    it("matches reference offsetPolyline on mitre limits, reversals and duplicate points", () => {
      const cases: Pt[][] = [
        [],
        [[3, 4]],
        [
          [3, 4],
          [3, 4],
        ],
        [
          [0, 0],
          [10, 0],
        ],
        [
          [0, 0],
          [10, 0],
          [0, 0],
        ],
        [
          [0, 0],
          [10, 0],
          [0, 0.2],
        ],
        [
          [0, 0],
          [5, 0],
          [5, 0],
          [5, 5],
        ],
      ];
      for (const line of cases) {
        expect(offsetPolyline(line, 1.5)).toEqual(refOffsetPolyline(line, 1.5));
        expect(offsetPolyline(line, -1.5)).toEqual(refOffsetPolyline(line, -1.5));
      }

      const rand = makeRng(303);
      for (let i = 0; i < 40; i++) {
        const vertices = 1 + Math.floor(rand() * 40);
        const line: Pt[] = [];
        for (let v = 0; v < vertices; v++) {
          if (v > 0 && rand() < 0.1) line.push([...(line[v - 1] as Pt)]);
          else line.push([(rand() - 0.5) * 150, (rand() - 0.5) * 150]);
        }
        const offset = (rand() - 0.5) * 8;
        expect(offsetPolyline(line, offset)).toEqual(refOffsetPolyline(line, offset));
      }
    });

    it("matches reference clipRingToSquare across interior, exterior, straddling and degenerate rings", () => {
      const interior: Ring = [
        [2, 2],
        [8, 2],
        [8, 8],
        [2, 8],
      ];
      const clippedInterior = clipRingToSquare(interior, 0, 10);
      expect(clippedInterior).toEqual(interior);
      expect(clippedInterior).not.toBe(interior);

      const edgeRings: Ring[] = [
        [],
        [[5, 5]],
        [
          [0, 0],
          [10, 0],
        ],
        interior,
        [
          [-10, -10],
          [-2, -10],
          [-2, -2],
          [-10, -2],
        ],
        [
          [15, 2],
          [20, 2],
          [20, 8],
          [15, 8],
        ],
        [
          [-5, 2],
          [5, 2],
          [5, 8],
          [-5, 8],
        ],
        [
          [5, 2],
          [15, 2],
          [15, 8],
          [5, 8],
        ],
        [
          [2, -5],
          [8, -5],
          [8, 5],
          [2, 5],
        ],
        [
          [2, 5],
          [8, 5],
          [8, 15],
          [2, 15],
        ],
        [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
        ],
        [
          [-5, 2],
          [15, 2],
          [15, 8],
          [-5, 8],
        ],
        [
          [-5, -5],
          [15, -5],
          [15, 5],
          [-5, 5],
        ],
        [
          [-5, -5],
          [15, -5],
          [15, 15],
          [-5, 15],
        ],
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ],
        [
          [2, 2],
          [5, 2],
          [8, 2],
        ],
        [
          [10, 0],
          [15, 0],
          [15, 10],
          [10, 10],
        ],
      ];
      for (const ring of edgeRings) {
        expect(clipRingToSquare(ring, 0, 10)).toEqual(refClipRingToSquare(ring, 0, 10));
      }

      const rand = makeRng(404);
      const batch: Ring[] = [];
      for (let i = 0; i < 300; i++) {
        const cx = (rand() - 0.3) * 16;
        const cy = (rand() - 0.3) * 16;
        const rad = rand() * 8;
        const sides = 3 + Math.floor(rand() * 5);
        const ring: Ring = [];
        for (let s = 0; s < sides; s++) {
          const angle = (s / sides) * Math.PI * 2 + rand() * 0.2;
          ring.push([cx + Math.cos(angle) * rad, cy + Math.sin(angle) * rad]);
        }
        batch.push(ring);
      }
      const expectedBatch = batch
        .map((r) => refClipRingToSquare(r, 0, 10))
        .filter((r): r is Ring => r !== null);
      expect(clipRingsToSquare(batch, 0, 10)).toEqual(expectedBatch);
    });
  });
});
