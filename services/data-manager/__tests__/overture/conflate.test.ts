import {
  type ConflationPoint,
  type ConflationThresholds,
  DEFAULT_CONFLATION_THRESHOLDS,
  scoreConflationPair,
} from "@openmapx/core/places/poiConflation";
import { haversineMeters, nameSimilarity } from "@openmapx/core/utils/geo-server";
import { gridDisk, latLngToCell } from "h3-js";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
  assignLinkRecords,
  computeLinks,
  type LinkRecord,
  type OsmPoiPoint,
  type OverturePlacePoint,
  scoreLinkCandidates,
  scoreOvertureCandidates,
} from "../../src/jobs/overture/conflate.js";
import { cosineSimilarity } from "../../src/jobs/overture/embeddings.js";

const RELEASE = "2026-06-17.0";

function makePlace(
  overrides: Partial<OverturePlacePoint> & Pick<OverturePlacePoint, "gersId" | "lat" | "lng">,
): OverturePlacePoint {
  return {
    name: "Test Place",
    h3_r8: null,
    confidence: 0.9,
    ...overrides,
  };
}

function makeOsm(
  overrides: Partial<OsmPoiPoint> & Pick<OsmPoiPoint, "osm_id" | "lat" | "lng">,
): OsmPoiPoint {
  return {
    osm_type: "node",
    name: "Test Place",
    h3_r8: null,
    ...overrides,
  };
}

const BASE_LAT = 52.5;
const BASE_LNG = 13.4;

function offsetLatLng(lat: number, lng: number, metersNorth: number, metersEast: number) {
  const dLat = metersNorth / 111320;
  const dLng = metersEast / (111320 * Math.cos((lat * Math.PI) / 180));
  return { lat: lat + dLat, lng: lng + dLng };
}

