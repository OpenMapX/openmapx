import { haversineDistance, type LandmarkCandidate } from "@openmapx/core";
import { nth } from "@openmapx/integration-framework/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { round } from "../closure-exclusions.js";

const overpassQuerySafe = vi.fn();

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  overpassQuerySafe: (...args: unknown[]) => overpassQuerySafe(...args),
}));

import {
  buildLandmarksQuery,
  createLandmarkMapper,
  landmarkCacheKey,
  mapLandmarkElements,
  type OverpassLandmarkElement,
  parseLandmarkPoints,
} from "../navigation-landmarks.js";
import {
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract.js";

const POINT = { lat: 52.520_01, lon: 13.404_96 };
const FAR = { lat: 52.53, lon: 13.42 };

const node = (id: number, tags: Record<string, string>, lat = 52.5201, lon = 13.405) =>
  ({ type: "node", id, lat, lon, tags }) as OverpassLandmarkElement;

const CHURCH_WAY: OverpassLandmarkElement = {
  type: "way",
  id: 10,
  tags: { amenity: "place_of_worship", religion: "christian", building: "church" },
  geometry: [
    { lat: 52.5202, lon: 13.4051 },
    { lat: 52.5204, lon: 13.4051 },
    { lat: 52.5204, lon: 13.4054 },
    { lat: 52.5202, lon: 13.4051 },
  ],
};

describe("parseLandmarkPoints", () => {
  it("rejects 0 and 41 points", () => {
    expect(parseLandmarkPoints({ points: [] })).toBeNull();
    expect(parseLandmarkPoints({ points: Array.from({ length: 41 }, () => POINT) })).toBeNull();
    expect(parseLandmarkPoints({ points: Array.from({ length: 40 }, () => POINT) })).toHaveLength(
      40,
    );
  });

  it("rejects malformed bodies and coordinates", () => {
    expect(parseLandmarkPoints(null)).toBeNull();
    expect(parseLandmarkPoints({})).toBeNull();
    expect(parseLandmarkPoints({ points: [{ lat: 91, lon: 0 }] })).toBeNull();
    expect(parseLandmarkPoints({ points: [{ lat: "north", lon: 13 }] })).toBeNull();
    expect(parseLandmarkPoints({ points: [{ lat: 52 }] })).toBeNull();
    expect(parseLandmarkPoints({ points: [null] })).toBeNull();
  });

  it("rounds coordinates", () => {
    expect(parseLandmarkPoints({ points: [POINT] })).toEqual([{ lat: 52.52, lon: 13.405 }]);
  });
});

describe("buildLandmarksQuery", () => {
  it("builds a query Overpass can parse", () => {
    const query = buildLandmarksQuery([{ lat: 51.2, lon: 6.7 }]);
    expect(query).toMatch(
      /\)->\.l;node\.l->\.ln;way\.l->\.lw;rel\.l->\.lr;\.ln out body;\.lw out tags geom;\.lr out center tags;$/,
    );
    expect(query).not.toContain("node.l out");
  });

  it("builds one around:150 query for all points", () => {
    const query = buildLandmarksQuery([
      { lat: 52.52, lon: 13.405 },
      { lat: 52.53, lon: 13.42 },
    ]);
    expect(query.match(/around:150,52\.52,13\.405\)/g)?.length).toBeGreaterThan(0);
    expect(query).toContain("around:150,52.53,13.42)");
    expect(query).toContain("out tags geom");
    expect(query).toContain("out center tags");
    expect(query.startsWith("[out:json]")).toBe(true);
  });
});

