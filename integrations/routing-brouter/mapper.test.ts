import { haversineDistance, indexAt, itemAt, type LngLat, numberAt } from "@openmapx/core";
import { nth } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import fixture from "./__fixtures__/aachen.json";
import { mapBrouterRoute } from "./mapper";

const points: [number, number][] = [
  [6.08, 50.775],
  [6.09, 50.777],
  [6.1, 50.78],
];
const copy = () => structuredClone(fixture);
describe("BRouter route mapping", () => {
  it("maps a real three-stop route with aligned navigation and uniform heights", () => {
    const route = mapBrouterRoute(fixture, points, { lang: "de" });
    expect(route.mode).toBe("cycling");
    expect(route.distance).toBe(2104);
    expect(route.duration).toBe(326);
    expect(route.legs).toHaveLength(2);
    expect(nth(route.steps, 0).maneuver?.type).toBe("depart");
    expect(route.steps.at(-1)?.maneuver?.type).toBe("arrive");
    expect(nth(route.steps, 0).instruction).toBe("Losfahren");
    expect(route.legs.reduce((s, l) => s + l.distance, 0)).toBeCloseTo(route.distance);
    expect(
      route.legs.flatMap((l) => l.geometry.slice(0, -1)).concat([nth(route.geometry, -1)]),
    ).toEqual(route.geometry);
    expect(route.steps.reduce((s, x) => s + x.duration, 0)).toBeCloseTo(route.duration);
    expect(route.elevation?.length).toBeGreaterThan(2);
    expect(route.elevationInterval).toBeGreaterThan(0);
  });
  it("does not fabricate missing elevations", () => {
    const f = copy();
    nth(f.features, 0).geometry.coordinates[3] = [6.08, 50.775];
    expect(mapBrouterRoute(f, points).elevation).toBeUndefined();
  });
  it.each(["times", "index", "geometry"])("rejects malformed %s", (kind) => {
    const f = copy();
    const line = nth(f.features, 0);
    const [firstHint] = line.properties.voicehints ?? [];
    const [firstCoordinate] = line.geometry.coordinates;
    if (kind === "times" && line.properties.times) line.properties.times[3] = -1;
    else if (kind === "index" && Array.isArray(firstHint)) firstHint[0] = 999999;
    else if (kind === "geometry" && Array.isArray(firstCoordinate)) firstCoordinate[0] = 999;
    expect(() => mapBrouterRoute(f, points)).toThrow();
  });
  it("retains roundabout exits and u-turn direction", () => {
    const f = copy();
    nth(f.features, 0).properties.voicehints = [
      [2, 13, 3, 1, 0],
      [5, 10, 0, 1, 0],
      [7, 11, 0, 1, 0],
    ];
    const r = mapBrouterRoute(f, [nth(points, 0), nth(points, 2)]);
    expect(r.steps[1]).toMatchObject({ maneuver: { type: "roundabout" }, roundaboutExitCount: 3 });
    expect(nth(r.steps, 2).maneuver).toEqual({ type: "turn", modifier: "uturn" });
    expect(nth(r.steps, 3).maneuver).toEqual({ type: "turn", modifier: "uturn" });
  });
  it("matches repeated waypoints in travel order", () => {
    const raw = {
      features: [
        {
          geometry: {
            type: "LineString",
            coordinates: [
              [6, 50, 1],
              [6.01, 50, 2],
              [6, 50, 1],
              [6.02, 50, 2],
            ],
          },
          properties: {
            "track-length": "3000",
            "total-time": "600",
            times: [0, 200, 400, 600],
            voicehints: [],
          },
        },
      ],
    };
    const r = mapBrouterRoute(raw, [
      [6, 50],
      [6.01, 50],
      [6, 50],
      [6.02, 50],
    ]);
    expect(r.legs).toHaveLength(3);
    expect(nth(r.legs, 1).geometry).toEqual([
      [6.01, 50],
      [6, 50],
    ]);
  });
});

it("accepts a real short route with no voicehints and still provides departure/arrival", async () => {
  const { default: raw } = await import("./__fixtures__/no-turn.json");
  const r = mapBrouterRoute(raw, [
    [6.079894, 50.77494],
    [6.080191, 50.774728],
  ]);
  expect(r.distance).toBe(32);
  expect(r.steps.map((s) => s.maneuver?.type)).toEqual(["depart", "arrive"]);
});
it("normalizes signed left-driving roundabout exits", () => {
  const f = copy();
  nth(f.features, 0).properties.voicehints = [[2, 14, -3, 1, 0]];
  const r = mapBrouterRoute(f, [nth(points, 0), nth(points, 2)]);
  expect(r.steps[1]).toMatchObject({
    roundaboutExitCount: 3,
    drivingSide: "left",
    instruction: "At the roundabout, take exit 3",
  });
});
it("rejects explicitly malformed voicehints", () => {
  const f = copy();
  Object.assign(nth(f.features, 0).properties, { voicehints: null });
  expect(() => mapBrouterRoute(f, points)).toThrow(/maneuver/);
});

