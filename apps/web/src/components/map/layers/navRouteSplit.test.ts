import { type LngLat, numberAt } from "@openmapx/core";
import along from "@turf/along";
import { lineString } from "@turf/helpers";
import length from "@turf/length";
import { assert, describe, expect, it } from "vitest";
import { nth } from "@/test";

import {
  buildNavRouteLine,
  type NavRouteLine,
  navRouteProgressFraction,
  splitNavRoute,
} from "./navRouteSplit";

const ROUTE: LngLat[] = [
  [6.95, 50.94],
  [6.96, 50.95],
  [6.97, 50.95],
];

const lengthKm = length(lineString(ROUTE), { units: "kilometers" });

// Inverse of the `projectX`/`projectY` Web-Mercator formulas navRouteSplit.ts
// duplicates from `@maplibre/geojson-vt`'s `convert.ts`. Kept independent of
// that module (not imported) so the equivalence test below actually checks
// something, rather than trivially agreeing with itself.
function unprojectX(x: number): number {
  return (x - 0.5) * 360;
}
function unprojectY(y: number): number {
  const s = Math.tanh(Math.PI * (1 - 2 * y));
  return (Math.asin(s) * 180) / Math.PI;
}
function projectX(lng: number): number {
  return lng / 360 + 0.5;
}
function projectY(lat: number): number {
  const sin = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
  return y < 0 ? 0 : y > 1 ? 1 : y;
}

/**
 * Pre-optimization reference: walk the full route and let Turf find the cut
 * point. Independent of the binary lookup and segment-only interpolation.
 */
function fullRouteProgressFraction(prepared: NavRouteLine, alongMeters: number): number {
  const { line, lengthKm, cumulativeKm, mercatorCumulative, mercatorTotal } = prepared;
  if (
    !Number.isFinite(lengthKm) ||
    lengthKm <= 0 ||
    !Number.isFinite(mercatorTotal) ||
    mercatorTotal <= 0
  )
    return 0;
  const alongKm = Math.min(
    Math.max((Number.isNaN(alongMeters) ? 0 : alongMeters) / 1000, 0),
    lengthKm,
  );
  if (alongKm <= 0) return 0;
  if (alongKm >= lengthKm) return 1;

  let segment = 0;
  while (nth(cumulativeKm, segment + 1) < alongKm) segment++;
  const cut = along(line, alongKm, { units: "kilometers" }).geometry.coordinates;
  const start = nth(line.geometry.coordinates, segment);
  const fraction =
    (nth(mercatorCumulative, segment) +
      Math.hypot(
        projectX(numberAt(cut, 0)) - projectX(numberAt(start, 0)),
        projectY(numberAt(cut, 1)) - projectY(numberAt(start, 1)),
      )) /
    mercatorTotal;
  return Number.isFinite(fraction) ? Math.min(Math.max(fraction, 0), 1) : 0;
}

/**
 * Reconstruct the geographic point a `line-progress` fraction refers to,
 * using only the prepared route's cumulative Mercator table: the same table
 * `navRouteProgressFraction` produces from, walked in reverse. This is how a
 * `line-gradient` color stop at that fraction would map back to a location on
 * the map, so it is the right independent check for "does the fraction mean
 * what we think it means".
 */
function reconstructPositionFromFraction(
  prepared: NavRouteLine,
  fraction: number,
): [number, number] {
  const target = fraction * prepared.mercatorTotal;
  const coords = prepared.line.geometry.coordinates;
  const { mercatorCumulative } = prepared;
  let segIdx = mercatorCumulative.length - 2;
  for (let i = 0; i < mercatorCumulative.length - 1; i++) {
    if (target <= nth(mercatorCumulative, i + 1)) {
      segIdx = i;
      break;
    }
  }
  const segStart = nth(coords, segIdx);
  const segEnd = nth(coords, segIdx + 1);
  const startX = projectX(numberAt(segStart, 0));
  const startY = projectY(numberAt(segStart, 1));
  const segMercLen = nth(mercatorCumulative, segIdx + 1) - nth(mercatorCumulative, segIdx);
  const ratio = segMercLen > 1e-12 ? (target - nth(mercatorCumulative, segIdx)) / segMercLen : 0;
  const mx = startX + ratio * (projectX(numberAt(segEnd, 0)) - startX);
  const my = startY + ratio * (projectY(numberAt(segEnd, 1)) - startY);
  return [unprojectX(mx), unprojectY(my)];
}

function metersBetween(a: [number, number], b: [number, number]): number {
  return length(lineString([a, b]), { units: "kilometers" }) * 1000;
}

// Denser than ROUTE so segment lengths stay short (sub-km), which is what
// keeps the geodesic-vs-Mercator interpolation error below the sub-metre
// tolerance the equivalence test asserts on.
const DENSE_ROUTE: LngLat[] = [
  [6.9, 50.9],
  [6.92, 50.91],
  [6.95, 50.94],
  [6.96, 50.95],
  [6.97, 50.95],
  [6.99, 50.97],
];