describe("mapLandmarkElements", () => {
  it.each([
    ["brand", "Airport"],
    ["amenity", "pharmacy"],
  ])("reclassifies an edited %s", (key, value) => {
    const tags: Record<string, string> = { amenity: "fuel", brand: "Station" };
    const elements = [node(1, tags)];
    expect(mapLandmarkElements(elements, POINT)[0]).toMatchObject({
      category: "fuel",
      brand: "Station",
    });
    tags[key] = value;
    expect(mapLandmarkElements(elements, POINT)[0]).toMatchObject({
      category: tags.amenity,
      brand: tags.brand,
    });
  });

  it("rereads a node moved into range", () => {
    const station = node(1, { amenity: "fuel" }, FAR.lat, FAR.lon);
    const elements = [station];
    expect(mapLandmarkElements(elements, POINT)).toEqual([]);
    Object.assign(station, POINT);
    expect(mapLandmarkElements(elements, POINT)).toEqual([{ category: "fuel", ...POINT }]);
  });

  it("updates the outline after a vertex changes in place", () => {
    const church = structuredClone(CHURCH_WAY);
    const elements = [church];
    const vertex = nth(church.geometry ?? [], 1);
    expect(mapLandmarkElements(elements, POINT)[0]?.outline?.[1]).toEqual([vertex.lon, vertex.lat]);
    vertex.lon = 13.40525;
    expect(mapLandmarkElements(elements, POINT)[0]?.outline?.[1]).toEqual([13.40525, vertex.lat]);
  });

  it("maps node landmarks from out body elements", () => {
    expect(
      mapLandmarkElements(
        [{ type: "node", id: 1, lat: 51.2, lon: 6.7, tags: { amenity: "fuel" } }],
        { lat: 51.2, lon: 6.7 },
      ),
    ).toEqual([{ category: "fuel", lat: 51.2, lon: 6.7 }]);
  });

  it("returns allowlisted candidates only", () => {
    const candidates = mapLandmarkElements(
      [
        node(1, { amenity: "fuel", brand: "Aral" }),
        node(2, { amenity: "pharmacy", brand: "DocMorris" }),
        node(3, { shop: "supermarket", brand: "REWE" }),
        node(4, { amenity: "bank", brand: "Sparkasse" }),
        node(5, { shop: "bakery" }),
        node(6, { amenity: "fuel" }),
      ],
      { lat: 52.52, lon: 13.405 },
    );
    expect(candidates).toEqual([
      { category: "fuel", brand: "Aral", lat: 52.5201, lon: 13.405 },
      { category: "pharmacy", brand: "DocMorris", lat: 52.5201, lon: 13.405 },
      { category: "supermarket", brand: "REWE", lat: 52.5201, lon: 13.405 },
      { category: "fuel", lat: 52.5201, lon: 13.405 },
    ]);
  });

  it("place of worship needs a building and an allowed religion", () => {
    const candidates = mapLandmarkElements(
      [
        CHURCH_WAY,
        node(20, { amenity: "place_of_worship", religion: "christian" }),
        node(21, { amenity: "place_of_worship", religion: "buddhist", building: "yes" }),
        node(22, { amenity: "place_of_worship", religion: "muslim", building: "mosque" }),
        { ...CHURCH_WAY, id: 23, tags: { ...CHURCH_WAY.tags, building: "no" } },
      ],
      { lat: 52.52, lon: 13.405 },
    );
    expect(candidates).toHaveLength(2);
    expect(nth(candidates, 0)).toMatchObject({
      category: "place_of_worship",
      religion: "christian",
      lat: 52.5203,
      lon: 13.40525,
    });
    expect(nth(candidates, 0).outline).toEqual([
      [13.4051, 52.5202],
      [13.4051, 52.5204],
      [13.4054, 52.5204],
      [13.4051, 52.5202],
    ]);
    expect(nth(candidates, 1)).toMatchObject({ category: "place_of_worship", religion: "muslim" });
  });

  it("fast food needs a brand", () => {
    const candidates = mapLandmarkElements(
      [
        node(30, { amenity: "fast_food", name: "Imbiss" }),
        node(31, { amenity: "fast_food", brand: "McDonald's" }),
        node(32, { amenity: "fast_food", brand: "x".repeat(41) }),
      ],
      { lat: 52.52, lon: 13.405 },
    );
    expect(candidates).toEqual([
      { category: "fast_food", brand: "McDonald's", lat: 52.5201, lon: 13.405 },
    ]);
  });

  it("drops an over-long brand on other categories but keeps the candidate", () => {
    expect(
      mapLandmarkElements([node(33, { amenity: "fuel", brand: "x".repeat(41) })], {
        lat: 52.52,
        lon: 13.405,
      }),
    ).toEqual([{ category: "fuel", lat: 52.5201, lon: 13.405 }]);
  });

  it("keeps only candidates near the point", () => {
    expect(
      mapLandmarkElements([node(40, { amenity: "fuel" }, 52.53, 13.42)], {
        lat: 52.52,
        lon: 13.405,
      }),
    ).toEqual([]);
  });

  it("skips a way without usable geometry rather than placing it at 0° N 0° E", () => {
    const broken = {
      type: "way",
      id: 60,
      tags: { amenity: "fuel" },
      geometry: [null, { lat: Number.NaN, lon: 13.4 }],
    } as unknown as OverpassLandmarkElement;
    expect(mapLandmarkElements([broken], { lat: 0, lon: 0 })).toEqual([]);
  });

  it("uses a relation's centre", () => {
    const relation = {
      type: "relation",
      id: 50,
      tags: { shop: "supermarket", building: "retail" },
      center: { lat: 52.5203, lon: 13.4052 },
    } as OverpassLandmarkElement;
    expect(mapLandmarkElements([relation], { lat: 52.52, lon: 13.405 })).toEqual([
      { category: "supermarket", lat: 52.5203, lon: 13.4052 },
    ]);
  });
});

