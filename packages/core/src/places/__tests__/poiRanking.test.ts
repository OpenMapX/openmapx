import { describe, expect, it } from "vitest";
import type { PoiSearchResult } from "../../types/category";
import type { BoundingBox } from "../../types/geometry";
import { haversineMeters, normalizeName, parsePhones, websiteDomain } from "../../utils/geo-server";
import {
  MAX_POI_SEARCH_RESULTS,
  type RankedPoiResults,
  rankAndLimitPoiResults,
  rankPoiResults,
} from "../poiRanking";

const BBOX = { south: 50.7, west: 6.0, north: 50.8, east: 6.2 };

function place(
  id: string,
  name: string,
  coordinates: [number, number],
  extra: Partial<PoiSearchResult> = {},
): PoiSearchResult {
  return { id, name, coordinates, category: "cafes", ...extra };
}

/** Reference O(N^2) oracle matching the unoptimized poiRanking semantics. */
function naiveRankPoiResults(
  results: PoiSearchResult[],
  bbox: BoundingBox,
  limit = MAX_POI_SEARCH_RESULTS,
): RankedPoiResults {
  const completeness = (result: PoiSearchResult): number =>
    [
      result.address,
      result.phone,
      result.email,
      result.website,
      result.brand?.name,
      result.openingHours,
    ].filter(Boolean).length;

  const hasSharedIdentity = (a: PoiSearchResult, b: PoiSearchResult): boolean => {
    const bPhones = parsePhones(b.phone);
    if (parsePhones(a.phone).some((phone) => bPhones.includes(phone))) return true;
    const aDomain = websiteDomain(a.website);
    const bDomain = websiteDomain(b.website);
    if (aDomain && aDomain === bDomain) return true;
    const aAddress = normalizeName(a.address ?? "");
    const bAddress = normalizeName(b.address ?? "");
    if (aAddress && aAddress === bAddress) return true;
    const aBrand = a.brand?.wikidata ?? normalizeName(a.brand?.name ?? "");
    const bBrand = b.brand?.wikidata ?? normalizeName(b.brand?.name ?? "");
    return Boolean(aBrand && aBrand === bBrand);
  };

  const isDup = (a: PoiSearchResult, b: PoiSearchResult): boolean => {
    if (a.category && b.category && a.category !== b.category) return false;
    const d = haversineMeters(
      a.coordinates[1],
      a.coordinates[0],
      b.coordinates[1],
      b.coordinates[0],
    );
    return d <= 10 || (d <= 50 && hasSharedIdentity(a, b));
  };

  const centerLat = (bbox.south + bbox.north) / 2;
  const centerLng = (bbox.west + bbox.east) / 2;
  const ranked = [...results].sort((a, b) => {
    const dA = haversineMeters(centerLat, centerLng, a.coordinates[1], a.coordinates[0]);
    const dB = haversineMeters(centerLat, centerLng, b.coordinates[1], b.coordinates[0]);
    if (dA !== dB) return dA - dB;
    const cDelta = completeness(b) - completeness(a);
    if (cDelta !== 0) return cDelta;
    return a.id.localeCompare(b.id);
  });

  const unique: PoiSearchResult[] = [];
  const byName = new Map<string, PoiSearchResult[]>();
  const byGers = new Set<string>();
  for (const candidate of ranked) {
    if (candidate.gersId && byGers.has(candidate.gersId)) continue;
    const name = normalizeName(candidate.name || (candidate.category ?? ""));
    const peers = name ? byName.get(name) : undefined;
    if (peers?.some((existing) => isDup(existing, candidate))) continue;
    unique.push(candidate);
    if (candidate.gersId) byGers.add(candidate.gersId);
    if (name) {
      if (peers) peers.push(candidate);
      else byName.set(name, [candidate]);
    }
  }

  if (unique.length <= limit) {
    return { results: unique, total: unique.length, truncated: false };
  }

  const divisions = Math.max(1, Math.ceil(Math.sqrt(limit)));
  const latSpan = bbox.north - bbox.south;
  const lonSpan = bbox.east - bbox.west;
  const cellIndex = (value: number, origin: number, span: number) => {
    if (!(span > 0)) return 0;
    const raw = Math.floor(((value - origin) / span) * divisions);
    return Math.min(divisions - 1, Math.max(0, raw));
  };
  const cells = new Map<number, PoiSearchResult[]>();
  const cellOrder: number[] = [];
  for (const result of unique) {
    const key =
      cellIndex(result.coordinates[1], bbox.south, latSpan) * divisions +
      cellIndex(result.coordinates[0], bbox.west, lonSpan);
    const bucket = cells.get(key);
    if (bucket) bucket.push(result);
    else {
      cells.set(key, [result]);
      cellOrder.push(key);
    }
  }
  const picked = new Set<PoiSearchResult>();
  for (let round = 0; picked.size < limit; round++) {
    let placedAny = false;
    for (const key of cellOrder) {
      const result = cells.get(key)?.[round];
      if (!result) continue;
      picked.add(result);
      placedAny = true;
      if (picked.size === limit) break;
    }
    if (!placedAny) break;
  }
  return {
    results: unique.filter((result) => picked.has(result)),
    total: unique.length,
    truncated: true,
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("rankAndLimitPoiResults", () => {
  it("orders nearest to the map centre with deterministic ties", () => {
    const results = rankAndLimitPoiResults(
      [
        place("far", "Far", [6.01, 50.71]),
        place("b", "B", [6.1, 50.75]),
        place("a", "A", [6.1, 50.75]),
      ],
      BBOX,
    );
    expect(results.map((result) => result.id)).toEqual(["a", "b", "far"]);
  });

  it("keeps the more complete coincident duplicate", () => {
    const sparse = place("overture:sparse", "Café Central", [6.1, 50.75]);
    const complete = place("overture:complete", "Cafe Central", [6.1, 50.75], {
      address: "Markt 1",
      website: "https://cafe.example",
    });
    const results = rankAndLimitPoiResults([sparse, complete], BBOX);
    expect(results).toEqual([complete]);
  });

  it("takes places without a name at one spot for the same only when their kind is", () => {
    const toilets = { category: "toilets" };
    const results = rankAndLimitPoiResults(
      [
        place("osm:node/1", "", [6.1, 50.75], toilets),
        place("osm:way/1", "", [6.1, 50.75], toilets),
        place("osm:node/2", "", [6.1, 50.75], { category: "drinking_water" }),
      ],
      BBOX,
    );
    expect(results.map(({ id }) => id)).toEqual(["osm:node/1", "osm:node/2"]);
  });

  it("does not collapse nearby branches without corroborating identity", () => {
    const first = place("overture:1", "Tchibo", [6.1, 50.75]);
    const second = place("overture:2", "Tchibo", [6.1003, 50.75]);
    expect(rankAndLimitPoiResults([first, second], BBOX)).toHaveLength(2);
  });

  it("deduplicates nearby records with the same website and applies the cap", () => {
    const duplicateA = place("overture:a", "Example Cafe", [6.1, 50.75], {
      website: "https://www.example.com/aachen",
    });
    const duplicateB = place("overture:b", "Example Café", [6.1002, 50.75], {
      website: "https://example.com/contact",
    });
    const filler = Array.from({ length: 60 }, (_, index) =>
      place(`overture:${index}`, `Place ${index}`, [6.1 + index / 10_000, 50.75]),
    );
    const results = rankAndLimitPoiResults([duplicateA, duplicateB, ...filler], BBOX, 50);
    expect(results).toHaveLength(50);
    expect(results.filter((result) => result.name.startsWith("Example"))).toHaveLength(1);
  });

  it("recognizes a place by any of its phone numbers", () => {
    const first = place("osm:1", "Café Central", [6.1, 50.75], { phone: "+49 241 123456" });
    const second = place("overture:1", "Café Central", [6.1002, 50.75], {
      phone: "+49 157 88948011; +49 241 123456",
    });
    expect(rankAndLimitPoiResults([first, second], BBOX)).toHaveLength(1);
  });

  it("spreads the capped selection across the bbox instead of taking the nearest cluster", () => {
    // A tight cluster at the centre, plus one outlier in each bbox corner. A
    // pure nearest-first cap would spend the whole budget on the cluster.
    const cluster = Array.from({ length: 40 }, (_, index) =>
      place(`cluster-${index}`, `Cluster ${index}`, [6.1 + index / 100_000, 50.75]),
    );
    const corners = [
      place("nw", "North West", [6.01, 50.79]),
      place("ne", "North East", [6.19, 50.79]),
      place("sw", "South West", [6.01, 50.71]),
      place("se", "South East", [6.19, 50.71]),
    ];

    const results = rankAndLimitPoiResults([...cluster, ...corners], BBOX, 10);

    expect(results).toHaveLength(10);
    for (const corner of corners) {
      expect(results.map((result) => result.id)).toContain(corner.id);
    }
  });

  it("keeps the ranked order within the spread selection", () => {
    const spread = Array.from({ length: 30 }, (_, index) =>
      place(`p-${index}`, `Place ${index}`, [6.01 + index * 0.006, 50.71 + index * 0.003]),
    );
    const uncapped = rankAndLimitPoiResults(spread, BBOX, spread.length).map((r) => r.id);
    const capped = rankAndLimitPoiResults(spread, BBOX, 8).map((r) => r.id);

    expect(capped).toHaveLength(8);
    // The spread selection decides membership only; sequence stays as ranked.
    expect(uncapped.filter((id) => capped.includes(id))).toEqual(capped);
  });
});

describe("rankPoiResults", () => {
  it("reports the pre-cap total and flags truncation", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      place(`p-${index}`, `Place ${index}`, [6.01 + index * 0.006, 50.71 + index * 0.003]),
    );
    expect(rankPoiResults(many, BBOX, 10)).toMatchObject({ total: 30, truncated: true });
  });

  it("counts distinct results, so deduplicated records do not inflate the total", () => {
    const original = place("a", "Café Central", [6.1, 50.75]);
    const duplicate = place("b", "Cafe Central", [6.1, 50.75]);
    expect(rankPoiResults([original, duplicate], BBOX, 10)).toMatchObject({
      total: 1,
      truncated: false,
    });
  });

  it("does not flag truncation when everything fits", () => {
    const few = [place("a", "A", [6.1, 50.75]), place("b", "B", [6.11, 50.76])];
    expect(rankPoiResults(few, BBOX, 10)).toMatchObject({ total: 2, truncated: false });
  });
});

