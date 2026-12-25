import { mergeAutocompleteSuggestions } from "@openmapx/core/search/searchSuggestion";
import { fetchFixtureHttpClient } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNominatimService } from "./provider.js";

let mockFetch: ReturnType<typeof vi.fn>;

function mockOk(data: unknown) {
  return Response.json(data);
}

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Nominatim geocoding provider", () => {
  it("maps geocode results with canonical osm ids, type and rawCategory", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 1,
          osm_type: "node",
          osm_id: 240095639,
          lat: "50.9430759",
          lon: "6.9582814",
          display_name: "Köln Hauptbahnhof, Köln, Germany",
          name: "Köln Hauptbahnhof",
          category: "railway",
          type: "station",
          importance: 0.62,
        },
        {
          place_id: 2,
          osm_type: "way",
          osm_id: 12345,
          lat: "50.94",
          lon: "6.95",
          display_name: "Domkloster, Köln, Germany",
          category: "highway",
          type: "residential",
          importance: 0.3,
        },
        {
          place_id: 3,
          osm_type: "relation",
          osm_id: 62578,
          lat: "50.93",
          lon: "6.96",
          display_name: "Köln, Germany",
          category: "boundary",
          type: "administrative",
          importance: 0.7,
          boundingbox: ["50.8304427", "51.0849743", "6.7725303", "7.1620628"],
        },
      ]),
    );

    const results = await nominatimService.geocode("Köln Hbf", "de");

    expect(results).toEqual([
      {
        sourceIds: ["nominatim"],
        id: "osm:node/240095639",
        addressEvidence: {
          components: {},
          source: "geocoding-nominatim",
          method: "provider-address",
          recordId: "osm:node/240095639",
        },
        label: "Köln Hauptbahnhof, Köln, Germany",
        coordinates: [6.9582814, 50.9430759],
        type: "poi",
        confidence: 0.62,
        rawCategory: "railway/station",
      },
      {
        sourceIds: ["nominatim"],
        id: "osm:way/12345",
        addressEvidence: {
          components: {},
          source: "geocoding-nominatim",
          method: "provider-address",
          recordId: "osm:way/12345",
        },
        label: "Domkloster, Köln, Germany",
        coordinates: [6.95, 50.94],
        type: "street",
        confidence: 0.3,
        rawCategory: "highway/residential",
      },
      {
        sourceIds: ["nominatim"],
        id: "osm:relation/62578",
        addressEvidence: {
          components: {},
          source: "geocoding-nominatim",
          method: "provider-address",
          recordId: "osm:relation/62578",
        },
        label: "Köln, Germany",
        coordinates: [6.96, 50.93],
        boundingBox: [6.7725303, 50.8304427, 7.1620628, 51.0849743],
        type: "region",
        confidence: 0.7,
        rawCategory: "boundary/administrative",
      },
    ]);
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/search");
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("format=jsonv2");
  });

  it("preserves only known structured address strings as provider evidence", async () => {
    mockFetch.mockImplementation(async () =>
      mockOk([
        {
          place_id: 1,
          osm_type: "way",
          osm_id: 123,
          lat: "52.5",
          lon: "13.4",
          display_name: "Cafe 99, Wrong road 88",
          name: "Cafe 99",
          category: "amenity",
          type: "cafe",
          importance: 0.5,
          address: {
            house_number: " 20a ",
            road: " Main road ",
            house: "Building",
            place: "Square",
            full: "Main road 20a",
            city: "Berlin",
            town: "Town",
            village: "Village",
            municipality: "Municipality",
            county: "County",
            state: "State",
            postcode: "10179",
            country: "Germany",
            country_code: "de",
            unknown: "Discard",
            amenity: "Cafe 99",
          },
        },
      ]),
    );
    for (const result of [
      ...(await nominatimService.geocode("Cafe")),
      ...(await nominatimService.autocomplete("Cafe")),
    ]) {
      expect(result.addressEvidence).toEqual({
        components: {
          house_number: "20a",
          road: "Main road",
          house: "Building",
          place: "Square",
          full: "Main road 20a",
          city: "Berlin",
          town: "Town",
          village: "Village",
          municipality: "Municipality",
          county: "County",
          state: "State",
          postcode: "10179",
          country: "Germany",
          country_code: "de",
        },
        source: "geocoding-nominatim",
        method: "provider-address",
        recordId: "osm:way/123",
      });
    }
  });

  it("does not infer house numbers from labels or retain malformed structured components", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 1,
          osm_type: "way",
          osm_id: 123,
          lat: "52.5",
          lon: "13.4",
          display_name: "Cafe, Main road 88, Berlin",
          category: "amenity",
          type: "cafe",
          importance: 0.5,
          address: {
            road: "Main road",
            house_number: 88,
            city: " ",
            postcode: null,
            country_code: "de",
          },
        },
      ]),
    );
    const [result] = await nominatimService.geocode("Cafe");
    expect(result?.addressEvidence).toEqual({
      components: { road: "Main road", country_code: "de" },
      source: "geocoding-nominatim",
      method: "provider-address",
      recordId: "osm:way/123",
    });
  });

  it("classifies amenity/shop/tourism/leisure as poi", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 9,
          osm_type: "node",
          osm_id: 7,
          lat: "0",
          lon: "0",
          display_name: "A Cafe",
          name: "A Cafe",
          category: "amenity",
          type: "cafe",
          importance: 0.1,
        },
      ]),
    );

    const [result] = await nominatimService.geocode("cafe");
    expect(result?.type).toBe("poi");
  });

  it("ranks a city mapped as its boundary as the city, with Nominatim's importance", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 1,
          osm_type: "relation",
          osm_id: 62578,
          lat: "50.94",
          lon: "6.96",
          display_name: "Köln, Nordrhein-Westfalen, Deutschland",
          name: "Köln",
          category: "boundary",
          type: "administrative",
          addresstype: "city",
          importance: 0.76,
        },
      ]),
    );

    const [result] = await nominatimService.autocomplete("köln");

    expect(result).toMatchObject({
      type: "region",
      rawCategory: "place/city",
      importance: 0.76,
    });
  });

  it("derives a street line for unnamed address features in autocomplete", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 4,
          osm_type: "way",
          osm_id: 999,
          lat: "51.96",
          lon: "7.62",
          display_name:
            "40, Kinderhauser Straße, Kreuzviertel, Münster, North Rhine-Westphalia, 48149, Germany",
          category: "place",
          type: "house",
          importance: 0.2,
          address: {
            road: "Kinderhauser Straße",
            house_number: "40",
            suburb: "Kreuzviertel",
            city: "Münster",
            state: "North Rhine-Westphalia",
            postcode: "48149",
            country: "Germany",
            country_code: "de",
          },
        },
      ]),
    );

    const [result] = await nominatimService.autocomplete("Kinderhauser");

    expect(result?.id).toBe("osm:way/999");
    expect(result?.type).toBe("address");
    expect(result?.sublabel).toBe("Kinderhauser Straße 40, Kreuzviertel, 48149 Münster, Germany");
    // formatStreetLine renders the DE house-number-after-street order rather
    // than the bare "40" that display_name.split(",")[0] would yield.
    expect(result?.label).toBe("Kinderhauser Straße 40");
    expect(result?.rawCategory).toBe("place/house");
  });

  it.each([
    [
      "a named building on a square",
      {
        name: "Berolinahaus",
        display_name: "Berolinahaus, 1, Alexanderplatz, Mitte, Berlin, 10178, Germany",
        address: {
          building: "Berolinahaus",
          house_number: "1",
          square: "Alexanderplatz",
          suburb: "Mitte",
          city: "Berlin",
          postcode: "10178",
          country: "Germany",
          country_code: "de",
        },
      },
      "Berolinahaus",
      "Berolinahaus, Alexanderplatz 1, Mitte, 10178 Berlin, Germany",
    ],
    [
      "a house on a square",
      {
        display_name: "2, Pariser Platz, Berlin, 10117, Germany",
        address: {
          house_number: "2",
          square: "Pariser Platz",
          city: "Berlin",
          postcode: "10117",
          country: "Germany",
          country_code: "de",
        },
      },
      "Pariser Platz 2",
      "Pariser Platz 2, 10117 Berlin, Germany",
    ],
    [
      "a house with a name of its own",
      {
        display_name: "Rose Cottage, Church Lane, Old Town, York, United Kingdom",
        address: {
          house: "Rose Cottage",
          road: "Church Lane",
          neighbourhood: "Old Town",
          city: "York",
          country: "United Kingdom",
          country_code: "gb",
        },
      },
      "Rose Cottage",
      "Rose Cottage, Church Lane, Old Town, York, United Kingdom",
    ],
  ])("titles %s and says where it is", async (_, record, label, sublabel) => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 6,
          osm_type: "way",
          osm_id: 6,
          lat: "52.52",
          lon: "13.41",
          category: "building",
          type: "yes",
          importance: 0.2,
          ...record,
        },
      ]),
    );
    const [result] = await nominatimService.autocomplete("query");
    expect(result).toMatchObject({ label, sublabel });
  });

  it("prefers the POI name as the autocomplete label when present", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([
        {
          place_id: 5,
          osm_type: "node",
          osm_id: 1,
          lat: "50.94",
          lon: "6.95",
          display_name: "Köln Hauptbahnhof, Köln, Germany",
          name: "Köln Hauptbahnhof",
          category: "railway",
          type: "station",
          importance: 0.6,
        },
      ]),
    );

    const [result] = await nominatimService.autocomplete("Köln");
    expect(result?.label).toBe("Köln Hauptbahnhof");
    expect(result?.sublabel).toBe("Köln Hauptbahnhof, Köln, Germany");
  });

  it("biases autocomplete with an unbounded viewbox sized from the zoom", async () => {
    mockFetch.mockImplementation(async () => mockOk([]));

    await nominatimService.autocomplete("coffee", "de", { proximity: [0, 0], zoom: 10 });
    await nominatimService.autocomplete("coffee", "de", { proximity: [0, 0] });
    await nominatimService.autocomplete("coffee", "de");

    const zoomed = new URL(String(mockFetch.mock.calls[0]?.[0])).searchParams;
    // 360 / 2^10 = 0.3515625 degrees each side at the equator.
    expect(zoomed.get("viewbox")).toBe("-0.3515625,-0.3515625,0.3515625,0.3515625");
    expect(zoomed.has("bounded")).toBe(false);

    const defaultZoom = new URL(String(mockFetch.mock.calls[1]?.[0])).searchParams;
    expect(defaultZoom.get("viewbox")).toBe("-0.087890625,-0.087890625,0.087890625,0.087890625");

    const unbiased = new URL(String(mockFetch.mock.calls[2]?.[0])).searchParams;
    expect(unbiased.has("viewbox")).toBe(false);
  });

  it("builds a reverse-geocode address from the matched feature", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        osm_type: "node",
        osm_id: 123,
        display_name: "1, Bahnhofsvorplatz, Köln, North Rhine-Westphalia, Germany",
        address: {
          house_number: "1",
          road: "Bahnhofsvorplatz",
          city: "Köln",
          state: "North Rhine-Westphalia",
          postcode: "50667",
          country: "Germany",
          country_code: "de",
        },
      }),
    );

    const result = await nominatimService.reverseGeocode(50.9404, 6.9606);

    expect(result).not.toBeNull();
    expect(result?.address).toContain("Bahnhofsvorplatz");
    expect(result?.address).toContain("Köln");
    expect(result?.city).toBe("Köln, North Rhine-Westphalia");
    expect(result?.addressEvidence).toEqual({
      components: {
        house_number: "1",
        road: "Bahnhofsvorplatz",
        city: "Köln",
        state: "North Rhine-Westphalia",
        postcode: "50667",
        country: "Germany",
        country_code: "de",
      },
      source: "geocoding-nominatim",
      method: "reverse",
      recordId: "osm:node/123",
    });
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/reverse");
  });

  it("formats available full addresses without borrowing numbers from the reverse label", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        osm_type: "way",
        osm_id: 123,
        display_name: "Cafe, Wrong road 88",
        address: { full: "Address without a number" },
      }),
    );
    const result = await nominatimService.reverseGeocode(52.5, 13.4);
    expect(result?.address).toBe("Address without a number");
    expect(result?.addressEvidence).toEqual({
      components: { full: "Address without a number" },
      source: "geocoding-nominatim",
      method: "reverse",
      recordId: "osm:way/123",
    });
  });

  it("returns null reverse-geocode when the response carries an error", async () => {
    mockFetch.mockResolvedValueOnce(mockOk({ error: "Unable to geocode", display_name: "" }));
    expect(await nominatimService.reverseGeocode(0, 0)).toBeNull();
  });

  it("propagates a failed reverse request to the provider chain", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    await expect(nominatimService.reverseGeocode(0, 0)).rejects.toMatchObject({ status: 500 });
  });
});

