import { assert, describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import {
  DEFAULT_CORRIDOR_PAD_METERS,
  PROGRESS_BUCKET_METERS,
  paddedRouteAheadBounds,
  poiAlongRoute,
  progressBucket,
  progressBucketStartMeters,
  ROUTE_SEARCH_CORRIDOR_METERS,
  routeAheadBounds,
  routeSearchChunks,
  routeSearchReach,
} from "../searchAlongRoute";

// Due-east route; 0.001° ≈ 111 m at the equator.
const geometry: LngLat[] = [
  [0, 0],
  [0.001, 0],
  [0.002, 0],
  [0.003, 0],
];

const poi = (id: string, lng: number, lat: number) => ({ id, coordinates: [lng, lat] as LngLat });

describe("poiAlongRoute", () => {
  it("keeps POIs ahead and within the corridor, sorted by along-distance", () => {
    const places = [
      poi("near-far", 0.0025, 0.0001), // ~278 m along, ~11 m off — ahead
      poi("near-close", 0.0015, 0.0001), // ~167 m along, ~11 m off — ahead, nearer
    ];
    const out = poiAlongRoute(places, geometry, 0, { speedMps: 14 });
    expect(out.map((o) => o.place.id)).toEqual(["near-close", "near-far"]);
    const [nearest] = out;
    assert.isDefined(nearest);
    expect(nearest.deviationMeters).toBeLessThan(20);
    expect(nearest.detourMeters).toBeCloseTo(2 * nearest.deviationMeters, 5);
  });

  it("drops POIs behind the current position", () => {
    const places = [poi("behind", 0.0005, 0)];
    expect(poiAlongRoute(places, geometry, 200, {})).toEqual([]);
  });

  it("drops POIs outside the corridor", () => {
    const places = [poi("far-off", 0.0015, 0.05)]; // ~5.5 km north of the line
    expect(poiAlongRoute(places, geometry, 0, { corridorMeters: 1200 })).toEqual([]);
  });

  it("looks less far off the route on foot and estimates the detour at the mode's own speed", () => {
    const places = [poi("close", 0.0015, 0.004), poi("far", 0.0025, 0.009)]; // ~445 m and ~1 km off
    const found = (mode: "walking" | "cycling" | "driving") =>
      poiAlongRoute(places, geometry, 0, routeSearchReach(mode)).map((poi) => [
        poi.place.id,
        Math.round(poi.detourSeconds / 60),
      ]);
    expect(found("walking")).toEqual([["close", 11]]);
    expect(found("cycling")).toEqual([
      ["close", 3],
      ["far", 7],
    ]);
    expect(found("driving")).toEqual([
      ["close", 1],
      ["far", 2],
    ]);
  });

  it("respects the look-ahead window", () => {
    const places = [poi("way-ahead", 0.0025, 0)]; // ~278 m along
    expect(poiAlongRoute(places, geometry, 0, { lookaheadMeters: 100 })).toEqual([]);
  });
});

describe("routeAheadBounds", () => {
  it("bounds the vertices within the look-ahead window", () => {
    // From 0 m, look ahead 250 m → includes vertices at 0, ~111, ~222 m (lng 0, 0.001, 0.002).
    const b = routeAheadBounds(geometry, 0, 250);
    expect(b).not.toBeNull();
    expect(b?.west).toBeCloseTo(0, 6);
    expect(b?.east).toBeCloseTo(0.002, 6);
  });

  it("returns null when nothing is in range", () => {
    expect(routeAheadBounds(geometry, 100_000, 1000)).toBeNull();
  });
});

/** Metres of longitude per degree at `latDeg`. */
function metersPerDegLon(latDeg: number): number {
  return 111_320 * Math.cos((latDeg * Math.PI) / 180);
}

/** A straight west→east route at `latDeg`, `meters` long, with `points` vertices. */
function straightRoute(latDeg: number, meters: number, points = 50): LngLat[] {
  const dLonTotal = meters / metersPerDegLon(latDeg);
  return Array.from(
    { length: points },
    (_, i) => [(dLonTotal * i) / (points - 1), latDeg] as LngLat,
  );
}

/** A due-north route at `lonDeg`, spanning `fromLat`..`toLat`, with `points` vertices. */
function northSouthRoute(lonDeg: number, fromLat: number, toLat: number, points = 50): LngLat[] {
  return Array.from(
    { length: points },
    (_, i) => [lonDeg, fromLat + ((toLat - fromLat) * i) / (points - 1)] as LngLat,
  );
}

/** True when every box's `west <= east` and both fall inside [-180, 180]. */
function allNonWrapping(boxes: { west: number; east: number }[]): boolean {
  return boxes.every((b) => b.west <= b.east && b.west >= -180 && b.east <= 180);
}

describe("paddedRouteAheadBounds", () => {
  it("bounds a 60 km route at several progress values with interpolated, padded edges", () => {
    const route = straightRoute(50, 60_000, 400);
    for (const from of [0, 10_000, 25_000, 45_000, 59_000]) {
      const boxes = paddedRouteAheadBounds(route, from, 25_000);
      expect(boxes).not.toBeNull();
      expect(boxes).toHaveLength(1);
      const [box] = boxes ?? [];
      assert.isDefined(box);
      expect(box.west).toBeLessThanOrEqual(box.east);
      expect(box.south).toBeLessThanOrEqual(box.north);
      // The window must reach at least as far as an unpadded scan would.
      const plain = routeAheadBounds(route, from, 25_000);
      if (plain) {
        expect(box.west).toBeLessThanOrEqual(plain.west);
        expect(box.east).toBeGreaterThanOrEqual(plain.east);
      }
    }
  });

  it("covers the window even when a single edge spans (or exceeds) it entirely", () => {
    // Two vertices, 200 km apart: no original vertex ever falls inside a
    // 2,000 m window in the middle of that edge, so the plain `routeAheadBounds`
    // finds nothing here (this is the gap this helper exists to close).
    const route: LngLat[] = [
      [0, 50],
      [200_000 / metersPerDegLon(50), 50],
    ];
    expect(routeAheadBounds(route, 1000, 2000)).toBeNull();

    const boxes = paddedRouteAheadBounds(route, 1000, 2000);
    expect(boxes).not.toBeNull();
    const [box] = boxes ?? [];
    assert.isDefined(box);
    // The window (1,000 m to 3,000 m along) plus 250 m padding on each side,
    // converted back to metres, should land close to 750..3,250 m — nowhere
    // near the edge's full 200 km span.
    const westMeters = box.west * metersPerDegLon(50);
    const eastMeters = box.east * metersPerDegLon(50);
    expect(westMeters).toBeGreaterThan(0);
    expect(westMeters).toBeLessThan(1000);
    expect(eastMeters).toBeGreaterThan(3000);
    expect(eastMeters).toBeLessThan(4000);
  });

  it("bounds a winding, doubling-back route by along-route distance rather than physical proximity", () => {
    // Advances, retreats, then advances past its previous extent — cumulative
    // distance is still monotonic even though the x-coordinate is not.
    const route: LngLat[] = [0, 1000, 400, 1400, 900, 2200].map(
      (eastMeters) => [eastMeters / metersPerDegLon(50), 50] as LngLat,
    );
    const boxes = paddedRouteAheadBounds(route, 500, 1000);
    expect(boxes).not.toBeNull();
    const [box] = boxes ?? [];
    assert.isDefined(box);
    expect(Number.isFinite(box.west)).toBe(true);
    expect(Number.isFinite(box.east)).toBe(true);
    expect(box.west * metersPerDegLon(50)).toBeCloseTo(250, -1);
    expect(box.east * metersPerDegLon(50)).toBeCloseTo(1250, -1);
  });

  it("stays finite at high latitude (~78°) instead of blowing up the longitude padding", () => {
    const route = straightRoute(78, 20_000, 100);
    const boxes = paddedRouteAheadBounds(route, 5000, 10_000);
    expect(boxes).not.toBeNull();
    const [box] = boxes ?? [];
    assert.isDefined(box);
    expect(Number.isFinite(box.west)).toBe(true);
    expect(Number.isFinite(box.east)).toBe(true);
    expect(Number.isFinite(box.south)).toBe(true);
    expect(Number.isFinite(box.north)).toBe(true);
    expect(box.north).toBeLessThanOrEqual(90);
    expect(box.south).toBeGreaterThanOrEqual(-90);
  });

  it("bounds an equator-crossing route with both a negative south and a positive north", () => {
    const route = northSouthRoute(10, -0.5, 0.5, 100);
    const total = (0.5 - -0.5) * 110_540;
    const boxes = paddedRouteAheadBounds(route, total / 2 - 5000, 10_000);
    expect(boxes).not.toBeNull();
    const [box] = boxes ?? [];
    assert.isDefined(box);
    expect(box.south).toBeLessThan(0);
    expect(box.north).toBeGreaterThan(0);
  });

  it("splits a dateline-crossing window into non-wrapping boxes that together cover the geometry", () => {
    const route: LngLat[] = [
      [179.99, 10],
      [179.995, 10],
      [-179.995, 10],
      [-179.99, 10],
    ];
    const boxes = paddedRouteAheadBounds(route, 0, 5000);
    expect(boxes).not.toBeNull();
    const list = boxes ?? [];
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(list.length).toBeLessThanOrEqual(2);
    expect(allNonWrapping(list)).toBe(true);
    // Every geometry longitude must fall inside one of the returned boxes.
    for (const [lng] of route) {
      const covered = list.some((box) => lng >= box.west - 1e-9 && lng <= box.east + 1e-9);
      expect(covered).toBe(true);
    }
  });

  it("returns null for degenerate input instead of throwing", () => {
    expect(paddedRouteAheadBounds([], 0, 1000)).toBeNull();
    expect(paddedRouteAheadBounds([[0, 0]], 0, 1000)).toBeNull();
    expect(
      paddedRouteAheadBounds(
        [
          [0, 0],
          [Number.NaN, 1],
        ],
        0,
        1000,
      ),
    ).toBeNull();
    expect(
      paddedRouteAheadBounds(
        [
          [0, 0],
          [1, Number.POSITIVE_INFINITY],
        ],
        0,
        1000,
      ),
    ).toBeNull();
    expect(paddedRouteAheadBounds(geometry, Number.NaN, 1000)).toBeNull();
    expect(paddedRouteAheadBounds(geometry, 0, Number.NaN)).toBeNull();
  });

  it("widens the box by approximately the padding distance at a known latitude", () => {
    const route = straightRoute(52, 5000, 20);
    const unpadded = paddedRouteAheadBounds(route, 1000, 2000, 0);
    const padded = paddedRouteAheadBounds(route, 1000, 2000, DEFAULT_CORRIDOR_PAD_METERS);
    expect(unpadded).not.toBeNull();
    expect(padded).not.toBeNull();
    const [u] = unpadded ?? [];
    const [p] = padded ?? [];
    assert.isDefined(u);
    assert.isDefined(p);
    const westWidenMeters = (u.west - p.west) * metersPerDegLon(52);
    const northWidenMeters = (p.north - u.north) * 110_540;
    expect(westWidenMeters).toBeGreaterThan(DEFAULT_CORRIDOR_PAD_METERS * 0.9);
    expect(westWidenMeters).toBeLessThan(DEFAULT_CORRIDOR_PAD_METERS * 1.1);
    expect(northWidenMeters).toBeGreaterThan(DEFAULT_CORRIDOR_PAD_METERS * 0.9);
    expect(northWidenMeters).toBeLessThan(DEFAULT_CORRIDOR_PAD_METERS * 1.1);
  });
});

describe("progressBucket", () => {
  it("buckets along-route distance into stable 5 km windows", () => {
    expect(PROGRESS_BUCKET_METERS).toBe(5000);
    expect(progressBucket(0)).toBe(0);
    expect(progressBucket(4999)).toBe(0);
    expect(progressBucket(5000)).toBe(1);
    expect(progressBucket(5001)).toBe(1);
    for (const distance of [12_342, 12_345, 12_348]) expect(progressBucket(distance)).toBe(2);
  });

  it("recovers the bucket's start distance", () => {
    expect(progressBucketStartMeters(0)).toBe(0);
    expect(progressBucketStartMeters(1)).toBe(5000);
    expect(progressBucketStartMeters(2)).toBe(10_000);
    expect(progressBucketStartMeters(progressBucket(12_345))).toBe(10_000);
  });
});

describe("routeSearchChunks", () => {
  // Due east along the equator; 1° of longitude ≈ 111.32 km.
  const eastLine = (km: number): LngLat[] => {
    const points: LngLat[] = [];
    for (let i = 0; i <= km; i++) points.push([i / 111.32, 0]);
    return points;
  };
  const contains = (
    boxes: { west: number; east: number; south: number; north: number }[],
    [lng, lat]: LngLat,
  ) => boxes.some((b) => lng >= b.west && lng <= b.east && lat >= b.south && lat <= b.north);

  it("splits a whole route into 25 km windows ending at the route's end", () => {
    const { chunks, totalMeters, searchedMeters } = routeSearchChunks(eastLine(60));
    expect(chunks.map((c) => Math.round(c.endMeters / 1000))).toEqual([25, 50, 60]);
    expect(chunks.map((c) => Math.round(c.startMeters / 1000))).toEqual([0, 25, 50]);
    expect(Math.round(totalMeters / 1000)).toBe(60);
    expect(searchedMeters).toBe(totalMeters);
  });

  it("caps a long route at 40 windows and reports the searched length", () => {
    const { chunks, totalMeters, searchedMeters } = routeSearchChunks(eastLine(1200));
    expect(chunks).toHaveLength(40);
    expect(searchedMeters).toBe(1_000_000);
    expect(totalMeters).toBeGreaterThan(1_190_000);
    expect(chunks.at(-1)?.endMeters).toBe(1_000_000);
  });

  it("pads each window by the 1,200 m corridor", () => {
    expect(ROUTE_SEARCH_CORRIDOR_METERS).toBe(1200);
    const { chunks } = routeSearchChunks(eastLine(30));
    const [chunk] = chunks;
    assert.isDefined(chunk);
    const lat = 1100 / 111_320;
    for (const along of [1, 12, 24]) {
      expect(contains(chunk.boxes, [along / 111.32, lat])).toBe(true);
      expect(contains(chunk.boxes, [along / 111.32, -lat])).toBe(true);
    }
  });

  it("returns two boxes for a window crossing the antimeridian", () => {
    const route: LngLat[] = [
      [179.95, 0],
      [-179.95, 0],
    ];
    const { chunks } = routeSearchChunks(route);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.boxes).toHaveLength(2);
  });

  it("returns no windows for geometry too short to bound", () => {
    expect(routeSearchChunks([[0, 0]]).chunks).toEqual([]);
    expect(routeSearchChunks([]).chunks).toEqual([]);
  });

  it("matches repeated paddedRouteAheadBounds bit-for-bit across winding, high-latitude, antimeridian, boundary, and degenerate routes", () => {
    const compareAgainstReference = (
      route: LngLat[],
      opts: { chunkMeters?: number; maxChunks?: number; padMeters?: number } = {},
    ) => {
      const actual = routeSearchChunks(route, opts);
      const chunkMeters = opts.chunkMeters ?? 25_000;
      const padMeters = opts.padMeters ?? ROUTE_SEARCH_CORRIDOR_METERS;
      for (const chunk of actual.chunks) {
        const expectedBoxes = paddedRouteAheadBounds(
          route,
          chunk.startMeters,
          chunk.endMeters - chunk.startMeters,
          padMeters,
        );
        expect(chunk.boxes).toEqual(expectedBoxes);
      }
      expect(actual.chunks.length).toBeLessThanOrEqual(opts.maxChunks ?? 40);
      if (actual.chunks.length > 0) {
        expect(actual.chunks[0]?.startMeters).toBe(0);
        expect(actual.chunks.at(-1)?.endMeters).toBe(actual.searchedMeters);
        for (let i = 1; i < actual.chunks.length; i++) {
          expect(actual.chunks[i]?.startMeters).toBe(actual.chunks[i - 1]?.endMeters);
        }
      }
      if (chunkMeters > 0) {
        expect(actual.searchedMeters).toBeLessThanOrEqual(actual.totalMeters);
      }
    };

    // Winding multi-chunk route
    const winding = Array.from(
      { length: 400 },
      (_, i) =>
        [13.0 - (i / 399) * 3.0 + Math.sin(i * 0.2) * 0.04, 52.0 - (i / 399) * 1.5] as LngLat,
    );
    compareAgainstReference(winding);

    // High-latitude (78°N) route
    const highLat = straightRoute(78, 80_000, 300);
    compareAgainstReference(highLat);

    // Multi-chunk antimeridian crossing route
    const antimeridian: LngLat[] = Array.from({ length: 120 }, (_, i) => {
      const rawLng = 179.6 + (i / 119) * 0.8;
      return [rawLng > 180 ? rawLng - 360 : rawLng, 10 + Math.sin(i * 0.1) * 0.02] as LngLat;
    });
    compareAgainstReference(antimeridian);

    // Zero-length degenerate route & non-finite inputs
    compareAgainstReference([
      [10, 50],
      [10, 50],
    ]);
    expect(
      routeSearchChunks([
        [0, 0],
        [Number.NaN, 1],
      ]),
    ).toEqual({ chunks: [], totalMeters: 0, searchedMeters: 0 });
    expect(routeSearchChunks(eastLine(10), { padMeters: Number.NaN })).toEqual({
      chunks: [],
      totalMeters: 0,
      searchedMeters: 0,
    });
  });
});