describe("computeLinks", () => {
  it("exact match (≤25m, same name): yields LinkRecord with method 'spatial-name'", async () => {
    const osmPoi = makeOsm({ osm_id: 1, lat: BASE_LAT, lng: BASE_LNG, name: "Café Berlin" });
    const place = makePlace({
      gersId: "gers-1",
      lat: BASE_LAT + 0.0001,
      lng: BASE_LNG + 0.0001,
      name: "Café Berlin",
    });

    const links = await computeLinks([place], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      release: RELEASE,
    });

    expect(links).toHaveLength(1);
    expect(links[0]?.method).toBe("spatial-name");
    expect(links[0]?.gers_id).toBe("gers-1");
    expect(links[0]?.osm_id).toBe(1);
    expect(links[0]?.release).toBe(RELEASE);
    expect(links[0]?.source_confidence).toBe(0.9);
    expect(links[0]?.match_confidence).toBeGreaterThan(0.7);
    expect(links[0]?.distance_m).toBeGreaterThan(0);
    expect(links[0]?.evidence.signals).toContain("name-match");
  });

  it("in-window pair (50m, name dice < 0.8): mock embedFn returns high cosine → method 'embedding'", async () => {
    const offset = offsetLatLng(BASE_LAT, BASE_LNG, 50, 0);
    const osmPoi = makeOsm({ osm_id: 2, lat: BASE_LAT, lng: BASE_LNG, name: "Espresso Bar" });
    const place = makePlace({
      gersId: "gers-2",
      lat: offset.lat,
      lng: offset.lng,
      name: "Coffee Shop Downtown",
    });

    const vec1 = [1, 0, 0];
    const vec2 = [0.99, 0.01, 0];
    const embedFn = vi.fn(async (texts: string[]) => texts.map((_, i) => (i === 0 ? vec1 : vec2)));

    const links = await computeLinks([place], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      embedFn,
      cosineFloor: 0.87,
      release: RELEASE,
    });

    const embeddingLinks = links.filter((l) => l.method === "embedding");
    expect(embeddingLinks.length).toBeGreaterThan(0);
    expect(embeddingLinks[0]?.gers_id).toBe("gers-2");
  });

  it("out-of-window pair (distance > softWindowM): no link, embedFn not called", async () => {
    const farOffset = offsetLatLng(BASE_LAT, BASE_LNG, 200, 0);
    const osmPoi = makeOsm({ osm_id: 3, lat: BASE_LAT, lng: BASE_LNG, name: "Bakery" });
    const place = makePlace({
      gersId: "gers-3",
      lat: farOffset.lat,
      lng: farOffset.lng,
      name: "Bakery",
    });

    const embedFn = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));

    const links = await computeLinks([place], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      embedFn,
      release: RELEASE,
    });

    expect(links).toHaveLength(0);
    expect(embedFn).not.toHaveBeenCalled();
  });

  it("embedFn omitted: only spatial-name links returned, no embedding links", async () => {
    const osmPoi = makeOsm({ osm_id: 4, lat: BASE_LAT, lng: BASE_LNG, name: "Museum" });
    const nearOffset = offsetLatLng(BASE_LAT, BASE_LNG, 50, 0);
    const place = makePlace({
      gersId: "gers-4",
      lat: nearOffset.lat,
      lng: nearOffset.lng,
      name: "Different Name Museum",
    });

    const links = await computeLinks([place], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      release: RELEASE,
    });

    const embeddingLinks = links.filter((l) => l.method === "embedding");
    expect(embeddingLinks).toHaveLength(0);
  });

  it("uses identity score rather than source confidence to resolve competing edges", async () => {
    const osmPoi = makeOsm({ osm_id: 5, lat: BASE_LAT, lng: BASE_LNG, name: "Bookstore" });

    const offset1 = offsetLatLng(BASE_LAT, BASE_LNG, 10, 0);
    const place1 = makePlace({
      gersId: "gers-5a",
      lat: offset1.lat,
      lng: offset1.lng,
      name: "Bookstore",
      confidence: 0.2,
    });

    const offset2 = offsetLatLng(BASE_LAT, BASE_LNG, 20, 0);
    const place2 = makePlace({
      gersId: "gers-5b",
      lat: offset2.lat,
      lng: offset2.lng,
      name: "Bookstore",
      confidence: 0.99,
    });

    const links = await computeLinks([place1, place2], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      release: RELEASE,
    });

    const osmLinks = links.filter((l) => l.osm_type === "node" && l.osm_id === 5);
    expect(osmLinks).toHaveLength(1);
    expect(osmLinks[0]?.gers_id).toBe("gers-5a");
    expect(osmLinks[0]?.source_confidence).toBe(0.2);
    expect(osmLinks[0]?.match_confidence).toBeGreaterThan(0.7);
  });

  it("is region-wide, one-to-one, and independent of input order", async () => {
    const place = makePlace({
      gersId: "gers-global",
      lat: BASE_LAT,
      lng: BASE_LNG,
      name: "Global Cafe",
      confidence: 0.8,
    });
    const near = makeOsm({
      osm_id: 10,
      lat: BASE_LAT,
      lng: BASE_LNG,
      name: "Global Cafe",
    });
    const farther = makeOsm({
      osm_id: 11,
      ...offsetLatLng(BASE_LAT, BASE_LNG, 20, 0),
      name: "Global Cafe",
    });
    const options = { thresholds: DEFAULT_CONFLATION_THRESHOLDS, release: RELEASE };
    const forward = await computeLinks([place], [farther, near], options);
    const reverse = await computeLinks([place], [near, farther], options);
    expect(reverse).toStrictEqual(forward);
    expect(forward).toHaveLength(1);
    expect(forward[0]?.osm_id).toBe(10);
  });

  it("keeps exact region-wide assignment when candidate scoring is paged", async () => {
    const place = makePlace({
      gersId: "gers-cross-page",
      lat: BASE_LAT,
      lng: BASE_LNG,
      name: "Cross Page Cafe",
    });
    const farther = makeOsm({
      osm_id: 20,
      ...offsetLatLng(BASE_LAT, BASE_LNG, 20, 0),
      name: "Cross Page Cafe",
    });
    const exact = makeOsm({
      osm_id: 21,
      lat: BASE_LAT,
      lng: BASE_LNG,
      name: "Cross Page Cafe",
    });
    const options = { thresholds: DEFAULT_CONFLATION_THRESHOLDS, release: RELEASE };

    const firstPage = await scoreLinkCandidates([place], [farther], options);
    const secondPage = await scoreLinkCandidates([place], [exact], options);
    const assigned = assignLinkRecords([...firstPage, ...secondPage]);

    expect(assigned).toHaveLength(1);
    expect(assigned[0]?.osm_id).toBe(21);
  });

  it("does not let embeddings override structured address contradictions", async () => {
    const osmPoi = makeOsm({
      osm_id: 12,
      lat: BASE_LAT,
      lng: BASE_LNG,
      name: "Cafe One",
      addressKey: "10115|alpha|1",
    });
    const place = makePlace({
      gersId: "gers-conflict",
      ...offsetLatLng(BASE_LAT, BASE_LNG, 30, 0),
      name: "Cafe Two",
      addressKey: "10115|beta|2",
    });
    const embedFn = vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
    const links = await computeLinks([place], [osmPoi], {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      release: RELEASE,
      embedFn,
    });
    expect(links).toEqual([]);
    expect(embedFn).not.toHaveBeenCalled();
  });
});