/** Unmodified origin/main DP waypoint matcher used for differential parity tests. */
function referenceWaypointIndices(geometry: LngLat[], waypoints: LngLat[]): number[] {
  if (waypoints.length < 2 || geometry.length < waypoints.length)
    throw new Error("Invalid BRouter waypoints");
  const n = geometry.length;
  let costs = new Float64Array(n).fill(Infinity);
  costs[0] = 0;
  const predecessors: Int32Array[] = [];
  for (let w = 1; w < waypoints.length - 1; w++) {
    const next = new Float64Array(n).fill(Infinity),
      prev = new Int32Array(n).fill(-1);
    let best = Infinity,
      bestIndex = -1;
    for (let i = 1; i < n - 1; i++) {
      const cost = numberAt(costs, i - 1);
      if (cost < best) {
        best = cost;
        bestIndex = i - 1;
      }
      const distance = haversineDistance(
        itemAt(geometry, i, "route point"),
        itemAt(waypoints, w, "waypoint"),
      );
      if (distance <= 1000 && Number.isFinite(best)) {
        next[i] = best + distance;
        prev[i] = bestIndex;
      }
    }
    costs = next;
    predecessors.push(prev);
  }
  let last = 0;
  if (predecessors.length) {
    let best = Infinity;
    for (let i = 1; i < n - 1; i++) {
      const cost = numberAt(costs, i);
      if (cost < best) {
        best = cost;
        last = i;
      }
    }
    if (!Number.isFinite(best)) throw new Error("BRouter waypoint is not on the route");
  }
  const indices = [n - 1];
  for (const prev of [...predecessors].reverse()) {
    indices.unshift(last);
    last = indexAt(prev, last);
  }
  indices.unshift(0);
  return indices;
}

function makeSeededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function rawRouteFromCoords(coords: [number, number, number][], voicehints: number[][]) {
  const times = coords.map((_, i) => i * 5);
  return {
    features: [
      {
        geometry: { type: "LineString", coordinates: coords },
        properties: {
          "track-length": String(coords.length * 25),
          "total-time": String((coords.length - 1) * 5),
          times,
          voicehints,
        },
      },
    ],
  };
}

