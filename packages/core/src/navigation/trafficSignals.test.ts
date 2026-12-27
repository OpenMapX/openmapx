import { describe, expect, it } from "vitest";
import type { LngLat } from "../types/geometry";
import type { MatchResult } from "../types/routing";

import { cumulativeDistances, distanceAtVertex } from "./deadReckon";
import { extractTrafficSignals, signalAlongDistances, windowGeometry } from "./trafficSignals";

function match(partial: Partial<MatchResult>): MatchResult {
  return {
    geometry: [],
    edges: [],
    points: [],
    mode: "driving",
    ...partial,
  };
}

describe("extractTrafficSignals", () => {
  const geometry = [
    [6.95, 50.94],
    [6.96, 50.95],
    [6.97, 50.95],
    [6.98, 50.96],
  ] as const;

  it("returns the end-node coordinate of flagged edges", () => {
    const res = extractTrafficSignals(
      match({
        geometry: geometry.map((c) => [...c]),
        edges: [
          { length: 1, beginShapeIndex: 0, endShapeIndex: 1, endNodeTrafficSignal: true },
          { length: 1, beginShapeIndex: 1, endShapeIndex: 2 },
          { length: 1, beginShapeIndex: 2, endShapeIndex: 3, endNodeTrafficSignal: true },
        ],
      }),
    );
    expect(res).toEqual([
      [6.96, 50.95],
      [6.98, 50.96],
    ]);
  });

  it("dedupes a node shared by consecutive flagged edges", () => {
    const res = extractTrafficSignals(
      match({
        geometry: geometry.map((c) => [...c]),
        edges: [
          { length: 1, beginShapeIndex: 0, endShapeIndex: 1, endNodeTrafficSignal: true },
          { length: 1, beginShapeIndex: 1, endShapeIndex: 1, endNodeTrafficSignal: true },
        ],
      }),
    );
    expect(res).toEqual([[6.96, 50.95]]);
  });

  it("ignores edges whose endShapeIndex is out of range", () => {
    const res = extractTrafficSignals(
      match({
        geometry: geometry.map((c) => [...c]),
        edges: [{ length: 1, beginShapeIndex: 0, endShapeIndex: 99, endNodeTrafficSignal: true }],
      }),
    );
    expect(res).toEqual([]);
  });

  it("returns [] when there are no edges", () => {
    expect(extractTrafficSignals(match({ geometry: geometry.map((c) => [...c]) }))).toEqual([]);
  });
});

describe("windowGeometry", () => {
  // 6 points; consecutive points well over 1m apart so endMeters is positive.
  const geo = [
    [0, 0],
    [0, 0.001],
    [0, 0.002],
    [0, 0.003],
    [0, 0.004],
    [0, 0.005],
  ] as [number, number][];

  it("returns the whole geometry in one window when under the cap", () => {
    const w = windowGeometry(geo, 0, 100);
    expect(w.trace).toHaveLength(6);
    expect(w.done).toBe(true);
    expect(w.endMeters).toBeGreaterThan(0);
  });

  it("caps the window at maxPoints and reports the next start", () => {
    const w = windowGeometry(geo, 0, 3);
    expect(w.trace).toHaveLength(3);
    expect(w.done).toBe(false);
    // overlap by one point: next window starts at the last point of this one
    expect(w.nextStart).toBe(2);
  });

  it("bounds sparse long routes by distance with overlapping windows through the destination", () => {
    const long: [number, number][] = [
      [0, 0],
      [0, 0.3],
      [0, 0.6],
      [0, 0.9],
      [0, 1.2],
      [0, 1.5],
    ];
    const cum = cumulativeDistances(long);
    const first = windowGeometry(long, 0, 4500, cum, 100_000);
    expect(first.trace).toEqual([
      [0, 0],
      [0, 0.3],
      [0, 0.6],
    ]);
    expect(first.nextStart).toBe(2);
    expect(first.done).toBe(false);
    expect(first.endMeters).toBeLessThanOrEqual(100_000);

    const second = windowGeometry(long, first.nextStart, 4500, cum, 100_000);
    expect(second.trace).toEqual([
      [0, 0.6],
      [0, 0.9],
      [0, 1.2],
    ]);
    expect(second.nextStart).toBe(4);
    expect(second.done).toBe(false);
    expect(second.endMeters - first.endMeters).toBeLessThanOrEqual(100_000);

    const last = windowGeometry(long, second.nextStart, 4500, cum, 100_000);
    expect(last.trace).toEqual([
      [0, 1.2],
      [0, 1.5],
    ]);
    expect(last.done).toBe(true);
  });

  it("still advances when a single segment exceeds the distance budget", () => {
    const w = windowGeometry(geo, 0, 4500, undefined, 50);
    expect(w.trace).toEqual([
      [0, 0],
      [0, 0.001],
    ]);
    expect(w.nextStart).toBe(1);
    expect(w.done).toBe(false);
  });

  it("advances from a mid-route start and terminates", () => {
    const w = windowGeometry(geo, 2, 3);
    expect(w.trace).toEqual([
      [0, 0.002],
      [0, 0.003],
      [0, 0.004],
    ]);
    expect(w.done).toBe(false);
    expect(w.nextStart).toBe(4);
    const last = windowGeometry(geo, w.nextStart, 3);
    expect(last.done).toBe(true);
  });

  it("treats degenerate geometry as done with an empty trace", () => {
    const w = windowGeometry([[0, 0]], 0, 100);
    expect(w.trace).toEqual([]);
    expect(w.done).toBe(true);
    expect(w.endMeters).toBe(0);
  });

  it("is done with an empty trace when starting at the last point", () => {
    const w = windowGeometry(geo, 5, 3);
    expect(w.trace).toEqual([]);
    expect(w.done).toBe(true);
    expect(w.nextStart).toBe(6);
  });
});