it("refuses dense scoring pages before retaining an unbounded candidate graph", async () => {
  const places = Array.from({ length: 501 }, (_, i) =>
    makePlace({ gersId: `dense-${i}`, lat: BASE_LAT, lng: BASE_LNG }),
  );
  const osm = Array.from({ length: 101 }, (_, i) =>
    makeOsm({ osm_id: i + 1, lat: BASE_LAT, lng: BASE_LNG }),
  );
  let error: unknown;
  try {
    await scoreLinkCandidates(places, osm, {
      thresholds: DEFAULT_CONFLATION_THRESHOLDS,
      release: RELEASE,
    });
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/candidate.*50000/i);
});

it("filters conflation candidates to open/null operating_status and skips empty website strings", async () => {
  const executedQueries: string[] = [];
  let osmPages = 0;
  const sql = {
    unsafe: vi.fn(async (query: string) => {
      executedQueries.push(query);
      if (query.includes('FROM "overture_places".osm_pois')) {
        osmPages += 1;
        if (osmPages > 1) return [];
        return [
          {
            osm_type: "node",
            osm_id: "42",
            name: "Cafe Test",
            lat: BASE_LAT,
            lng: BASE_LNG,
            // 881f1d4817fffff, stored as a bigint and selected as text.
            h3_r8: "613036919307108351",
            category: "cafes",
            street: null,
            housenumber: null,
            postcode: null,
            wikidata: null,
            phone: null,
            website: null,
          },
        ];
      }
      if (query.includes("SELECT COUNT(*)::TEXT AS count")) {
        return [{ count: "0" }];
      }
      return [];
    }),
  } as unknown as postgres.Sql;

  await scoreOvertureCandidates({
    sql,
    region: "europe/germany/berlin",
    release: RELEASE,
  });

  const placeQuery = executedQueries.find((q) => q.includes('FROM "overture_places".places'));
  expect(placeQuery).toBeDefined();
  expect(placeQuery).toContain("(operating_status IS NULL OR operating_status = 'open')");
  expect(placeQuery).toContain("unnest(websites) WITH ORDINALITY");
  expect(placeQuery).toContain("h3_r8 = ANY($1::BIGINT[])");
});

