import { describe, expect, it, vi } from "vitest";
import {
  buildCategoryQuery,
  buildCategoryWithAttributesQuery,
  CATEGORY_FILTERS,
  escapeOverpassRegex,
  mapOverpassElements,
  overpassPoiSearch,
  searchByCategoryWithAttributes,
  searchByText,
} from "../overpass.service";

const bbox = { south: 48.85, west: 2.33, north: 48.87, east: 2.37 };

describe("buildCategoryQuery", () => {
  const lines = (category: string) =>
    buildCategoryQuery(CATEGORY_FILTERS[category] ?? [], bbox).match(/nwr.*(?=\()/g);

  it("asks for places without a name only for what the category is named after", () => {
    expect(lines("toilets")).toEqual(['nwr["amenity"="toilets"]']);
    expect(lines("parking")).toEqual([
      'nwr["amenity"="parking"]',
      'nwr["amenity"="parking_space"]["name"]',
    ]);
    expect(lines("activities")).toContain('nwr["leisure"="playground"]["name"]');
    expect(lines("dentists")).toEqual(['nwr["amenity"="dentist"]["name"]']);
  });

  it("asks for the further tags a kind of place needs to belong to a category", () => {
    expect(lines("mosques")).toEqual([
      'nwr["amenity"="place_of_worship"]["religion"="muslim"]["name"]',
      'nwr["building"="mosque"]["name"]',
    ]);
    expect(lines("atms")?.slice(0, 2)).toEqual([
      'nwr["amenity"="atm"]',
      'nwr["amenity"="bank"]["atm"="yes"]["name"]',
    ]);
    // Recycling centres, not the bottle banks. Many of them have no name either.
    expect(lines("recycling")).toEqual(['nwr["amenity"="recycling"]["recycling_type"="centre"]']);
  });
});

describe("buildCategoryWithAttributesQuery", () => {
  it("asks for each kind of place with ANDed attributes", () => {
    const query = buildCategoryWithAttributesQuery(
      [
        { key: "amenity", value: "cafe" },
        { key: "amenity", value: "restaurant" },
      ],
      { outdoor_seating: "yes", wheelchair: "yes" },
      bbox,
    );
    expect(query).toContain(
      'nwr["amenity"="cafe"]["outdoor_seating"="yes"]["wheelchair"="yes"]["name"](48.85,2.33,48.87,2.37);',
    );
    expect(query).toContain(
      'nwr["amenity"="restaurant"]["outdoor_seating"="yes"]["wheelchair"="yes"]["name"](48.85,2.33,48.87,2.37);',
    );
  });

  it("uses regex match for cuisine attribute", () => {
    const query = buildCategoryWithAttributesQuery(
      [{ key: "amenity", value: "cafe" }],
      { cuisine: "italian" },
      bbox,
    );
    expect(query).toContain('["cuisine"~"italian"]');
  });

  it("omits attribute predicates when attributes is empty", () => {
    const query = buildCategoryWithAttributesQuery([{ key: "amenity", value: "cafe" }], {}, bbox);
    expect(query).toContain('nwr["amenity"="cafe"]["name"](48.85,2.33,48.87,2.37);');
  });

  it("escapes double-quote in exact-match attribute values so the QL is not broken", () => {
    const query = buildCategoryWithAttributesQuery(
      [{ key: "amenity", value: "cafe" }],
      { wheelchair: 'ye"s' },
      bbox,
    );
    expect(query).not.toMatch(/"ye"s"/);
    expect(query).toContain('["wheelchair"="ye\\"s"]');
  });

  it("escapes regex metacharacters in cuisine values", () => {
    const query = buildCategoryWithAttributesQuery(
      [{ key: "amenity", value: "restaurant" }],
      { cuisine: "italian.fusion" },
      bbox,
    );
    expect(query).toContain(String.raw`["cuisine"~"italian\\.fusion"]`);
  });

  it("finds a further value within a list, for tags that hold lists", () => {
    const query = buildCategoryWithAttributesQuery(
      [{ key: "amenity", value: "doctors" }],
      { "healthcare:speciality": "cardiology", wheelchair: "yes" },
      bbox,
    );
    expect(query).toContain(
      'nwr["amenity"="doctors"]["healthcare:speciality"~"(^|;) *cardiology *(;|$)"]["wheelchair"="yes"]',
    );
  });
});

describe("query length", () => {
  const dispatch = vi.fn().mockResolvedValue({ elements: [] });
  const facets = { cuisine: "italian", outdoor_seating: "yes", takeaway: "yes", wheelchair: "yes" };

  it.each([
    ["text", () => searchByText("a".repeat(3_000), bbox, undefined, dispatch)],
    [
      "tags",
      () =>
        searchByCategoryWithAttributes(
          [{ key: "amenity", value: "cafe" }],
          { name: "a".repeat(16_000) },
          bbox,
          undefined,
          dispatch,
        ),
    ],
  ])("refuses %s that would compile to a huge query", async (_, search) => {
    await expect(search()).rejects.toMatchObject({ statusCode: 400 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("accepts the longest built-in query with facets", async () => {
    const area = { south: 48.123456789012, west: -122.12345678901, north: 48.9, east: -121.9 };
    // Only the compiled length controls admission. Send the worst case
    // through the real search path and verify which query reached dispatch.
    const [longest] = Object.values(CATEGORY_FILTERS)
      .map((filters) => ({
        filters,
        query: buildCategoryWithAttributesQuery(filters, facets, area),
      }))
      .sort((a, b) => b.query.length - a.query.length);
    if (!longest) throw new Error("Missing built-in category filters");
    const send = vi.fn().mockResolvedValue({ elements: [] });
    await expect(
      searchByCategoryWithAttributes(longest.filters, facets, area, undefined, send),
    ).resolves.toMatchObject({ results: [] });
    expect(send).toHaveBeenCalledWith(longest.query, expect.objectContaining({ area }));
  });
});

describe("escapeOverpassRegex (shared, strict escaper)", () => {
  it("escapes pipe so a user-supplied value with | becomes a literal match, not alternation", () => {
    expect(escapeOverpassRegex("yes|only")).toBe(String.raw`yes\\|only`);
  });

  it("escapes other metacharacters", () => {
    expect(escapeOverpassRegex("a.b*c+d?")).toBe(String.raw`a\\.b\\*c\\+d\\?`);
    expect(escapeOverpassRegex('say "hi"')).toBe(String.raw`say \"hi\"`);
  });

  it("leaves a pattern that matches the text once Overpass has decoded the string", () => {
    const text = String.raw`Café (am Tor) "C++" \ [A|B] {1}^$?.*`;
    const decoded = escapeOverpassRegex(text).replace(/\\(.)/g, "$1");
    expect(text.replace(new RegExp(decoded), "")).toBe("");
  });
});

describe("mapOverpassElements positions", () => {
  it("places ways and relations at their center and leaves out what has none", () => {
    const center = { lat: 52.51, lon: 13.35 };
    const results = mapOverpassElements([
      { type: "way", id: 1, center, tags: { leisure: "park", name: "Wiesenpark" } },
      { type: "relation", id: 2, center, tags: { leisure: "park", name: "Großer Tiergarten" } },
      { type: "relation", id: 3, tags: { leisure: "park", name: "Nowhere" } },
    ]);
    expect(results).toMatchObject([
      { id: "osm:way/1", name: "Wiesenpark", coordinates: [13.35, 52.51] },
      { id: "osm:relation/2", name: "Großer Tiergarten", coordinates: [13.35, 52.51] },
    ]);
  });
});

describe("mapOverpassElements names", () => {
  const node = (id: number, tags: Record<string, string>) =>
    ({ type: "node", id, lat: 48.7, lon: 9.1, tags }) as const;

  it.each([
    [{ amenity: "charging_station", brand: "EnBW", operator: "EnBW AG", network: "x" }, "EnBW"],
    [{ amenity: "charging_station", operator: "Stadtwerke", network: "Ladenetz" }, "Stadtwerke"],
    [{ amenity: "charging_station", network: "Ladenetz" }, "Ladenetz"],
    [{ amenity: "charging_station", name: "Parkhaus Mitte", brand: "EnBW" }, "Parkhaus Mitte"],
    [{ amenity: "fuel", brand: "Aral", operator: "BP" }, "Aral"],
    [{ amenity: "fuel", operator: "Raiffeisen" }, "Raiffeisen"],
    [{ amenity: "fuel", network: "Ladenetz" }, ""],
    [{ amenity: "charging_station" }, ""],
    [{ amenity: "atm", brand: "Euronet", operator: "Euronet Worldwide" }, "Euronet"],
    [{ amenity: "atm", operator: "Berliner Sparkasse" }, "Berliner Sparkasse"],
    [{ amenity: "atm", network: "Cash Group" }, ""],
    [{ amenity: "parcel_locker", brand: "DHL Packstation", ref: "208" }, "DHL Packstation"],
    [{ amenity: "bicycle_rental", network: "nextbike Berlin" }, "nextbike Berlin"],
    [{ amenity: "car_sharing", operator: "Cambio" }, "Cambio"],
    [{ amenity: "cafe", brand: "Starbucks" }, "Starbucks"],
    [{ amenity: "drinking_water" }, ""],
    [{ amenity: "drinking_water", name: "Georgsbrunnen" }, "Georgsbrunnen"],
  ])("names %o as '%s'", (tags, name) => {
    expect(mapOverpassElements([node(1, tags)])).toMatchObject([{ name }]);
  });

  it("leaves out private places without a name, unless they can save a life", () => {
    const places = mapOverpassElements([
      node(1, { amenity: "toilets", access: "private" }),
      node(2, { amenity: "parking", access: "no" }),
      node(3, { amenity: "toilets", access: "customers" }),
      node(4, { amenity: "parking", access: "private", name: "Werkstor" }),
      node(5, { emergency: "defibrillator", access: "private" }),
      node(6, { amenity: "charging_station", access: "private", operator: "Tesla" }),
      node(7, { amenity: "clinic", access: "private", emergency: "no" }),
    ]);
    expect(places.map(({ id }) => id)).toEqual(["osm:node/3", "osm:node/4", "osm:node/5"]);
  });

  it("takes the kind of a place before the building it is in", () => {
    const [terminal] = mapOverpassElements([node(1, { building: "yes", aeroway: "terminal" })]);
    expect(terminal).toMatchObject({ category: "terminal", osmTags: { aeroway: "terminal" } });
    const [turbine] = mapOverpassElements([node(1, { building: "yes", power: "generator" })]);
    expect(turbine).toMatchObject({ category: "generator", osmTags: { power: "generator" } });
  });

  it("gives each search result detached contributors and provenance arrays", async () => {
    const dispatch = vi.fn().mockResolvedValue({
      elements: [
        node(1, { amenity: "cafe", name: "First" }),
        { type: "node", id: 2, lat: 48.71, lon: 9.11 },
      ],
      contributors: [
        { sourceId: "overpass", name: "Overpass API" },
        { sourceId: "openstreetmap", name: "OpenStreetMap" },
      ],
    });
    const outcome = await overpassPoiSearch("q", undefined, undefined, dispatch);
    expect(outcome.results).toHaveLength(2);
    const [first, second] = outcome.results;
    expect(first?.contributors).not.toBe(second?.contributors);
    expect(first?.provenance).not.toBe(second?.provenance);
    (first?.contributors as { sourceId: string; name: string }[] | undefined)?.push({
      sourceId: "extra",
      name: "Extra",
    });
    expect(second?.contributors).toHaveLength(2);
    if (first?.provenance?.[0]) first.provenance[0].dataset = "Changed";
    expect(second?.provenance?.[0]?.dataset).toBe("OpenStreetMap");
    expect(second?.addressComponents).toEqual({});
    expect(second?.phone).toBeUndefined();
    expect(second?.website).toBeUndefined();
  });
});