describe("rankPoiResults spatial deduplication parity", () => {
  it("matches the naive O(N^2) oracle on dense unnamed clusters promoted to the spatial grid", () => {
    const rng = mulberry32(0x10_0001);
    const bbox = { south: 52.48, west: 13.35, north: 52.54, east: 13.45 };
    const pois: PoiSearchResult[] = [];

    for (let i = 0; i < 650; i++) {
      // Cluster around several hotspots so grid cells contain both coincident (<10m),
      // nearby (10-50m), and distant (>50m) unnamed POIs.
      const hub = i % 15;
      const baseLat = 52.49 + Math.floor(hub / 5) * 0.015;
      const baseLng = 13.36 + (hub % 5) * 0.018;
      const lat = baseLat + (rng() - 0.5) * 0.0025;
      const lng = baseLng + (rng() - 0.5) * 0.004;
      pois.push({
        id: `osm:node/${i}`,
        name: "",
        coordinates: [lng, lat],
        category: i % 12 === 0 ? "toilets" : "parking",
        gersId: i % 40 === 0 ? `gers:${Math.floor(i / 80)}` : undefined,
        address: i % 3 === 0 ? `Straße ${i % 12}` : undefined,
        phone: i % 4 === 0 ? `+49 30 555${String(i % 10).padStart(4, "0")}` : undefined,
        website: i % 5 === 0 ? `https://www.hub-${i % 8}.example/p` : undefined,
        brand:
          i % 6 === 0
            ? { name: `ParkGroup ${i % 5}`, wikidata: i % 12 === 0 ? `Q${i % 4}` : undefined }
            : undefined,
        openingHours: i % 7 === 0 ? "24/7" : undefined,
      });
    }

    const actual = rankPoiResults(pois, bbox, 200);
    const expected = naiveRankPoiResults(pois, bbox, 200);
    expect(actual).toEqual(expected);
    expect(actual.total).toBeLessThan(pois.length);
  });

  it("handles exact 10 m and 50 m boundary pairs straddling grid cell edges", () => {
    // Place filler items first so the bucket promotes to the spatial grid (>8 items).
    const fillers = Array.from({ length: 12 }, (_, i) =>
      place(`filler-${i}`, "Chain", [13.3 + i * 0.01, 52.5], { category: "cafes" }),
    );
    // Straddle a 0.0005° latitude cell boundary at lat = 52.5000.
    // ~9.9 m apart across the cell boundary -> coincident duplicate without identity signal.
    const lat10InA = place("lat10-in-a", "Chain", [13.4002, 52.49996]);
    const lat10InB = place("lat10-in-b", "Chain", [13.4002, 52.500049]);
    // ~10.4 m apart across the cell boundary, no identity signal -> NOT duplicate.
    const lat10OutA = place("lat10-out-a", "Chain", [13.4102, 52.49995]);
    const lat10OutB = place("lat10-out-b", "Chain", [13.4102, 52.500044]);
    // ~49.5 m apart across the cell boundary, shared address -> duplicate.
    const lat50InA = place("lat50-in-a", "Chain", [13.4202, 52.49978], {
      address: "Torstraße 10",
    });
    const lat50InB = place("lat50-in-b", "Chain", [13.4202, 52.500225], {
      address: "Torstrasse 10",
    });
    // ~50.8 m apart across the cell boundary, shared address -> NOT duplicate.
    const lat50OutA = place("lat50-out-a", "Chain", [13.4302, 52.49977], {
      address: "Torstraße 20",
    });
    const lat50OutB = place("lat50-out-b", "Chain", [13.4302, 52.500227], {
      address: "Torstraße 20",
    });
    // ~49 m apart in longitude across a 0.0005° longitude boundary at 52.5°N, shared brand.
    const lng50InA = place("lng50-in-a", "Chain", [13.44965, 52.51], {
      brand: { name: "Brand One" },
    });
    const lng50InB = place("lng50-in-b", "Chain", [13.45037, 52.51], {
      brand: { name: "brand one" },
    });
    // ~51 m apart in longitude, shared brand -> NOT duplicate.
    const lng50OutA = place("lng50-out-a", "Chain", [13.45962, 52.51], {
      brand: { name: "Brand Two", wikidata: "Q42" },
    });
    const lng50OutB = place("lng50-out-b", "Chain", [13.460375, 52.51], {
      brand: { name: "Brand Two", wikidata: "Q42" },
    });

    // Verify our test points actually bracket 10 m and 50 m as intended.
    expect(haversineMeters(52.49996, 13.4002, 52.500049, 13.4002)).toBeLessThanOrEqual(10);
    expect(haversineMeters(52.49995, 13.4102, 52.500044, 13.4102)).toBeGreaterThan(10);
    expect(haversineMeters(52.49978, 13.4202, 52.500225, 13.4202)).toBeLessThanOrEqual(50);
    expect(haversineMeters(52.49977, 13.4302, 52.500227, 13.4302)).toBeGreaterThan(50);
    expect(haversineMeters(52.51, 13.44965, 52.51, 13.45037)).toBeLessThanOrEqual(50);
    expect(haversineMeters(52.51, 13.45962, 52.51, 13.460375)).toBeGreaterThan(50);

    const bbox = { south: 52.48, west: 13.28, north: 52.54, east: 13.48 };
    const input = [
      ...fillers,
      lat10InA,
      lat10InB,
      lat10OutA,
      lat10OutB,
      lat50InA,
      lat50InB,
      lat50OutA,
      lat50OutB,
      lng50InA,
      lng50InB,
      lng50OutA,
      lng50OutB,
    ];
    expect(rankPoiResults(input, bbox, 200)).toEqual(naiveRankPoiResults(input, bbox, 200));
  });

  it("preserves category mismatch, GERS dedup, and all identity signals in promoted buckets", () => {
    const fillers = Array.from({ length: 12 }, (_, i) =>
      place(`base-${i}`, "Central", [6.02 + i * 0.01, 50.72], { category: "cafes" }),
    );
    const items: PoiSearchResult[] = [
      ...fillers,
      // Category mismatch at identical coordinates must NOT deduplicate.
      place("cat-cafe", "Central", [6.1, 50.75], { category: "cafes" }),
      place("cat-bar", "Central", [6.1, 50.75], { category: "bars" }),
      // Shared phone (30 m apart) -> deduplicate.
      place("phone-a", "Central", [6.11, 50.75], { phone: "0241 998877" }),
      place("phone-b", "Central", [6.1104, 50.75], { phone: "+49 241 998877" }),
      // Shared website domain (30 m apart) -> deduplicate.
      place("web-a", "Central", [6.12, 50.75], { website: "https://www.central.de/menu" }),
      place("web-b", "Central", [6.1204, 50.75], { website: "http://central.de/about" }),
      // Shared brand wikidata vs empty wikidata edge case.
      place("brand-empty-a", "Central", [6.13, 50.75], {
        brand: { name: "Same Brand", wikidata: "" },
      }),
      place("brand-empty-b", "Central", [6.1304, 50.75], {
        brand: { name: "Same Brand", wikidata: "" },
      }),
      place("brand-wd-a", "Central", [6.14, 50.75], { brand: { name: "A", wikidata: "Q99" } }),
      place("brand-wd-b", "Central", [6.1404, 50.75], { brand: { name: "B", wikidata: "Q99" } }),
      // GERS dedup even across different names and far apart.
      place("gers-a", "Different Name A", [6.15, 50.75], { gersId: "gers-shared" }),
      place("gers-b", "Different Name B", [6.19, 50.79], { gersId: "gers-shared" }),
    ];

    expect(rankPoiResults(items, BBOX, 200)).toEqual(naiveRankPoiResults(items, BBOX, 200));
  });

  it("matches naive oracle at high latitudes (>85°), antimeridian (±179.9999°), and grid-overflow boundaries", () => {
    // High-latitude bucket straddling 85° (both grid and overflow items in same bucket).
    const highLatBbox = { south: 84.9, west: 10.0, north: 89.0, east: 12.0 };
    const highLatItems: PoiSearchResult[] = [
      ...Array.from({ length: 12 }, (_, i) =>
        place(`hl-grid-${i}`, "Polar", [10.2 + i * 0.1, 84.95]),
      ),
      // Straddling MAX_GRID_LAT (85.0): grid item vs overflow item (~22 m apart, shared website).
      place("hl-straddle-grid", "Polar", [11.0, 84.9999], { website: "https://polar.example" }),
      place("hl-straddle-overflow", "Polar", [11.0, 85.0001], {
        website: "https://polar.example",
      }),
      // Both well above 85°N (~15 m apart in longitude — huge degree delta at 88°N!).
      place("hl-88-a", "Polar", [11.0, 88.0], { address: "Ice 1" }),
      place("hl-88-b", "Polar", [11.004, 88.0], { address: "Ice 1" }),
      // Coincident above 85°N.
      place("hl-86-a", "Polar", [11.5, 86.5]),
      place("hl-86-b", "Polar", [11.5005, 86.5]),
    ];
    expect(rankPoiResults(highLatItems, highLatBbox, 200)).toEqual(
      naiveRankPoiResults(highLatItems, highLatBbox, 200),
    );
    // Test reverse bbox center so overflow item is ranked before grid item.
    const highLatNorthBbox = { south: 85.0, west: 10.9, north: 85.001, east: 11.1 };
    expect(rankPoiResults(highLatItems, highLatNorthBbox, 200)).toEqual(
      naiveRankPoiResults(highLatItems, highLatNorthBbox, 200),
    );

    // Antimeridian bucket straddling ±179.9° and ±180°.
    const antiBbox = { south: -17.0, west: 179.8, north: -16.5, east: 180.0 };
    const antiItems: PoiSearchResult[] = [
      ...Array.from({ length: 12 }, (_, i) =>
        place(`am-grid-${i}`, "Taveuni", [179.82 + i * 0.005, -16.8]),
      ),
      // Straddling MAX_GRID_LNG (179.9): grid item vs overflow item (~21 m apart, shared address).
      place("am-straddle-grid", "Taveuni", [179.8999, -16.8], { address: "Coast Rd 1" }),
      place("am-straddle-overflow", "Taveuni", [179.9001, -16.8], { address: "Coast Rd 1" }),
      // Wrapping across ±180° (~21 m apart, shared phone).
      place("am-wrap-east", "Taveuni", [179.9999, -16.8], { phone: "+679 8881234" }),
      place("am-wrap-west", "Taveuni", [-179.9999, -16.8], { phone: "+679 8881234" }),
      // Coincident across ±180° (~2.1 m apart).
      place("am-coincident-east", "Taveuni", [179.99999, -16.75]),
      place("am-coincident-west", "Taveuni", [-179.99999, -16.75]),
    ];
    expect(rankPoiResults(antiItems, antiBbox, 200)).toEqual(
      naiveRankPoiResults(antiItems, antiBbox, 200),
    );
  });

  it("matches naive oracle across randomized multi-latitude differential fuzz runs", () => {
    const regions: Array<{ name: string; bbox: BoundingBox; seed: number }> = [
      { name: "equator", bbox: { south: -0.02, west: 36.8, north: 0.02, east: 36.84 }, seed: 101 },
      { name: "berlin", bbox: { south: 52.5, west: 13.38, north: 52.53, east: 13.43 }, seed: 202 },
      { name: "tromso", bbox: { south: 69.64, west: 18.93, north: 69.67, east: 18.99 }, seed: 303 },
      {
        name: "svalbard",
        bbox: { south: 78.21, west: 15.58, north: 78.24, east: 15.68 },
        seed: 404,
      },
      {
        name: "high-lat",
        bbox: { south: 84.99, west: 10.0, north: 85.01, east: 10.1 },
        seed: 505,
      },
    ];

    const names = ["", "", "", "Starbucks", "Rewe", "Sparkasse"];
    const categories = ["parking", "cafes", "atm"];

    for (const region of regions) {
      const rng = mulberry32(region.seed);
      const { south, north, west, east } = region.bbox;
      const pois: PoiSearchResult[] = [];
      for (let i = 0; i < 250; i++) {
        // Generate clusters of 3-4 points near shared anchors so dedup triggers frequently.
        const anchor = i % 35;
        const aLat = south + ((anchor * 37) % 100) * 0.01 * (north - south);
        const aLng = west + ((anchor * 53) % 100) * 0.01 * (east - west);
        const lat = aLat + (rng() - 0.5) * 0.0012;
        const lng = aLng + (rng() - 0.5) * 0.0025;
        pois.push({
          id: `${region.name}:${i}`,
          name: names[Math.floor(rng() * names.length)] ?? "",
          coordinates: [lng, lat],
          category: categories[Math.floor(rng() * categories.length)] ?? "parking",
          address: rng() < 0.35 ? `Main St ${Math.floor(rng() * 5)}` : undefined,
          phone: rng() < 0.3 ? `+49 30 12340${Math.floor(rng() * 4)}` : undefined,
          website: rng() < 0.3 ? `https://site-${Math.floor(rng() * 4)}.example` : undefined,
          brand: rng() < 0.25 ? { name: `Brand ${Math.floor(rng() * 3)}` } : undefined,
          gersId: rng() < 0.06 ? `gers-${Math.floor(rng() * 10)}` : undefined,
        });
      }

      expect(rankPoiResults(pois, region.bbox, 80)).toEqual(
        naiveRankPoiResults(pois, region.bbox, 80),
      );
    }
  });
});