describe("scoreLinkCandidates — differential parity and edge cases", () => {
  async function referenceScoreLinkCandidates(
    places: OverturePlacePoint[],
    osmPois: OsmPoiPoint[],
    opts: {
      thresholds: ConflationThresholds;
      embedFn?: (texts: string[]) => Promise<number[][]>;
      cosineFloor?: number;
      release: string;
    },
  ): Promise<LinkRecord[]> {
    const { thresholds, embedFn, cosineFloor = 0.87, release } = opts;
    const ensureCell = (p: { lat: number; lng: number; h3_r8?: string | null }) =>
      p.h3_r8 ?? latLngToCell(p.lat, p.lng, 8);
    const osmById = new Map<string, { source: OsmPoiPoint; point: ConflationPoint }>();
    for (const source of osmPois) {
      const id = `${source.osm_type}:${source.osm_id}`;
      osmById.set(id, { source, point: { id, ...source } });
    }
    const placeById = new Map<string, { source: OverturePlacePoint; point: ConflationPoint }>();
    const placesByCell = new Map<string, OverturePlacePoint[]>();
    for (const source of places) {
      placeById.set(source.gersId, { source, point: { id: source.gersId, ...source } });
      const cell = ensureCell(source);
      const bucket = placesByCell.get(cell);
      if (bucket) bucket.push(source);
      else placesByCell.set(cell, [source]);
    }
    const candidates = new Map<
      string,
      { osm: ConflationPoint; place: ConflationPoint; distanceM: number }
    >();
    for (const { source: osmSource, point: osm } of osmById.values()) {
      for (const cell of gridDisk(ensureCell(osmSource), 1)) {
        for (const placeSource of placesByCell.get(cell) ?? []) {
          const place = placeById.get(placeSource.gersId)?.point;
          if (!place) continue;
          const distanceM = haversineMeters(osm.lat, osm.lng, place.lat, place.lng);
          if (distanceM > thresholds.softWindowM) continue;
          candidates.set(`${osm.id}\u0000${place.id}`, { osm, place, distanceM });
          if (candidates.size > 50_000) {
            throw new Error("Candidate page exceeds 50000 edges; investigate dense source data");
          }
        }
      }
    }
    const links: LinkRecord[] = [];
    const embeddingCandidates: Array<{
      osm: ConflationPoint;
      place: ConflationPoint;
      distanceM: number;
    }> = [];
    for (const candidate of candidates.values()) {
      const score = scoreConflationPair(candidate.osm, candidate.place, thresholds);
      if (score) {
        const osm = osmById.get(candidate.osm.id)?.source;
        const place = placeById.get(candidate.place.id)?.source;
        if (!osm || !place) throw new Error("Missing source");
        links.push({
          osm_type: osm.osm_type,
          osm_id: osm.osm_id,
          gers_id: place.gersId,
          source_confidence: place.confidence ?? null,
          match_confidence: score.matchConfidence,
          distance_m: score.distanceM,
          method: score.method,
          evidence: {
            nameSimilarity: score.nameSimilarity,
            categoryCompatible: score.categoryCompatible,
            signals: score.evidence,
          },
          release,
        });
        continue;
      }
      const osmPhones = candidate.osm.phones ?? [];
      const placePhones = candidate.place.phones ?? [];
      const phoneConflict =
        osmPhones.length > 0 &&
        placePhones.length > 0 &&
        !osmPhones.some((phone) => placePhones.includes(phone));
      const addressConflict =
        candidate.osm.addressKey !== undefined &&
        candidate.place.addressKey !== undefined &&
        candidate.osm.addressKey !== candidate.place.addressKey;
      const wikidataConflict =
        candidate.osm.wikidata !== undefined &&
        candidate.place.wikidata !== undefined &&
        candidate.osm.wikidata !== candidate.place.wikidata;
      const categoryConflict =
        candidate.osm.category !== undefined &&
        candidate.place.category !== undefined &&
        candidate.osm.category !== candidate.place.category;
      if (!phoneConflict && !addressConflict && !wikidataConflict && !categoryConflict) {
        embeddingCandidates.push(candidate);
      }
    }
    if (embedFn && embeddingCandidates.length > 0) {
      const osmIds = [...new Set(embeddingCandidates.map((c) => c.osm.id))].sort();
      const placeIds = [...new Set(embeddingCandidates.map((c) => c.place.id))].sort();
      const osmVectors = await embedFn(osmIds.map((id) => osmById.get(id)?.source.name ?? ""));
      const placeVectors = await embedFn(
        placeIds.map((id) => {
          const place = placeById.get(id)?.source;
          return [place?.name, place?.address].filter(Boolean).join(" ");
        }),
      );
      const osmVectorById = new Map(osmIds.map((id, i) => [id, osmVectors[i]]));
      const placeVectorById = new Map(placeIds.map((id, i) => [id, placeVectors[i]]));
      for (const candidate of embeddingCandidates) {
        const ov = osmVectorById.get(candidate.osm.id);
        const pv = placeVectorById.get(candidate.place.id);
        if (!ov || !pv) continue;
        const cosine = cosineSimilarity(ov, pv);
        if (cosine <= cosineFloor) continue;
        const proximity = 1 - candidate.distanceM / thresholds.softWindowM;
        const osm = osmById.get(candidate.osm.id)?.source;
        const place = placeById.get(candidate.place.id)?.source;
        if (!osm || !place) throw new Error("Missing source");
        links.push({
          osm_type: osm.osm_type,
          osm_id: osm.osm_id,
          gers_id: place.gersId,
          source_confidence: place.confidence ?? null,
          match_confidence: Math.min(1, cosine * (0.95 + 0.05 * proximity)),
          distance_m: candidate.distanceM,
          method: "embedding",
          evidence: {
            nameSimilarity: nameSimilarity(candidate.osm.name, candidate.place.name),
            categoryCompatible: true,
            signals: [`embedding-cosine:${cosine.toFixed(6)}`, "no-structured-conflict"],
          },
          release,
        });
      }
    }
    return links;
  }

  it("matches naive H3 oracle bit-for-bit across randomized multi-seed batches, conflicts, and embeddings", async () => {
    const names = [
      "Bäckerei Müller",
      "Backerei Muller",
      "Café Schöneberg",
      "Großmarkt Weißensee",
      "U-Bahnhof Lindauer Allee",
      "U Lindauer Allee",
      "Sushi 🍣 Bar",
      "PENNY",
      "Penny",
      "Apotheke",
      "Different Coffee Shop",
    ];
    const cats = ["restaurants", "cafes", "bakeries", "supermarkets", "pharmacies", "transit"];
    const sites = [undefined, "edeka.de", "facebook.com", "cafe.example"];
    const embedFn = async (texts: string[]) =>
      texts.map((t) => {
        const a = (t.length % 5) + 1;
        const b = ((t.charCodeAt(0) || 1) % 7) + 1;
        const n = Math.hypot(a, b);
        return [a / n, b / n];
      });

    for (const [seed, nOsm, nPlaces, withEmbed, softWindowM] of [
      [11, 15, 25, false, 120], // fallback path (places.length <= 32)
      [22, 90, 140, false, 120], // spatial grid path
      [33, 70, 120, true, 120], // spatial grid + embeddings
      [44, 30, 60, false, 2_500], // fallback path (softWindowM > 2000)
    ] as const) {
      let s = seed >>> 0;
      const rand = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;

      const osmPois: OsmPoiPoint[] = Array.from({ length: nOsm }, (_, i) => ({
        osm_type: "node",
        osm_id: i + 1,
        name: pick(names),
        lat: BASE_LAT + (rand() - 0.5) * 0.012,
        lng: BASE_LNG + (rand() - 0.5) * 0.018,
        h3_r8: null,
        category: rand() < 0.8 ? pick(cats) : undefined,
        addressKey: rand() < 0.35 ? `10115|hauptstr|${1 + Math.floor(rand() * 10)}` : undefined,
        phones: rand() < 0.3 ? [`30100${Math.floor(rand() * 8)}`] : undefined,
        website: pick(sites),
        wikidata: rand() < 0.1 ? `Q${100 + Math.floor(rand() * 5)}` : undefined,
      }));
      const places: OverturePlacePoint[] = Array.from({ length: nPlaces }, (_, j) => ({
        gersId: `gers-${j}`,
        name: pick(names),
        lat: BASE_LAT + (rand() - 0.5) * 0.012,
        lng: BASE_LNG + (rand() - 0.5) * 0.018,
        h3_r8: null,
        category: rand() < 0.8 ? pick(cats) : undefined,
        address: rand() < 0.4 ? `Hauptstr. ${j % 20}` : undefined,
        confidence: 0.85,
        addressKey: rand() < 0.35 ? `10115|hauptstr|${1 + Math.floor(rand() * 10)}` : undefined,
        phones: rand() < 0.3 ? [`30100${Math.floor(rand() * 8)}`] : undefined,
        website: pick(sites),
        wikidata: rand() < 0.1 ? `Q${100 + Math.floor(rand() * 5)}` : undefined,
      }));

      const opts = {
        thresholds: { ...DEFAULT_CONFLATION_THRESHOLDS, softWindowM },
        embedFn: withEmbed ? embedFn : undefined,
        release: RELEASE,
      };
      const expected = await referenceScoreLinkCandidates(places, osmPois, opts);
      const actual = await scoreLinkCandidates(places, osmPois, opts);
      expect(actual).toStrictEqual(expected);
    }
  });

  it("preserves exact duplicate-id, custom-h3, polar, seam, antimeridian, and non-finite semantics", async () => {
    const centerCell = latLngToCell(BASE_LAT, BASE_LNG, 8);
    const ring = gridDisk(centerCell, 1);
    const neighborCell = ring[1] ?? centerCell;
    const distantCell = latLngToCell(48.1351, 11.582, 8);

    const osmPois: OsmPoiPoint[] = [
      // Duplicate osm_id: last wins value, first keeps Map insertion order
      makeOsm({ osm_id: 1, lat: BASE_LAT, lng: BASE_LNG, name: "Stale Name", h3_r8: centerCell }),
      makeOsm({ osm_id: 2, lat: 89.2, lng: 13.4, name: "Arctic Station" }),
      makeOsm({ osm_id: 3, lat: -16.5, lng: 179.9999, name: "Fiji Bakery" }),
      makeOsm({ osm_id: 4, lat: 84.9999, lng: 13.4, name: "Seam Cafe" }),
      makeOsm({ osm_id: 5, lat: Number.NaN, lng: 13.4, name: "NaN Place", h3_r8: centerCell }),
      makeOsm({ osm_id: 1, lat: BASE_LAT, lng: BASE_LNG, name: "Cafe Mitte", h3_r8: centerCell }),
    ];

    const places: OverturePlacePoint[] = [
      // Duplicate gersId across different H3 ring cells: first-seen order, last-wins payload
      makePlace({
        gersId: "dup-gers",
        lat: BASE_LAT + 0.005,
        lng: BASE_LNG + 0.005,
        name: "Wrong Name",
        h3_r8: neighborCell,
        confidence: 0.4,
      }),
      makePlace({
        gersId: "center-gers",
        lat: BASE_LAT + 0.0001,
        lng: BASE_LNG,
        name: "Cafe Mitte",
        h3_r8: centerCell,
      }),
      makePlace({
        gersId: "dup-gers",
        lat: BASE_LAT + 0.0002,
        lng: BASE_LNG,
        name: "Cafe Mitte",
        h3_r8: centerCell,
        confidence: 0.95,
      }),
      // Custom distant h3_r8 must be excluded even though coords are identical
      makePlace({
        gersId: "custom-excluded",
        lat: BASE_LAT,
        lng: BASE_LNG,
        name: "Cafe Mitte",
        h3_r8: distantCell,
      }),
      // Polar, antimeridian, and 85-deg seam counterparts
      makePlace({ gersId: "polar-gers", lat: 89.2, lng: 13.41, name: "Arctic Station" }),
      makePlace({ gersId: "anti-gers", lat: -16.5, lng: -179.9999, name: "Fiji Bakery" }),
      makePlace({ gersId: "seam-gers", lat: 85.0001, lng: 13.4, name: "Seam Cafe" }),
      // Filler places to trigger the spatial-grid path (> 32 places)
      ...Array.from({ length: 40 }, (_, i) =>
        makePlace({
          gersId: `filler-${i}`,
          lat: BASE_LAT + 0.05 + i * 0.001,
          lng: BASE_LNG + 0.05,
          name: `Filler ${i}`,
        }),
      ),
    ];

    const opts = { thresholds: DEFAULT_CONFLATION_THRESHOLDS, release: RELEASE };
    const expected = await referenceScoreLinkCandidates(places, osmPois, opts);
    const actual = await scoreLinkCandidates(places, osmPois, opts);
    expect(actual).toStrictEqual(expected);
    // Custom distant h3_r8 was excluded
    expect(actual.some((link) => link.gers_id === "custom-excluded")).toBe(false);
    // Polar, antimeridian, and seam all matched
    expect(actual.some((link) => link.gers_id === "polar-gers")).toBe(true);
    expect(actual.some((link) => link.gers_id === "anti-gers")).toBe(true);
    expect(actual.some((link) => link.gers_id === "seam-gers")).toBe(true);
  });
});