describe("splitNavRoute", () => {
  it("returns only the remaining segment when no distance has been traveled", () => {
    const features = splitNavRoute(ROUTE, 0);
    expect(features.length).toBe(1);
    expect(nth(features, 0).properties).toEqual({ kind: "remaining" });
  });

  it("splits into traveled + remaining mid-route", () => {
    const features = splitNavRoute(ROUTE, (lengthKm / 2) * 1000);
    expect(features.map((f) => f.properties?.kind)).toEqual(["traveled", "remaining"]);
  });

  it.each([lengthKm * 1000, 9_000_000])(
    "clamps exact-end and stale reroute progress to the geometry endpoint: %s",
    (distance) => {
      const features = splitNavRoute(ROUTE, distance);
      expect(features.map((feature) => feature.properties?.kind)).toEqual([
        "traveled",
        "remaining",
      ]);
      const traveled = nth(features, 0).geometry as GeoJSON.LineString;
      const remaining = nth(features, 1).geometry as GeoJSON.LineString;
      expect(traveled.coordinates).toEqual(ROUTE);
      expect(remaining.coordinates.length).toBeGreaterThanOrEqual(2);
      for (const coordinate of remaining.coordinates) expect(coordinate).toEqual(ROUTE.at(-1));
    },
  );

  it("returns nothing for a degenerate geometry", () => {
    expect(splitNavRoute([[0, 0]], 0)).toEqual([]);
  });
});

