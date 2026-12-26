import { describe, expect, it } from "vitest";
import { dedupStations } from "../src/dedup.js";
import { diceSimilarity, haversineMeters } from "../src/geo.js";
import { STATION_DEDUP } from "../src/policy.js";
import type { SharedMobilityStation } from "../src/types/shared-mobility.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeStation(
  overrides: Partial<SharedMobilityStation> &
    Pick<SharedMobilityStation, "id" | "name" | "coordinates">,
): SharedMobilityStation {
  return {
    availableVehicles: 3,
    vehicleTypes: ["bicycle"],
    isActive: true,
    systemId: "shared-test-system",
    sources: ["citybikes/test"],
    ...overrides,
  };
}

/** Naive O(N²) reference matching the original linear-scan dedup semantics. */
function naiveDedupIds(stations: readonly SharedMobilityStation[]): string[] {
  const byScope = new Map<string, SharedMobilityStation[]>();
  const byCoordKey = new Map<string, SharedMobilityStation>();
  const byIdentity = new Map<string, SharedMobilityStation>();
  const result: SharedMobilityStation[] = [];
  const copies = stations.map((s) => ({ ...s, sources: [...s.sources] }));

  for (const station of copies) {
    const rawScope = station.systemId || station.providerId;
    const scopeStr = typeof rawScope === "string" && rawScope.trim() ? rawScope : undefined;
    const identity =
      scopeStr && typeof station.nativeId === "string" && station.nativeId.trim()
        ? JSON.stringify([scopeStr, station.nativeId])
        : undefined;
    const scope = scopeStr
      ? `system:${scopeStr}`
      : `sources:${JSON.stringify([...station.sources].sort())}`;
    const candidates = byScope.get(scope) ?? [];
    const [lng, lat] = station.coordinates;
    const key = JSON.stringify([
      scope,
      lng.toFixed(STATION_DEDUP.GRID_DECIMALS),
      lat.toFixed(STATION_DEDUP.GRID_DECIMALS),
    ]);
    const hasOtherId = (existing: SharedMobilityStation) => Boolean(identity && existing.nativeId);
    const inCell = byCoordKey.get(key);
    const match =
      (identity ? byIdentity.get(identity) : undefined) ??
      (inCell && !hasOtherId(inCell) ? inCell : undefined) ??
      candidates.find((existing) => {
        if (hasOtherId(existing)) return false;
        const dist = haversineMeters(lat, lng, existing.coordinates[1], existing.coordinates[0]);
        if (dist > STATION_DEDUP.FUZZY_RADIUS_M) return false;
        return (
          diceSimilarity(station.name.toLowerCase().trim(), existing.name.toLowerCase().trim()) >
          STATION_DEDUP.NAME_SIMILARITY_MIN
        );
      });
    if (match) {
      if (!match.nativeId && station.nativeId) match.nativeId = station.nativeId;
    } else {
      candidates.push(station);
      byScope.set(scope, candidates);
      byCoordKey.set(key, station);
      result.push(station);
    }
    if (identity) byIdentity.set(identity, match ?? station);
  }
  return result.map((s) => s.id);
}

