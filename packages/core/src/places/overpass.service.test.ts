import { assert, beforeEach, describe, expect, it, vi } from "vitest";

const mockOverpassQuery = vi.hoisted(() => vi.fn());
vi.mock("./overpass", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./overpass")>()),
  overpassQuery: mockOverpassQuery,
}));

const { operatorName, searchByOsmTags } = await import("./overpass.service");

const bbox = { south: 52.5, west: 13.4, north: 52.6, east: 13.5 };

function sentQuery(): string {
  const query: unknown = mockOverpassQuery.mock.calls[0]?.[0];
  assert(typeof query === "string", "overpassQuery was not called with a query");
  return query;
}

describe("searchByOsmTags", () => {
  beforeEach(() => {
    mockOverpassQuery.mockReset();
    mockOverpassQuery.mockResolvedValue({ elements: [] });
  });

  it("ANDs multi-tag preset tag-sets onto a single element selector", async () => {
    await searchByOsmTags({ waterway: "stream", intermittent: "yes" }, bbox);
    const query = sentQuery();
    expect(query).toContain('nwr["waterway"="stream"]["intermittent"="yes"](');
    // Must NOT split into separate union members (which would be OR)
    expect(query).not.toMatch(/\["waterway"="stream"\]\(/);
  });

  it("renders wildcard '*' as a key-existence predicate, not literal equality", async () => {
    await searchByOsmTags({ shop: "*" }, bbox);
    const query = sentQuery();
    expect(query).toContain('nwr["shop"]["name"](');
    expect(query).not.toContain('"shop"="*"');
  });

  it("finds a value within a list, for tags that hold lists", async () => {
    await searchByOsmTags({ amenity: "restaurant", cuisine: "pizza" }, bbox);
    const condition = /\["amenity"="restaurant"\]\["cuisine"~"(.*)"\]\(/.exec(sentQuery())?.[1];
    assert(condition, "the cuisine is not matched by a pattern");
    const pattern = new RegExp(condition);
    for (const cuisine of ["pizza", "italian;pizza", "pizza;pasta", "italian; pizza ;kebab"])
      expect(cuisine).toMatch(pattern);
    for (const cuisine of ["italian_pizza", "pizza_slice", "italian;pizzeria", "italian"])
      expect(cuisine).not.toMatch(pattern);
  });

  it("asks nothing for an empty tag-set, which would otherwise match every element in the area", async () => {
    await expect(searchByOsmTags({}, bbox)).resolves.toEqual({ results: [], truncated: false });
    expect(mockOverpassQuery).not.toHaveBeenCalled();
  });

  it("includes the bbox in every selector", async () => {
    await searchByOsmTags({ amenity: "fuel" }, bbox);
    const query = sentQuery();
    expect(query).toContain("(52.5,13.4,52.6,13.5)");
  });

  it("carries place photo identity tags but not unbounded image sequences", async () => {
    mockOverpassQuery.mockResolvedValue({
      elements: [
        {
          type: "node",
          id: 7,
          lat: 52.5,
          lon: 13.4,
          tags: {
            name: "Museum",
            tourism: "museum",
            image: "File:Museum.jpg",
            "image:0": "File:Front.jpg",
            "image:1": "File:Back.jpg",
            "image:2": "File:Unbounded.jpg",
            wikimedia_commons: "Category:Museum",
            wikidata: "Q123",
            wikipedia: "de:Museum",
            "brand:wikidata": "Q999",
          },
        },
      ],
    });

    const result = await searchByOsmTags({ tourism: "museum" }, bbox);
    expect(result.results[0]?.osmTags).toMatchObject({
      image: "File:Museum.jpg",
      "image:0": "File:Front.jpg",
      "image:1": "File:Back.jpg",
      wikimedia_commons: "Category:Museum",
      wikidata: "Q123",
      wikipedia: "de:Museum",
    });
    expect(result.results[0]?.osmTags).not.toHaveProperty("image:2");
  });

  it("carries the access, fee and space type a parking suggestion is judged by", async () => {
    mockOverpassQuery.mockResolvedValue({
      elements: [
        {
          type: "node",
          id: 8,
          lat: 52.5,
          lon: 13.4,
          tags: {
            name: "Bay",
            amenity: "parking_space",
            access: "private",
            fee: "no",
            parking_space: "disabled",
          },
        },
      ],
    });

    const result = await searchByOsmTags({ amenity: "parking_space" }, bbox);
    expect(result.results[0]?.osmTags).toEqual({
      amenity: "parking_space",
      access: "private",
      fee: "no",
      parking_space: "disabled",
    });
  });

  it("carries whether recycling is a centre or a container", async () => {
    const tags = { amenity: "recycling", recycling_type: "container" };
    mockOverpassQuery.mockResolvedValue({
      elements: [{ type: "node", id: 10, lat: 52.5, lon: 13.4, tags }],
    });

    const result = await searchByOsmTags({ amenity: "recycling" }, bbox);
    expect(result.results[0]?.osmTags).toEqual(tags);
  });

  it("carries the plugs of a charging station and no other tag of them", async () => {
    mockOverpassQuery.mockResolvedValue({
      elements: [
        {
          type: "node",
          id: 9,
          lat: 52.5,
          lon: 13.4,
          tags: {
            amenity: "charging_station",
            operator: "Stadtwerke",
            "socket:type2": "2",
            "socket:type2:output": "22 kW",
            "socket:type2:current": "32",
            "socket:chademo": "no",
          },
        },
      ],
    });

    const result = await searchByOsmTags({ amenity: "charging_station" }, bbox);
    expect(result.results[0]?.osmTags).toEqual({
      amenity: "charging_station",
      operator: "Stadtwerke",
      "socket:type2": "2",
      "socket:type2:output": "22 kW",
    });
  });
});

it("uses the default brand for an inherited property name as amenity", () => {
  expect(operatorName({ amenity: "__proto__", brand: "Cafe" })).toBe("Cafe");
});