describe("BRouter mapper differential parity", () => {
  it("matches reference waypoint assignment and leg partitioning across randomized multi-waypoint routes", () => {
    const rand = makeSeededRandom(42_046);
    let mismatches = 0;
    for (let trial = 0; trial < 25; trial++) {
      const n = 80 + Math.floor(rand() * 120);
      const startLng = -170 + rand() * 340;
      const startLat = -70 + rand() * 140;
      const coords: [number, number, number][] = [];
      let lng = startLng;
      let lat = startLat;
      for (let i = 0; i < n; i++) {
        // Occasionally retrace earlier vertices to exercise loop DP tie-breaking.
        if (i > 15 && i % 25 === 0) {
          const back = coords[i - 10] ?? [lng, lat, 100];
          lng = back[0];
          lat = back[1];
        } else {
          lng = Math.max(-179.9, Math.min(179.9, lng + (rand() - 0.35) * 0.008));
          lat = Math.max(-84, Math.min(84, lat + (rand() - 0.5) * 0.008));
        }
        coords.push([lng, lat, 50 + i * 0.5]);
      }
      const wpCount = 3 + Math.floor(rand() * 5);
      const picked = new Set<number>([0, n - 1]);
      while (picked.size < wpCount) {
        picked.add(1 + Math.floor(rand() * (n - 2)));
      }
      const sortedPicked = [...picked].sort((a, b) => a - b);
      const waypoints: LngLat[] = sortedPicked.map((idx, pos) => {
        const pt = nth(coords, idx);
        if (pos === 0 || pos === sortedPicked.length - 1) return [pt[0], pt[1]];
        return [pt[0] + (rand() - 0.5) * 0.003, pt[1] + (rand() - 0.5) * 0.003];
      });
      const voicehints: number[][] = [];
      // Place hints at index 0, intermediate waypoints, inside legs, and at n - 1.
      const hintIndices = new Set<number>([0, n - 1]);
      for (const idx of sortedPicked) hintIndices.add(idx);
      for (let i = 2; i < n - 2; i += 7) hintIndices.add(i);
      for (const idx of [...hintIndices].sort((a, b) => a - b)) {
        voicehints.push([idx, (idx % 9) + 1, 0, 1, 0]);
      }

      const geometry: LngLat[] = coords.map((c) => [c[0], c[1]]);
      const expectedIndices = referenceWaypointIndices(geometry, waypoints);
      const route = mapBrouterRoute(rawRouteFromCoords(coords, voicehints), waypoints);

      // Reconstruct assigned leg boundaries from route.legs geometries.
      const actualIndices = [0];
      let cursor = 0;
      for (const leg of route.legs) {
        cursor += leg.geometry.length - 1;
        actualIndices.push(cursor);
      }
      if (JSON.stringify(actualIndices) !== JSON.stringify(expectedIndices)) {
        mismatches++;
      }
      // Verify step partitioning matches reference filter on every leg.
      const allHintIdx = voicehints.map((h) => h[0] as number);
      for (let legIdx = 0; legIdx < route.legs.length; legIdx++) {
        const start = nth(expectedIndices, legIdx);
        const end = nth(expectedIndices, legIdx + 1);
        const expectedStarts = [start, ...allHintIdx.filter((i) => i > start && i < end)];
        const leg = nth(route.legs, legIdx);
        const expectedStepCount =
          expectedStarts.length + (legIdx === route.legs.length - 1 ? 1 : 0);
        if (leg.steps.length !== expectedStepCount) {
          mismatches++;
        }
      }
    }
    expect(mismatches).toBe(0);
  });

  it("matches reference across polar latitudes (|lat| > 85) and antimeridian wrap (+/-179.99)", () => {
    // Polar route near 88N where longitude degrees shrink sharply.
    const polarCoords: [number, number, number][] = [];
    for (let i = 0; i < 40; i++) {
      polarCoords.push([-10 + i * 0.5, 88.2 + (i % 3) * 0.001, 10]);
    }
    const polarWps: LngLat[] = [
      [-10, 88.2],
      [0.2, 88.201],
      [9.5, 88.2],
    ];
    const polarGeom: LngLat[] = polarCoords.map((c) => [c[0], c[1]]);
    const expectedPolar = referenceWaypointIndices(polarGeom, polarWps);
    const polarRoute = mapBrouterRoute(
      rawRouteFromCoords(polarCoords, [[5, 2, 0, 1, 0]]),
      polarWps,
    );
    const actualPolar = [0];
    let pCursor = 0;
    for (const leg of polarRoute.legs) {
      pCursor += leg.geometry.length - 1;
      actualPolar.push(pCursor);
    }
    expect(actualPolar).toEqual(expectedPolar);

    // Antimeridian route crossing from +179.995 to -179.995.
    const antiCoords: [number, number, number][] = [
      [179.98, 10, 5],
      [179.99, 10, 5],
      [179.998, 10, 5],
      [-179.998, 10, 5],
      [-179.99, 10, 5],
      [-179.98, 10, 5],
    ];
    // Waypoint on the negative side matching a point on the positive side within 1000 m.
    const antiWps: LngLat[] = [
      [179.98, 10],
      [-179.999, 10],
      [-179.98, 10],
    ];
    const antiGeom: LngLat[] = antiCoords.map((c) => [c[0], c[1]]);
    const expectedAnti = referenceWaypointIndices(antiGeom, antiWps);
    const antiRoute = mapBrouterRoute(rawRouteFromCoords(antiCoords, []), antiWps);
    const actualAnti = [0];
    let aCursor = 0;
    for (const leg of antiRoute.legs) {
      aCursor += leg.geometry.length - 1;
      actualAnti.push(aCursor);
    }
    expect(actualAnti).toEqual(expectedAnti);
  });

  it("enforces the exact 1,000 m boundary and strict less-than tie-breaking", () => {
    // 1000 m along the equator is 1000 / 6_371_000 * (180 / Math.PI) ~= 0.008993216059187306 deg.
    const exactDeg = (1000 / 6_371_000) * (180 / Math.PI);
    const insideDeg = exactDeg - 1e-6;
    const outsideDeg = exactDeg + 1e-6;
    expect(haversineDistance([0, 0], [insideDeg, 0])).toBeLessThanOrEqual(1000);
    expect(haversineDistance([0, 0], [outsideDeg, 0])).toBeGreaterThan(1000);

    const coordsInside: [number, number, number][] = [
      [-0.05, 0, 0],
      [insideDeg, 0, 0],
      [0.05, 0, 0],
    ];
    const insideRoute = mapBrouterRoute(rawRouteFromCoords(coordsInside, []), [
      [-0.05, 0],
      [0, 0],
      [0.05, 0],
    ]);
    expect(insideRoute.legs).toHaveLength(2);
    expect(nth(insideRoute.legs, 0).geometry).toHaveLength(2);

    const coordsOutside: [number, number, number][] = [
      [-0.05, 0, 0],
      [outsideDeg, 0, 0],
      [0.05, 0, 0],
    ];
    expect(() =>
      mapBrouterRoute(rawRouteFromCoords(coordsOutside, []), [
        [-0.05, 0],
        [0, 0],
        [0.05, 0],
      ]),
    ).toThrow(/not on the route/);

    // Tie-breaking: two vertices at exact equal distance from waypoint -> earlier index wins.
    const tieCoords: [number, number, number][] = [
      [-0.02, 0, 0],
      [-0.001, 0, 0],
      [0.001, 0, 0],
      [0.02, 0, 0],
    ];
    const tieWps: LngLat[] = [
      [-0.02, 0],
      [0, 0],
      [0.02, 0],
    ];
    const expectedTie = referenceWaypointIndices(
      tieCoords.map((c) => [c[0], c[1]]),
      tieWps,
    );
    const tieRoute = mapBrouterRoute(rawRouteFromCoords(tieCoords, []), tieWps);
    expect(nth(tieRoute.legs, 0).geometry.length - 1).toBe(expectedTie[1]);
    expect(expectedTie[1]).toBe(1);
  });
});