describe("POST /navigation/landmarks", () => {
  beforeEach(() => overpassQuerySafe.mockReset());

  function environment() {
    const store = new Map<string, unknown>();
    const cache = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: unknown, _ttlSeconds?: number) => {
        store.set(key, value);
      }),
    };
    const env = createRoutingHandlerEnvironment({
      routingProviders: [],
      contextOverrides: { cache: cache as never },
    });
    return { env, cache, store };
  }

  it("returns 400 for an invalid body", async () => {
    const { env } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")({ body: { points: [] }, query: {} }, reply);
    expect(reply.code).toBe(400);
  });

  it("answers per point from one query and caches each point for a week", async () => {
    overpassQuerySafe.mockResolvedValue({
      elements: [node(1, { amenity: "fuel", brand: "Aral" })],
    });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")(
      { body: { points: [POINT, FAR] }, query: {} },
      reply,
    );
    expect(reply.body).toEqual({
      results: [
        { candidates: [{ category: "fuel", brand: "Aral", lat: 52.5201, lon: 13.405 }] },
        { candidates: [] },
      ],
    });
    expect(overpassQuerySafe).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(2);
    expect(nth(cache.set.mock.calls, 0)[2]).toBe(7 * 86_400);
  });

  it("credits each point's answer to the Overpass instance that answered, also from cache", async () => {
    const credit = [{ sourceId: "overpass", name: "OpenStreetMap (Overpass)" }];
    overpassQuerySafe.mockResolvedValue({
      elements: [node(1, { amenity: "fuel", brand: "Aral" })],
      contributors: credit,
    });
    const { env } = environment();
    const handler = env.getHandler("/navigation/landmarks");
    const reply = createRoutingTestReply();
    await handler({ body: { points: [POINT] }, query: {} }, reply);
    const cachedReply = createRoutingTestReply();
    await handler({ body: { points: [POINT] }, query: {} }, cachedReply);
    for (const answer of [reply, cachedReply]) {
      expect((answer.body as { results: { contributors?: unknown }[] }).results[0]).toMatchObject({
        contributors: credit,
      });
    }
    expect(overpassQuerySafe).toHaveBeenCalledTimes(1);
  });

  it("answers but does not cache an answer from an engine holding only part of the area", async () => {
    overpassQuerySafe.mockResolvedValue({
      elements: [node(1, { amenity: "fuel", brand: "Aral" })],
      partial: "area",
    });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")({ body: { points: [POINT] }, query: {} }, reply);
    expect(reply.body).toEqual({
      results: [{ candidates: [{ category: "fuel", brand: "Aral", lat: 52.5201, lon: 13.405 }] }],
    });
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("a remark answer is unavailable and not cached", async () => {
    overpassQuerySafe.mockResolvedValue({ elements: [], remark: "runtime error: timeout" });
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")({ body: { points: [POINT] }, query: {} }, reply);
    expect(reply.body).toEqual({ results: [{ candidates: [], unavailable: true }] });
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("a failed query is unavailable and not cached", async () => {
    overpassQuerySafe.mockResolvedValue(null);
    const { env, cache } = environment();
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")({ body: { points: [POINT] }, query: {} }, reply);
    expect(reply.body).toEqual({ results: [{ candidates: [], unavailable: true }] });
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("a cached point skips the query", async () => {
    const { env, store } = environment();
    store.set(landmarkCacheKey({ lat: 52.52, lon: 13.405 }), {
      candidates: [{ category: "pharmacy", lat: 52.52, lon: 13.405 }],
    });
    const reply = createRoutingTestReply();
    await env.getHandler("/navigation/landmarks")({ body: { points: [POINT] }, query: {} }, reply);
    expect(overpassQuerySafe).not.toHaveBeenCalled();
    expect(reply.body).toEqual({
      results: [{ candidates: [{ category: "pharmacy", lat: 52.52, lon: 13.405 }] }],
    });
  });

  it("queries only the uncached points", async () => {
    overpassQuerySafe.mockResolvedValue({ elements: [] });
    const { env, store } = environment();
    store.set(landmarkCacheKey({ lat: 52.52, lon: 13.405 }), { candidates: [] });
    await env.getHandler("/navigation/landmarks")(
      { body: { points: [POINT, FAR] }, query: {} },
      createRoutingTestReply(),
    );
    const query = String(nth(overpassQuerySafe.mock.calls, 0)[0]);
    expect(query).toContain("52.53,13.42");
    expect(query).not.toContain("52.52,13.405");
  });
});

// Unmodified origin/main reference implementation for differential parity tests.
function mapLandmarkElementsReference(
  elements: OverpassLandmarkElement[],
  point: { lat: number; lon: number },
): LandmarkCandidate[] {
  const POINT_MATCH_METERS = 175;
  const MAX_BRAND = 40;
  const MAX_OUTLINE_VERTICES = 200;
  const RELIGIONS = new Set(["christian", "muslim", "jewish"]);

  const brandOf = (tags: Record<string, string>): string | undefined => {
    const brand = tags.brand?.trim();
    return brand && brand.length <= MAX_BRAND ? brand : undefined;
  };
  const classify = (
    tags: Record<string, string>,
  ): Pick<LandmarkCandidate, "category" | "brand" | "religion"> | null => {
    const brand = brandOf(tags);
    const withBrand = brand ? { brand } : {};
    switch (tags.amenity) {
      case "fuel":
        return { category: "fuel", ...withBrand };
      case "pharmacy":
        return { category: "pharmacy", ...withBrand };
      case "fast_food":
        return brand ? { category: "fast_food", brand } : null;
      case "place_of_worship": {
        const religion = tags.religion;
        const isBuilding = tags.building !== undefined && tags.building !== "no";
        return isBuilding && religion && RELIGIONS.has(religion)
          ? { category: "place_of_worship", religion }
          : null;
      }
    }
    if (tags.shop === "supermarket") return { category: "supermarket", ...withBrand };
    return null;
  };
  const positionOf = (
    element: OverpassLandmarkElement,
  ): { lat: number; lon: number; outline?: [number, number][] } | null => {
    if (element.type === "node" && element.lat !== undefined && element.lon !== undefined) {
      return { lat: element.lat, lon: element.lon };
    }
    if (element.type === "way" && element.geometry) {
      const vertices = element.geometry.filter(
        (vertex) => Number.isFinite(vertex?.lat) && Number.isFinite(vertex?.lon),
      );
      if (vertices.length === 0) return null;
      const lats = vertices.map((vertex) => vertex.lat);
      const lons = vertices.map((vertex) => vertex.lon);
      const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const lon = (Math.min(...lons) + Math.max(...lons)) / 2;
      const outline =
        vertices.length <= MAX_OUTLINE_VERTICES
          ? vertices.map(({ lat: y, lon: x }) => [x, y] as [number, number])
          : undefined;
      return { lat: round(lat, 7), lon: round(lon, 7), ...(outline && { outline }) };
    }
    if (element.center) return { lat: element.center.lat, lon: element.center.lon };
    return null;
  };

  const centre: [number, number] = [point.lon, point.lat];
  const candidates: LandmarkCandidate[] = [];
  for (const element of elements) {
    const kind = element.tags ? classify(element.tags) : null;
    if (!kind) continue;
    const position = positionOf(element);
    if (!position) continue;
    const vertices: [number, number][] = [
      [position.lon, position.lat],
      ...(position.outline ?? []),
    ];
    const near = vertices.some((vertex) => haversineDistance(centre, vertex) <= POINT_MATCH_METERS);
    if (!near) continue;
    candidates.push({ ...kind, ...position });
  }
  return candidates;
}

describe("mapLandmarkElements differential parity", () => {
  it("matches reference across 40 maneuver points, 1,200 mixed elements, boundaries, polar, and antimeridian", () => {
    const points = Array.from({ length: 40 }, (_, i) => ({
      lat: 51.0 + (i % 10) * 0.04,
      lon: 6.5 + Math.floor(i / 10) * 0.08,
    }));

    const elements: OverpassLandmarkElement[] = [];
    let id = 1;
    for (const [pIdx, p] of points.entries()) {
      // Near node, boundary nodes (~174 m and ~176 m), and distant clutter.
      elements.push(
        node(id++, { amenity: "fuel", brand: "Aral" }, p.lat + 0.0005, p.lon),
        node(id++, { amenity: "pharmacy", brand: "Apotheke" }, p.lat + 174 / 111_195, p.lon),
        node(id++, { amenity: "pharmacy" }, p.lat + 176 / 111_195, p.lon),
        node(id++, { amenity: "fast_food", brand: "Burger" }, p.lat, p.lon + 0.0004),
        node(id++, { amenity: "fast_food" }, p.lat, p.lon),
        node(id++, { shop: "supermarket", brand: "REWE" }, p.lat - 0.0006, p.lon),
      );
      // Way whose centre is > 175 m away, but one outline vertex is within 175 m.
      elements.push({
        type: "way",
        id: id++,
        tags: { amenity: "place_of_worship", religion: "christian", building: "church" },
        geometry: [
          { lat: p.lat + 0.0014, lon: p.lon },
          { lat: p.lat + 0.003, lon: p.lon },
          { lat: p.lat + 0.003, lon: p.lon + 0.001 },
          { lat: p.lat + 0.0014, lon: p.lon },
        ],
      });
      // Way with > 200 vertices (outline dropped, only centre counted).
      elements.push({
        type: "way",
        id: id++,
        tags: { shop: "supermarket" },
        geometry: Array.from({ length: 205 }, (_, k) => ({
          lat: p.lat + (k % 2 === 0 ? -0.001 : 0.001),
          lon: p.lon + (k / 205) * 0.001,
        })),
      });
      // Relation with center.
      elements.push({
        type: "relation",
        id: id++,
        tags: { amenity: "fuel", brand: `Station ${pIdx}` },
        center: { lat: p.lat + 0.0003, lon: p.lon - 0.0003 },
      });
      // Distant filler elements to reach ~1,200 elements.
      for (let k = 0; k < 21; k++) {
        elements.push(
          node(
            id++,
            { amenity: k % 2 === 0 ? "fuel" : "bank" },
            48.0 + ((pIdx * 21 + k) % 30) * 0.1,
            9.0 + Math.floor((pIdx * 21 + k) / 30) * 0.1,
          ),
        );
      }
    }
    // Edge cases: antimeridian crossing, polar, wide way (> 64 cells), non-finite node.
    elements.push(
      node(id++, { amenity: "fuel", brand: "DatelineWest" }, 0.0, 179.9995),
      node(id++, { amenity: "fuel", brand: "DatelineEast" }, 0.0, -179.9995),
      node(id++, { amenity: "fuel", brand: "NorthPole" }, 89.5, 10.0),
      node(id++, { amenity: "fuel", brand: "BadCoord" }, Number.NaN, 10.0),
      {
        type: "way",
        id: id++,
        tags: { shop: "supermarket", brand: "WideWay" },
        geometry: [
          { lat: 51.0, lon: 6.5 },
          { lat: 51.5, lon: 7.5 },
          { lat: 51.0, lon: 7.5 },
        ],
      },
    );

    const extraPoints = [
      { lat: 0.0, lon: 179.9998 },
      { lat: 0.0, lon: -179.9998 },
      { lat: 89.5, lon: 10.01 },
    ];

    const mapPoint = createLandmarkMapper(elements);
    let mismatches = 0;
    for (const p of [...points, ...extraPoints]) {
      const expected = mapLandmarkElementsReference(elements, p);
      const actual = mapPoint(p);
      try {
        expect(actual).toEqual(expected);
      } catch {
        mismatches++;
      }
    }
    expect(mismatches).toBe(0);
  });

  it("isolates returned candidates and rereads the array after in-place mutation", () => {
    const mutable: OverpassLandmarkElement[] = [CHURCH_WAY];
    const queryPoint = { lat: 52.52, lon: 13.405 };

    const mapPoint = createLandmarkMapper(mutable);
    const first = mapPoint(queryPoint);
    expect(first).toEqual(mapLandmarkElementsReference(mutable, queryPoint));

    // Mutate returned outline and properties; cached index must stay pristine.
    const outlineVertex = first[0]?.outline?.[0];
    if (outlineVertex) outlineVertex[0] = -123;
    if (first[0]) first[0].lat = -99;

    const second = mapPoint(queryPoint);
    expect(second).toEqual(mapLandmarkElementsReference(mutable, queryPoint));

    // Mutate input array in place.
    mutable.push(node(99, { amenity: "fuel", brand: "Shell" }));
    expect(mapLandmarkElements(mutable, queryPoint)).toEqual(
      mapLandmarkElementsReference(mutable, queryPoint),
    );
    mutable[0] = node(100, { amenity: "pharmacy", brand: "Local" });
    expect(mapLandmarkElements(mutable, queryPoint)).toEqual(
      mapLandmarkElementsReference(mutable, queryPoint),
    );
  });
});
