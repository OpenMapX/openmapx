import { describe, expect, it } from "vitest";
import { DEDUP_THRESHOLD_DEG, deduplicateStations } from "../index";

interface PointStation {
  id: string;
  lat: number;
  lng: number;
}

function naiveDeduplicateStations<T extends { lat: number; lng: number }>(
  osmStations: readonly T[],
  scStations: readonly T[],
): T[] {
  const merged = [...osmStations];
  for (const sc of scStations) {
    const isDuplicate = osmStations.some(
      (osm) =>
        Math.abs(osm.lat - sc.lat) < DEDUP_THRESHOLD_DEG &&
        Math.abs(osm.lng - sc.lng) < DEDUP_THRESHOLD_DEG,
    );
    if (!isDuplicate) {
      merged.push(sc);
    }
  }
  return merged;
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("deduplicateStations", () => {
  it("matches naive O(N*M) oracle at exact threshold and grid-cell boundaries", () => {
    const eps = 1e-12;
    const osm: PointStation[] = [
      { id: "osm-origin", lat: 0, lng: 0 },
      { id: "osm-cell-edge-pos", lat: 0.00049, lng: 0.00049 },
      { id: "osm-cell-edge-neg", lat: -0.00049, lng: -0.00049 },
      { id: "osm-berlin", lat: 52.52, lng: 13.405 },
      { id: "osm-antimeridian-e", lat: -17.75, lng: 179.9998 },
      { id: "osm-antimeridian-w", lat: -17.75, lng: -179.9998 },
      { id: "osm-polar", lat: 89.9997, lng: -45.0 },
    ];

    const sc: PointStation[] = [
      // Exact threshold on lat/lng (must NOT be deduplicated because comparison is strict `<`)
      { id: "sc-exact-lat", lat: DEDUP_THRESHOLD_DEG, lng: 0 },
      { id: "sc-exact-lng", lat: 0, lng: DEDUP_THRESHOLD_DEG },
      { id: "sc-exact-neg-lat", lat: -DEDUP_THRESHOLD_DEG, lng: 0 },
      // Just inside threshold (must be deduplicated)
      { id: "sc-inside-lat", lat: DEDUP_THRESHOLD_DEG - eps, lng: 0 },
      { id: "sc-inside-diag", lat: DEDUP_THRESHOLD_DEG - eps, lng: -(DEDUP_THRESHOLD_DEG - eps) },
      // Just outside threshold (must be kept)
      { id: "sc-outside-lat", lat: DEDUP_THRESHOLD_DEG + eps, lng: 0 },
      // Straddling the 0.0005° grid cell boundary (0.00049 vs 0.00051 => diff 0.00002 < 0.00045)
      { id: "sc-straddle-pos", lat: 0.00051, lng: 0.00051 },
      { id: "sc-straddle-neg", lat: -0.00051, lng: -0.00051 },
      // Straddling far corner across adjacent cell
      {
        id: "sc-straddle-edge-in",
        lat: 0.00049 + DEDUP_THRESHOLD_DEG - 1e-9,
        lng: 0.00049 + DEDUP_THRESHOLD_DEG - 1e-9,
      },
      {
        id: "sc-straddle-edge-out",
        lat: 0.00049 + DEDUP_THRESHOLD_DEG + 1e-9,
        lng: 0.00049 + DEDUP_THRESHOLD_DEG - 1e-9,
      },
      // Antimeridian-adjacent (non-wrapping Euclidean degree check matches naive)
      { id: "sc-anti-near-e", lat: -17.75, lng: 179.9999 },
      { id: "sc-anti-near-w", lat: -17.75, lng: -179.9999 },
      // Polar near +90
      { id: "sc-polar-dup", lat: 89.9999, lng: -45.0001 },
      // Distinct station in Berlin
      { id: "sc-berlin-far", lat: 52.53, lng: 13.42 },
    ];

    expect(deduplicateStations(osm, sc)).toEqual(naiveDeduplicateStations(osm, sc));
  });

  it("preserves exact output order and matches naive oracle on dense and sparse random clouds", () => {
    const rand = lcg(20261227);
    const scenarios = [
      // Dense 0.01° city cluster with heavy overlap
      {
        osm: Array.from({ length: 300 }, (_, i) => ({
          id: `osm-dense-${i}`,
          lat: 52.5 + rand() * 0.01,
          lng: 13.4 + rand() * 0.01,
        })),
        sc: Array.from({ length: 400 }, (_, i) => ({
          id: `sc-dense-${i}`,
          lat: 52.5 + rand() * 0.01,
          lng: 13.4 + rand() * 0.01,
        })),
      },
      // Negative hemisphere cluster spanning 0°
      {
        osm: Array.from({ length: 200 }, (_, i) => ({
          id: `osm-zero-${i}`,
          lat: -0.02 + rand() * 0.04,
          lng: -0.02 + rand() * 0.04,
        })),
        sc: Array.from({ length: 250 }, (_, i) => ({
          id: `sc-zero-${i}`,
          lat: -0.02 + rand() * 0.04,
          lng: -0.02 + rand() * 0.04,
        })),
      },
      // Worldwide sparse distribution
      {
        osm: Array.from({ length: 200 }, (_, i) => ({
          id: `osm-world-${i}`,
          lat: -89.9 + rand() * 179.8,
          lng: -179.9 + rand() * 359.8,
        })),
        sc: Array.from({ length: 200 }, (_, i) => ({
          id: `sc-world-${i}`,
          lat: -89.9 + rand() * 179.8,
          lng: -179.9 + rand() * 359.8,
        })),
      },
    ];

    for (const { osm, sc } of scenarios) {
      const actual = deduplicateStations(osm, sc);
      const expected = naiveDeduplicateStations(osm, sc);
      expect(actual).toEqual(expected);
      expect(actual.slice(0, osm.length)).toEqual(osm);
    }
  });

  it("handles empty inputs and non-finite or out-of-range coordinates identically to naive oracle", () => {
    const sample: PointStation[] = [{ id: "a", lat: 50, lng: 8 }];
    expect(deduplicateStations([], sample)).toEqual(sample);
    expect(deduplicateStations(sample, [])).toEqual(sample);
    expect(deduplicateStations([], [])).toEqual([]);

    const edgeOsm: PointStation[] = [
      { id: "osm-nan", lat: Number.NaN, lng: 8 },
      { id: "osm-inf", lat: Number.POSITIVE_INFINITY, lng: 8 },
      { id: "osm-huge", lat: 500, lng: 500 },
      { id: "osm-edge-360", lat: 360, lng: 360 },
    ];
    const edgeSc: PointStation[] = [
      { id: "sc-nan", lat: Number.NaN, lng: 8 },
      { id: "sc-inf", lat: Number.POSITIVE_INFINITY, lng: 8 },
      { id: "sc-near-huge", lat: 500.0001, lng: 500.0001 },
      { id: "sc-far-huge", lat: 500.01, lng: 500.01 },
      { id: "sc-just-past-360", lat: 360.0001, lng: 360.0001 },
    ];

    expect(deduplicateStations(edgeOsm, edgeSc)).toEqual(naiveDeduplicateStations(edgeOsm, edgeSc));
  });
});
