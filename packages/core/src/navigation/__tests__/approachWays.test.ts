import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import { haversineDistance } from "../../utils/coordinates";
import { approachWayIdsFromWindow } from "../approachWays";

// ~1 m of latitude in degrees.
const M = 1 / 111_195;
const geometry: LngLat[] = [
  [0, 0],
  [0, 100 * M],
  [0, 200 * M],
  [0, 300 * M],
];

describe("approachWayIdsFromWindow", () => {
  it("picks the last edge ending at the manoeuvre point", () => {
    const ids = approachWayIdsFromWindow([{ stepIndex: 2, point: [0, 200 * M] }], {
      geometry,
      edges: [
        { wayId: 11, endShapeIndex: 1 },
        // Two edges end at the manoeuvre (a split way); the later one is the approach.
        { wayId: 22, endShapeIndex: 2 },
        { wayId: 23, endShapeIndex: 2 },
        { wayId: 33, endShapeIndex: 3 },
      ],
    });
    expect(ids).toEqual({ 2: 23 });
  });

  it("prefers the edge ending at the junction over a short outgoing piece within 5 m", () => {
    const withStub: LngLat[] = [...geometry.slice(0, 3), [0, 203 * M], [0, 300 * M]];
    const ids = approachWayIdsFromWindow([{ stepIndex: 2, point: [0, 200 * M] }], {
      geometry: withStub,
      edges: [
        { wayId: 11, endShapeIndex: 1 },
        { wayId: 22, endShapeIndex: 2 },
        // The outgoing way is split 3 m past the junction.
        { wayId: 44, endShapeIndex: 3 },
        { wayId: 45, endShapeIndex: 4 },
      ],
    });
    expect(ids).toEqual({ 2: 22 });
  });

  it("accepts an edge end within 5 m", () => {
    const ids = approachWayIdsFromWindow([{ stepIndex: 1, point: [0, 104 * M] }], {
      geometry,
      edges: [{ wayId: 11, endShapeIndex: 1 }],
    });
    expect(ids).toEqual({ 1: 11 });
  });

  it("no edge within 5 m gives no id", () => {
    const ids = approachWayIdsFromWindow([{ stepIndex: 1, point: [0, 150 * M] }], {
      geometry,
      edges: [
        { wayId: 11, endShapeIndex: 1 },
        { wayId: 22, endShapeIndex: 2 },
      ],
    });
    expect(ids).toEqual({});
  });

  it("picks the later edge on an exact distance tie across different grid cells", () => {
    const geo: LngLat[] = [];
    const edges: { wayId: number; endShapeIndex: number }[] = [];
    for (let i = 0; i < 60; i++) {
      geo.push([0.05 + i * 0.001, 0.05]);
      edges.push({ wayId: i, endShapeIndex: i });
    }
    // Cell boundary at x = 0.0001: westPt is in cell cx = 0, eastPt in cx = 1.
    // Grid iteration probes cx = 0 before cx = 1; put eastPt earlier and westPt
    // later in `edges` so later edge (2222) must win despite being visited first.
    const westPt: LngLat = [0.00008, 0];
    const eastPt: LngLat = [0.00012, 0];
    const midPt: LngLat = [0.0001, 0];
    expect(haversineDistance(westPt, midPt)).toBe(haversineDistance(eastPt, midPt));

    geo.push(eastPt);
    edges.push({ wayId: 1111, endShapeIndex: geo.length - 1 });
    geo.push(westPt);
    edges.push({ wayId: 2222, endShapeIndex: geo.length - 1 });

    // Exceed 256 maneuver * edge threshold to exercise the spatial grid.
    const maneuvers: { stepIndex: number; point: LngLat }[] = [{ stepIndex: 7, point: midPt }];
    for (let i = 0; i < 8; i++)
      maneuvers.push({ stepIndex: 100 + i, point: [0.05 + i * 0.001, 0.05] });

    const ids = approachWayIdsFromWindow(maneuvers, { geometry: geo, edges });
    expect(ids[7]).toBe(2222);
    expect(ids).toEqual(referenceApproachWayIds(maneuvers, { geometry: geo, edges }));
  });

  it("respects exact 5 m boundary, duplicate stepIndex, polar, antimeridian, and NaN", () => {
    const geo: LngLat[] = [];
    const edges: { wayId: number; endShapeIndex: number }[] = [];
    for (let i = 0; i < 50; i++) {
      geo.push([1.0 + i * 0.001, 1.0]);
      edges.push({ wayId: 100 + i, endShapeIndex: i });
    }
    // Binary search for exact <= 5 m and > 5 m latitudes from [0, 0].
    let lo = 0;
    let hi = 0.0001;
    for (let iter = 0; iter < 60; iter++) {
      const mid = (lo + hi) / 2;
      if (haversineDistance([0, 0], [0, mid]) <= 5) lo = mid;
      else hi = mid;
    }
    geo.push([0, lo]);
    edges.push({ wayId: 501, endShapeIndex: geo.length - 1 });
    geo.push([0, hi]);
    edges.push({ wayId: 502, endShapeIndex: geo.length - 1 });
    // Polar and antimeridian edges (overflow list)
    geo.push([10, 88.5]);
    edges.push({ wayId: 601, endShapeIndex: geo.length - 1 });
    geo.push([-179.99999, 0]);
    edges.push({ wayId: 602, endShapeIndex: geo.length - 1 });
    // NaN and out-of-range edge
    geo.push([Number.NaN, 0]);
    edges.push({ wayId: 603, endShapeIndex: geo.length - 1 });
    edges.push({ wayId: 604, endShapeIndex: 9999 });

    const maneuvers: { stepIndex: number; point: LngLat }[] = [
      { stepIndex: 1, point: [0, 0] }, // hits 501 (<= 5m), rejects 502 (> 5m)
      { stepIndex: 2, point: [10, 88.5] }, // polar
      { stepIndex: 3, point: [179.99999, 0] }, // antimeridian wrap (~2.2 m to -179.99999)
      // Duplicate stepIndex: hit then miss must preserve earlier hit
      { stepIndex: 4, point: [0, 0] },
      { stepIndex: 4, point: [50, 50] },
      // Duplicate stepIndex: hit then later hit must overwrite
      { stepIndex: 5, point: [0, 0] },
      { stepIndex: 5, point: [10, 88.5] },
      { stepIndex: 6, point: [Number.NaN, 0] },
    ];
    for (let i = 0; i < 6; i++)
      maneuvers.push({ stepIndex: 10 + i, point: [1.0 + i * 0.001, 1.0] });

    const ids = approachWayIdsFromWindow(maneuvers, { geometry: geo, edges });
    expect(ids).toEqual(referenceApproachWayIds(maneuvers, { geometry: geo, edges }));
    expect(ids[1]).toBe(501);
    expect(ids[2]).toBe(601);
    expect(ids[3]).toBe(602);
    expect(ids[4]).toBe(501);
    expect(ids[5]).toBe(601);
    expect(ids[6]).toBeUndefined();
  });

  it("matches linear reference exactly across multi-seed randomized workloads", () => {
    const makeRng = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
    };

    for (let seed = 1; seed <= 30; seed++) {
      const rng = makeRng(seed * 65537);
      const edgeCount = seed <= 8 ? 4 + Math.floor(rng() * 12) : 40 + Math.floor(rng() * 160);
      const maneuverCount = seed <= 8 ? 2 + Math.floor(rng() * 10) : 12 + Math.floor(rng() * 35);
      let lng =
        seed % 9 === 0
          ? 179.8999
          : seed % 9 === 1
            ? 179.99998
            : seed % 9 === 2
              ? -179.99998
              : (rng() - 0.5) * 300;
      let lat =
        seed % 7 === 0
          ? 84.9999
          : seed % 7 === 1
            ? 88.2
            : seed % 7 === 2
              ? -85.1
              : (rng() - 0.5) * 150;
      const geo: LngLat[] = [[lng, lat]];
      for (let i = 0; i < edgeCount; i++) {
        lng += (rng() - 0.5) * 0.0003;
        lat += (rng() - 0.5) * 0.0003;
        geo.push([lng, lat]);
      }
      if (seed % 9 === 1) geo.push([-179.99998, lat]);
      const edges: { wayId: number; endShapeIndex: number }[] = [];
      for (let i = 0; i < edgeCount; i++) {
        const endShapeIndex = seed % 8 === 0 && i % 10 === 0 ? geo.length + 3 : i % geo.length;
        edges.push({ wayId: 1000 + i, endShapeIndex });
        if (i % 9 === 0) edges.push({ wayId: 9000 + i, endShapeIndex });
      }
      const maneuvers: { stepIndex: number; point: LngLat }[] = [];
      for (let m = 0; m < maneuverCount; m++) {
        const v = geo[Math.floor(rng() * geo.length)];
        if (!v) continue;
        const stepIndex = seed % 4 === 0 ? m % Math.max(1, Math.floor(maneuverCount / 2)) : m;
        maneuvers.push({
          stepIndex,
          point: [v[0] + (rng() - 0.5) * 0.00012, v[1] + (rng() - 0.5) * 0.00012],
        });
      }
      expect(approachWayIdsFromWindow(maneuvers, { geometry: geo, edges })).toEqual(
        referenceApproachWayIds(maneuvers, { geometry: geo, edges }),
      );
    }
  });
});

function referenceApproachWayIds(
  maneuverPoints: readonly { stepIndex: number; point: LngLat }[],
  matched: {
    geometry: readonly LngLat[];
    edges: readonly { wayId: number; endShapeIndex: number }[];
  },
): Record<number, number> {
  const ids: Record<number, number> = {};
  for (const { stepIndex, point } of maneuverPoints) {
    let nearest = 5;
    for (const edge of matched.edges) {
      const end = matched.geometry[edge.endShapeIndex];
      if (!end) continue;
      const distance = haversineDistance(end, point);
      if (distance <= nearest) {
        nearest = distance;
        ids[stepIndex] = edge.wayId;
      }
    }
  }
  return ids;
}