describe("navRouteProgressFraction", () => {
  it("matches splitNavRoute's traveled/remaining cut point (sub-metre) across progress values", () => {
    const prepared = buildNavRouteLine(DENSE_ROUTE);
    if (!prepared) throw new Error("expected a prepared line");
    const totalMeters = prepared.lengthKm * 1000;

    for (const ratio of [0.05, 0.25, 0.5, 0.75, 0.95]) {
      const alongMeters = totalMeters * ratio;
      const features = splitNavRoute(DENSE_ROUTE, alongMeters, prepared);
      const traveled = features.find((f) => f.properties?.kind === "traveled") as
        | GeoJSON.Feature<GeoJSON.LineString>
        | undefined;
      assert.isDefined(traveled, "the split has no traveled part");
      const last = nth(traveled.geometry.coordinates, -1);
      const cutPoint: [number, number] = [nth(last, 0), nth(last, 1)];

      const fraction = navRouteProgressFraction(prepared, alongMeters);
      const reconstructed = reconstructPositionFromFraction(prepared, fraction);

      expect(metersBetween(cutPoint, reconstructed)).toBeLessThan(1);
    }
  });

  it("diverges from the naive geodesic fraction on a route spanning latitude", () => {
    // This is the guard against a future "simplification" back to
    // `alongMeters / totalMeters`: the Mercator scale factor is
    // `1 / cos(latitude)`, so the same geodesic distance covers less
    // Mercator-planar distance near latitude 60 than near latitude 40. The
    // true `line-progress` midpoint is therefore measurably off the geodesic
    // midpoint on a route spanning that range.
    const route: LngLat[] = [
      [0, 40],
      [0, 60],
    ];
    const prepared = buildNavRouteLine(route);
    if (!prepared) throw new Error("expected a prepared line");
    const totalMeters = prepared.lengthKm * 1000;

    const fraction = navRouteProgressFraction(prepared, totalMeters / 2);

    expect(Math.abs(fraction - 0.5)).toBeGreaterThan(0.01);
  });

  it("handles a route crossing the equator without throwing", () => {
    const route: LngLat[] = [
      [5, -10],
      [5, 0],
      [5, 10],
    ];
    const prepared = buildNavRouteLine(route);
    if (!prepared) throw new Error("expected a prepared line");
    const totalMeters = prepared.lengthKm * 1000;

    const fraction = navRouteProgressFraction(prepared, totalMeters / 2);
    expect(Number.isFinite(fraction)).toBe(true);
    expect(fraction).toBeGreaterThan(0);
    expect(fraction).toBeLessThan(1);
  });

  it("is monotonically non-decreasing as alongMeters increases", () => {
    const prepared = buildNavRouteLine(DENSE_ROUTE);
    if (!prepared) throw new Error("expected a prepared line");
    const totalMeters = prepared.lengthKm * 1000;

    let previous = -1;
    for (let i = 0; i <= 50; i++) {
      const fraction = navRouteProgressFraction(prepared, (totalMeters * i) / 50);
      expect(fraction).toBeGreaterThanOrEqual(previous);
      previous = fraction;
    }
  });

  it("returns exact boundaries, clamps out-of-range input, and never returns NaN", () => {
    const prepared = buildNavRouteLine(DENSE_ROUTE);
    if (!prepared) throw new Error("expected a prepared line");
    const totalMeters = prepared.lengthKm * 1000;

    expect(navRouteProgressFraction(prepared, 0)).toBe(0);
    expect(navRouteProgressFraction(prepared, totalMeters)).toBe(1);
    expect(navRouteProgressFraction(prepared, totalMeters * 10)).toBe(1);
    expect(navRouteProgressFraction(prepared, -100)).toBe(0);
    expect(navRouteProgressFraction(prepared, Number.NaN)).toBe(0);
    expect(navRouteProgressFraction(prepared, Number.POSITIVE_INFINITY)).toBe(1);
    expect(navRouteProgressFraction(prepared, Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe("navigation progress full-route parity", () => {
  const fixtures: { name: string; geometry: LngLat[] }[] = [
    { name: "exact segment boundaries", geometry: DENSE_ROUTE },
    {
      name: "a two-point route",
      geometry: [
        [6.9, 50.9],
        [6.91, 50.91],
      ],
    },
    {
      name: "duplicate start, middle and end vertices",
      geometry: [
        [6.9, 50.9],
        [6.9, 50.9],
        [6.92, 50.91],
        [6.92, 50.91],
        [6.95, 50.94],
        [6.95, 50.94],
      ],
    },
    {
      name: "tiny segments next to ordinary segments",
      geometry: [
        [0, 0],
        [1e-15, 0],
        [1e-11, 0],
        [0.01, 0],
        [0.01 + 1e-11, 0],
        [0.02, 0.01],
      ],
    },
    {
      name: "long diagonal segments",
      geometry: [
        [-70, 35],
        [10, 62],
        [60, 78],
      ],
    },
    {
      name: "high-latitude segments",
      geometry: [
        [10, 77],
        [10.5, 78],
        [11, 78.5],
      ],
    },
    {
      name: "near-polar segments",
      geometry: [
        [0, 89.999],
        [180, 89.999],
        [179.99, 89.998],
      ],
    },
    {
      name: "a nonfinite decoded coordinate",
      geometry: [
        [6.9, 50.9],
        [Number.NaN, 50.95],
        [6.97, 50.95],
      ],
    },
  ];

  it.each(fixtures)("matches Turf's full-route walk for $name", ({ geometry }) => {
    const prepared = buildNavRouteLine(geometry);
    if (!prepared) throw new Error("expected prepared line");
    const distances = new Set([
      ...prepared.cumulativeKm
        .filter(Number.isFinite)
        .flatMap((km) => [km * 1000 - 1e-6, km * 1000, km * 1000 + 1e-6]),
      ...[0.05, 0.25, 0.5, 0.75, 0.95].map((ratio) => prepared.lengthKm * 1000 * ratio),
      -1,
      0,
      prepared.lengthKm * 1000 + 1,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.NaN,
    ]);
    for (const distance of distances) {
      expect({ distance, fraction: navRouteProgressFraction(prepared, distance) }).toEqual({
        distance,
        fraction: fullRouteProgressFraction(prepared, distance),
      });
    }
  });
});

describe("navigation progress lookup work", () => {
  it("reads logarithmic prefixes and only the located segment on a long route", () => {
    const geometry: LngLat[] = Array.from({ length: 20_001 }, (_, i) => [i / 100_000, 50]);
    const prepared = buildNavRouteLine(geometry);
    if (!prepared) throw new Error("expected prepared line");
    let prefixReads = 0;
    let coordinateReads = 0;
    const countReads = <T>(values: T[], read: () => void): T[] =>
      new Proxy(values, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) read();
          return Reflect.get(target, key, receiver);
        },
      });
    prepared.cumulativeKm = countReads(prepared.cumulativeKm, () => prefixReads++);
    prepared.line.geometry.coordinates = countReads(
      prepared.line.geometry.coordinates,
      () => coordinateReads++,
    );
    for (let i = 0; i < 20; i++) {
      const fraction = navRouteProgressFraction(prepared, prepared.lengthKm * (900 + i));
      expect(fraction).toBeGreaterThan(0);
      expect(fraction).toBeLessThan(1);
    }
    expect(prefixReads).toBeLessThan(400);
    expect(coordinateReads).toBeLessThanOrEqual(60);
  });

  it("matches @turf/length bit-for-bit across normal, antimeridian, duplicate and NaN routes", () => {
    const cases: { name: string; geometry: LngLat[] }[] = [
      { name: "dense", geometry: DENSE_ROUTE },
      {
        name: "antimeridian",
        geometry: [
          [179.95, 50],
          [-179.95, 50.01],
          [-179.9, 50.02],
        ],
      },
      {
        name: "duplicates",
        geometry: [
          [6.9, 50.9],
          [6.9, 50.9],
          [6.95, 50.94],
          [6.95, 50.94],
        ],
      },
      {
        name: "nonfinite",
        geometry: [
          [6.9, 50.9],
          [Number.NaN, 50.95],
          [6.97, 50.95],
        ],
      },
    ];
    for (const { geometry } of cases) {
      const prepared = buildNavRouteLine(geometry);
      assert.isDefined(prepared);
      if (!prepared) continue;
      const expectedTotal = length(lineString(geometry), { units: "kilometers" });
      expect(Object.is(prepared.lengthKm, expectedTotal)).toBe(true);
      let running = 0;
      expect(prepared.cumulativeKm[0]).toBe(0);
      for (let i = 1; i < geometry.length; i++) {
        running += length(lineString([nth(geometry, i - 1), nth(geometry, i)]), {
          units: "kilometers",
        });
        expect(Object.is(prepared.cumulativeKm[i], running)).toBe(true);
      }
    }
  });
});