describe("Nominatim results that cannot be shown", () => {
  const result = (id: number, lat: string, lon: string, display_name = `Place ${id}`) => ({
    place_id: id,
    osm_type: "node",
    osm_id: id,
    lat,
    lon,
    display_name,
    category: "amenity",
    type: "cafe",
    importance: 0.5,
  });

  it("drops a result without coordinates or name, and rejects an answer with none left", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk([result(1, "52.5", "13.4"), result(2, "", "13.4"), result(3, "52.5", "13.4", "")]),
    );
    const results = await nominatimService.geocode("cafe");
    expect(results.map((r) => r.coordinates)).toEqual([[13.4, 52.5]]);

    mockFetch.mockResolvedValueOnce(mockOk([result(4, "91", "13.4")]));
    await expect(nominatimService.geocode("cafe")).rejects.toThrow(/no usable records/);
  });
});

const nominatimService = createNominatimService(
  fetchFixtureHttpClient((url, init) => fetch(url, init)),
  "https://nominatim.test",
);

it("requires a primary address record and keeps both shops at Ερμού 10 distinct", async () => {
  // Synthetic Nominatim responses. The archived autocomplete fixture contains
  // only names and display text, so it remains a miss in the fixed replay.
  const base = {
    osm_type: "node",
    lat: "37.97595",
    lon: "23.7327",
    address: { road: "Ερμού", house_number: "10", country_code: "gr" },
    category: "shop",
  };
  const shops = [
    {
      ...base,
      osm_id: 1,
      name: "The Body Shop",
      type: "cosmetics",
      display_name: "The Body Shop, 10, Ερμού",
    },
    {
      ...base,
      osm_id: 2,
      name: "Xaris Kazakos",
      type: "shoes",
      display_name: "Xaris Kazakos, 10, Ερμού",
    },
  ];
  const building = {
    ...base,
    osm_type: "way",
    osm_id: 3,
    category: "building",
    type: "yes",
    addresstype: "house",
    display_name: "10, Ερμού",
  };
  const context = {
    query: "ερμού 10",
    proximity: [23.7275, 37.9838] as [number, number],
    zoom: 14,
  };
  const replay = async (rows: unknown[]) => {
    mockFetch.mockResolvedValueOnce(mockOk(rows));
    return mergeAutocompleteSuggestions(
      await nominatimService.autocomplete(context.query, "el"),
      context,
    );
  };
  const without = await replay(shops);
  expect(without.map((r) => r.type)).toEqual(["poi", "poi"]);
  const withAddress = await replay([...shops, building]);
  expect(withAddress).toHaveLength(3);
  expect(withAddress[0]).toMatchObject({
    id: "osm:way/3",
    type: "address",
    label: expect.stringMatching(/Ερμού/),
    addressEvidence: {
      source: "geocoding-nominatim",
      recordId: "osm:way/3",
      method: "provider-address",
      components: { road: "Ερμού", house_number: "10" },
    },
  });
  expect(withAddress[0]).not.toHaveProperty("routingEntrance");
  expect(withAddress.slice(1).map((row) => [row.id, row.label])).toEqual(
    expect.arrayContaining([
      ["osm:node/1", "The Body Shop"],
      ["osm:node/2", "Xaris Kazakos"],
    ]),
  );
  expect((await replay([{ ...building, address: undefined }]))[0]?.type).not.toBe("address");
});