describe("signalAlongDistances", () => {
  // An eastbound line along the equator, ~111 m per 0.001°.
  const line: [number, number][] = [
    [0, 0],
    [0.001, 0],
    [0.002, 0],
    [0.003, 0],
    [0.004, 0],
  ];
  const cum = cumulativeDistances(line);

  it("signal along-distances follow route order and drop far signals", () => {
    const along = signalAlongDistances(
      [
        [0.0025, 0.00005], // ~5.6 m north of the line at ~278 m
        [0.0005, 0], // on the line at ~56 m
        [0.0015, 0.0003], // ~33 m off: not on the route
      ],
      line,
      cum,
      0,
      4,
    );
    expect(along).toHaveLength(2);
    expect(along[0]).toBeCloseTo(55.66, 0);
    expect(along[1]).toBeCloseTo(278.3, 0);
  });

  it("only projects onto the window's own segments", () => {
    // The window spans vertices 2–4; the signal at ~56 m lies before it.
    expect(signalAlongDistances([[0.0005, 0]], line, cum, 2, 4)).toEqual([]);
    const inside = signalAlongDistances([[0.0035, 0]], line, cum, 2, 4);
    expect(inside[0]).toBeCloseTo(389.6, 0);
  });

  it("gives none without signals or segments", () => {
    expect(signalAlongDistances([], line, cum, 0, 4)).toEqual([]);
    expect(signalAlongDistances([[0.0005, 0]], line, cum, 3, 3)).toEqual([]);
  });

  it("clamps out-of-range window bounds and rejects exact > 15 m signals", () => {
    const exact15m = 15 / 111_320;
    const justOver15m = (15 + 1e-6) / 111_320;
    const res = signalAlongDistances(
      [
        [0.0005, exact15m],
        [0.0015, justOver15m],
      ],
      line,
      cum,
      -5,
      999,
    );
    expect(res).toHaveLength(1);
    expect(res[0]).toBeCloseTo(55.66, 0);
  });

  it("picks the earlier segment on an exact distance tie across grid cells", () => {
    // Build >256 signal*segment pairs to exercise the spatial grid path.
    // Segment 10 lies north of y = 0.0002 (cell cy = 1), segment 30 lies
    // symmetrically south of y = 0.0002 (cell cy = 0). Grid probing visits
    // cy = 0 (seg 30) before cy = 1 (seg 10), yet earlier seg 10 must win.
    const geo: LngLat[] = [];
    for (let i = 0; i < 40; i++) geo.push([0.05 + i * 0.0003, 0.05]);
    geo[10] = [0.003, 0.00025];
    geo[11] = [0.004, 0.00025];
    geo[30] = [0.003, 0.00015];
    geo[31] = [0.004, 0.00015];
    const routeCum = cumulativeDistances(geo);

    const signals: LngLat[] = [];
    for (let i = 0; i < 15; i++) signals.push([0.0035, 0.0002]);

    const actual = signalAlongDistances(signals, geo, routeCum, 0, geo.length - 1);
    const expectedSeg10Mid = (distanceAtVertex(routeCum, 10) + distanceAtVertex(routeCum, 11)) / 2;
    expect(actual).toHaveLength(15);
    for (const value of actual) {
      expect(value).toBe(expectedSeg10Mid);
    }
  });

  it("handles long overflow segments (> 64 cells), polar, antimeridian, and non-finite inputs", () => {
    // Mix normal segments with >2 km highway segments (>64 cells at 0.0002°),
    // polar (>85°), and antimeridian (>179.9°) segments.
    const geo: LngLat[] = [];
    for (let i = 0; i < 40; i++) geo.push([6.95 + i * 0.0002, 50.94]);
    // 3 km eastbound highway segment (spans ~135 cells -> overflowSegments)
    geo.push([6.96, 50.94]);
    geo.push([7.0, 50.94]);
    // Polar segment (|lat| > 85 -> overflowSegments)
    geo.push([10, 88]);
    geo.push([10.005, 88]);
    // Antimeridian segment (|lng| > 179.9 -> overflowSegments)
    geo.push([179.99, 10]);
    geo.push([179.995, 10]);
    const routeCum = cumulativeDistances(geo);

    const signals: LngLat[] = [
      [6.98, 50.94 + 5 / 111_320], // mid-highway overflow segment
      [10.0025, 88], // polar signal (fallback linear scan)
      [179.9925, 10], // antimeridian signal (fallback linear scan)
      [Number.NaN, 50.94], // non-finite signal
      [Number.POSITIVE_INFINITY, 50.94],
    ];
    // Pad to force grid path
    for (let i = 0; i < 10; i++) signals.push([6.95 + i * 0.0002, 50.94]);

    const reference = referenceSignalAlongDistances(signals, geo, routeCum, 0, geo.length - 1);
    const actual = signalAlongDistances(signals, geo, routeCum, 0, geo.length - 1);
    expect(actual).toEqual(reference);
    expect(actual.length).toBe(13);

    // Non-finite route vertex triggers exact fallback parity
    const geoWithNaN: LngLat[] = [...geo];
    geoWithNaN[20] = [Number.NaN, 50.94];
    expect(signalAlongDistances(signals, geoWithNaN, routeCum, 0, geoWithNaN.length - 1)).toEqual(
      referenceSignalAlongDistances(signals, geoWithNaN, routeCum, 0, geoWithNaN.length - 1),
    );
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
      const rng = makeRng(seed * 48271);
      const vertices = seed <= 8 ? 5 + Math.floor(rng() * 10) : 45 + Math.floor(rng() * 120);
      const sigCount = seed <= 8 ? 2 + Math.floor(rng() * 12) : 12 + Math.floor(rng() * 30);
      let lng =
        seed % 9 === 0
          ? 179.895
          : seed % 9 === 1
            ? 179.995
            : seed % 9 === 2
              ? -179.995
              : (rng() - 0.5) * 300;
      let lat =
        seed % 7 === 0
          ? 84.995
          : seed % 7 === 1
            ? 87.5
            : seed % 7 === 2
              ? -85.5
              : (rng() - 0.5) * 150;
      let heading = rng() * Math.PI * 2;
      const geo: LngLat[] = [[lng, lat]];
      for (let i = 1; i < vertices; i++) {
        heading += (rng() - 0.5) * 0.4;
        const step = seed % 4 === 0 && i % 15 === 0 ? 0.025 : 0.0001 + rng() * 0.0003;
        lng += Math.cos(heading) * step;
        lat += Math.sin(heading) * step;
        geo.push([lng, lat]);
      }
      // Inject occasional coincident loop segment to force exact ties
      if (seed % 5 === 0 && geo.length > 12) {
        const a = geo[4];
        const b = geo[5];
        if (a && b) {
          geo[geo.length - 3] = [a[0], a[1]];
          geo[geo.length - 2] = [b[0], b[1]];
        }
      }
      const routeCum = cumulativeDistances(geo);
      const signals: LngLat[] = [];
      for (let i = 0; i < sigCount; i++) {
        const idx = Math.floor(rng() * (geo.length - 1));
        const a = geo[idx];
        const b = geo[idx + 1];
        if (!a || !b) continue;
        const t = rng();
        const off = rng() < 0.3 ? 0.0003 : 0.00014;
        signals.push([
          a[0] + t * (b[0] - a[0]) + (rng() - 0.5) * off,
          a[1] + t * (b[1] - a[1]) + (rng() - 0.5) * off,
        ]);
      }
      const fromIndex = seed % 3 === 0 ? Math.floor(rng() * Math.max(1, geo.length - 4)) : -1;
      const toIndex =
        seed % 3 === 0
          ? fromIndex + 1 + Math.floor(rng() * (geo.length - fromIndex))
          : geo.length + 3;

      const expected = referenceSignalAlongDistances(signals, geo, routeCum, fromIndex, toIndex);
      const actual = signalAlongDistances(signals, geo, routeCum, fromIndex, toIndex);
      expect(actual).toEqual(expected);
    }
  });
});