describe("dedupStations spatial index equivalence and edge cases", () => {
  it("preserves exact insertion-order tie-breaking across adjacent grid cells", () => {
    // Seed >16 unrelated stations so the scope promotes to the spatial grid.
    const filler = Array.from({ length: 24 }, (_, i) =>
      makeStation({
        id: `filler-${i}`,
        name: `Unrelated ${i}`,
        coordinates: [13.1 + i * 0.01, 52.1],
      }),
    );

    // Place `first` in the +x cell and `second` in the -x cell relative to `incoming`,
    // both within 50 m and both matching `incoming`'s name. A cell-order scan visits
    // -x before +x, so only insertion-order tie-breaking picks `first`.
    const first = makeStation({
      id: "first-accepted",
      name: "Central Bikes",
      coordinates: [13.40105, 52.52002],
      sources: ["src-a"],
    });
    const second = makeStation({
      id: "second-accepted",
      name: "Central Bikes",
      coordinates: [13.40085, 52.52002],
      sources: ["src-b"],
    });
    const incoming = makeStation({
      id: "incoming",
      name: "Central Bikes",
      coordinates: [13.40095, 52.5202],
      sources: ["src-incoming"],
      capacity: 19,
    });

    // Ensure `first` and `second` stay separate first (use distinct names then test via overlap)
    first.name = "Central Bikes East";
    second.name = "Central Bikes West";
    incoming.name = "Central Bikes";

    const actual = dedupStations([...filler, first, second, incoming]);
    const keptFirst = actual.find((s) => s.id === "first-accepted");
    const keptSecond = actual.find((s) => s.id === "second-accepted");
    expect(actual.find((s) => s.id === "incoming")).toBeUndefined();
    expect(keptFirst?.capacity).toBe(19);
    expect(keptSecond?.capacity).toBeUndefined();
  });

  it("does not fuzzy-match a second nativeId into a station that gained a nativeId during merge", () => {
    const filler = Array.from({ length: 24 }, (_, i) =>
      makeStation({
        id: `filler-${i}`,
        name: `Filler ${i}`,
        coordinates: [13.1 + i * 0.01, 52.1],
      }),
    );
    const unnumbered = makeStation({
      id: "s1",
      name: "Market Square",
      coordinates: [13.4, 52.52],
      nativeId: undefined,
    });
    const numberedA = makeStation({
      id: "s2",
      name: "Market Square",
      coordinates: [13.40015, 52.52005],
      nativeId: "native-A",
    });
    const numberedB = makeStation({
      id: "s3",
      name: "Market Square",
      coordinates: [13.40012, 52.52008],
      nativeId: "native-B",
    });

    const input = [...filler, unnumbered, numberedA, numberedB];
    const actualIds = dedupStations(input.map((s) => ({ ...s, sources: [...s.sources] }))).map(
      (s) => s.id,
    );
    expect(actualIds).toEqual(naiveDedupIds(input));
    expect(actualIds).toContain("s1");
    expect(actualIds).not.toContain("s2");
    expect(actualIds).toContain("s3");
  });

  it("deduplicates across the antimeridian (±180°) and at high/polar latitudes (70° and 89.5°)", () => {
    const filler = Array.from({ length: 24 }, (_, i) =>
      makeStation({
        id: `filler-${i}`,
        name: `Other ${i}`,
        coordinates: [10 + i * 0.02, 50],
      }),
    );

    const antimeridian = [
      ...filler,
      makeStation({ id: "anti-e", name: "Dateline Dock", coordinates: [179.9999, 0] }),
      makeStation({ id: "anti-w", name: "Dateline Dock", coordinates: [-179.9999, 0] }),
    ];
    expect(
      dedupStations(antimeridian.map((s) => ({ ...s, sources: [...s.sources] }))).map((s) => s.id),
    ).toEqual(naiveDedupIds(antimeridian));

    // At 70°N, 0.0011° longitude is ~41.8 m (< 50 m fuzzy radius)
    const highLat = [
      ...filler,
      makeStation({ id: "tromso-1", name: "Storgata Bikes", coordinates: [18.95, 70.0] }),
      makeStation({ id: "tromso-2", name: "Storgata Bikes", coordinates: [18.9511, 70.0] }),
    ];
    const highLatIds = dedupStations(highLat.map((s) => ({ ...s, sources: [...s.sources] }))).map(
      (s) => s.id,
    );
    expect(highLatIds).toEqual(naiveDedupIds(highLat));
    expect(highLatIds).not.toContain("tromso-2");

    // Near pole (89.5°N) exercises polar fallback
    const polar = [
      ...filler,
      makeStation({ id: "pole-1", name: "Arctic Base", coordinates: [0, 89.5] }),
      makeStation({ id: "pole-2", name: "Arctic Base", coordinates: [0.04, 89.5] }),
    ];
    expect(
      dedupStations(polar.map((s) => ({ ...s, sources: [...s.sources] }))).map((s) => s.id),
    ).toEqual(naiveDedupIds(polar));
  });

  it("matches the naive O(N²) reference identically across randomized dense clusters and mixed nativeIds", () => {
    for (const [seed, baseLat, baseLng] of [
      [1, 52.5, 13.4],
      [2, 70.0, 18.95],
      [3, -33.86, 151.2],
      [4, 0.0, 179.999],
    ] as const) {
      const rand = mulberry32(seed * 997);
      const stations: SharedMobilityStation[] = [];
      for (let i = 0; i < 160; i++) {
        let lat: number;
        let lng: number;
        let name: string;
        if (i > 0 && rand() < 0.45) {
          const anchor = stations[Math.floor(rand() * stations.length)];
          if (!anchor) throw new Error("expected anchor station");
          const cosLat = Math.max(Math.cos((anchor.coordinates[1] * Math.PI) / 180), 0.1);
          lat = anchor.coordinates[1] + ((rand() - 0.5) * 65) / 111_195;
          let rawLng = anchor.coordinates[0] + ((rand() - 0.5) * 65) / (111_195 * cosLat);
          if (rawLng > 180) rawLng -= 360;
          if (rawLng < -180) rawLng += 360;
          lng = rawLng;
          name = rand() < 0.7 ? `${anchor.name} ${rand() < 0.5 ? "A" : ""}`.trim() : `Other ${i}`;
        } else {
          lat = baseLat + (rand() - 0.5) * 0.01;
          let rawLng = baseLng + (rand() - 0.5) * 0.01;
          if (rawLng > 180) rawLng -= 360;
          if (rawLng < -180) rawLng += 360;
          lng = rawLng;
          name = `Hub Station ${i}`;
        }
        const nativeId = rand() < 0.4 ? `nid-${Math.floor(rand() * 120)}` : undefined;
        stations.push(
          makeStation({
            id: `st-${seed}-${i}`,
            name,
            coordinates: [lng, lat],
            nativeId,
            systemId: rand() < 0.85 ? "sys-1" : "sys-2",
            sources: [`src-${i % 3}`],
          }),
        );
      }

      const actualIds = dedupStations(stations.map((s) => ({ ...s, sources: [...s.sources] }))).map(
        (s) => s.id,
      );
      const expectedIds = naiveDedupIds(stations);
      expect(actualIds).toEqual(expectedIds);
    }
  });
});