function referenceSignalAlongDistances(
  signals: LngLat[],
  geometry: LngLat[],
  cum: number[],
  fromIndex: number,
  toIndex: number,
): number[] {
  const last = Math.min(toIndex, geometry.length - 1);
  const along: number[] = [];
  for (const signal of signals) {
    const metresPerDegLat = 111_320;
    const metresPerDegLon = metresPerDegLat * Math.cos((signal[1] * Math.PI) / 180);
    const xy = (point: LngLat): [number, number] => [
      (point[0] - signal[0]) * metresPerDegLon,
      (point[1] - signal[1]) * metresPerDegLat,
    ];
    let best: { distance: number; along: number } | null = null;
    for (let i = Math.max(0, fromIndex); i < last; i++) {
      const a = geometry[i];
      const b = geometry[i + 1];
      if (!a || !b) continue;
      const [ax, ay] = xy(a);
      const [bx, by] = xy(b);
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
      const distance = Math.hypot(ax + t * dx, ay + t * dy);
      if (best && distance >= best.distance) continue;
      const start = distanceAtVertex(cum, i);
      best = { distance, along: start + t * (distanceAtVertex(cum, i + 1) - start) };
    }
    if (best && best.distance <= 15) along.push(best.along);
  }
  return along.sort((x, y) => x - y);
}
