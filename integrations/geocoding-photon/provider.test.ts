import { mergeAutocompleteSuggestions } from "@openmapx/core";
import {
  createMockIntegrationContext,
  fetchFixtureHttpClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup } from "./index.js";

const requiredServices = { photon: "https://photon.test" };
const photonService = registered(requiredServices);
function setPhotonUrl(url: string) {
  requiredServices.photon = url;
}

let mockFetch: ReturnType<typeof vi.fn>;

function requiredAutocomplete(query: string) {
  if (!photonService.autocomplete) throw new Error("Photon autocomplete method missing");
  return photonService.autocomplete(query);
}

function mockOk(data: unknown) {
  return Response.json(data);
}

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
  setPhotonUrl("https://photon.test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["https://photon.komoot.io", "https://photon.komoot.io."])(
  "never queries the demo at %s",
  async (url) => {
    setPhotonUrl(url);
    await expect(photonService.reverseGeocode(52, 13)).rejects.toThrow("unavailable");
    expect(mockFetch).not.toHaveBeenCalled();
  },
);

describe("Photon geocoding provider", () => {
  it("expands single-char osm types into canonical osm ids and maps type", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [6.9582814, 50.9430759] },
            properties: {
              osm_id: 240095639,
              osm_type: "N",
              osm_key: "railway",
              osm_value: "station",
              name: "Köln Hauptbahnhof",
              city: "Köln",
              country: "Germany",
            },
          },
          {
            geometry: { coordinates: [7.62, 51.96] },
            properties: {
              osm_id: 999,
              osm_type: "W",
              osm_key: "highway",
              osm_value: "residential",
              street: "Kinderhauser Straße",
              city: "Münster",
              country: "Germany",
            },
          },
          {
            geometry: { coordinates: [6.95, 50.93] },
            properties: {
              osm_id: 62578,
              osm_type: "R",
              osm_key: "boundary",
              osm_value: "administrative",
              name: "Köln",
              country: "Germany",
            },
          },
        ],
      }),
    );

    const results = await photonService.geocode("Köln", "de");

    expect(results).toEqual([
      {
        id: "osm:node/240095639",
        label: "Köln Hauptbahnhof, Köln, Germany",
        localities: ["Köln"],
        coordinates: [6.9582814, 50.9430759],
        type: "poi",
        confidence: 1,
        rawCategory: "railway/station",
        sourceIds: ["photon"],
      },
      {
        id: "osm:way/999",
        label: "Kinderhauser Straße, Münster, Germany",
        localities: ["Münster"],
        coordinates: [7.62, 51.96],
        type: "street",
        confidence: 1,
        rawCategory: "highway/residential",
        sourceIds: ["photon"],
      },
      {
        id: "osm:relation/62578",
        label: "Köln, Germany",
        coordinates: [6.95, 50.93],
        type: "region",
        confidence: 1,
        rawCategory: "boundary/administrative",
        sourceIds: ["photon"],
      },
    ]);
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/api");
  });

  it("keeps a named building apart from the address of an unnamed one", async () => {
    const building = (osm_id: number, name?: string) => ({
      geometry: { coordinates: [13.3777, 52.51627] },
      properties: {
        osm_id,
        osm_type: "W",
        osm_key: "building",
        osm_value: "gate",
        name,
        street: "Pariser Platz",
        housenumber: "1",
        city: "Berlin",
      },
    });
    mockFetch.mockResolvedValueOnce(
      mockOk({ features: [building(1, "Brandenburger Tor"), building(2)] }),
    );
    const results = await photonService.geocode("Pariser Platz 1", "de");
    expect(results.map(({ type, label }) => [type, label])).toEqual([
      ["poi", "Brandenburger Tor, Pariser Platz 1, Berlin"],
      ["address", "Pariser Platz 1, Berlin"],
    ]);
  });

  it("keeps stops and service areas apart from streets", async () => {
    const highway = (osm_id: number, osm_value: string) => ({
      geometry: { coordinates: [13.4, 52.52] },
      properties: { osm_id, osm_type: "N", osm_key: "highway", osm_value, name: osm_value },
    });
    mockFetch.mockResolvedValueOnce(
      mockOk({ features: [highway(1, "bus_stop"), highway(2, "services"), highway(3, "primary")] }),
    );
    const results = await photonService.geocode("stop", "en");
    expect(results.map(({ type }) => type)).toEqual(["poi", "poi", "street"]);
  });

  it("gives the extent of a place mapped as an area", async () => {
    const feature = (osm_type: string, name: string, extent?: number[]) => ({
      geometry: { coordinates: [2.9, 39.6] },
      properties: { osm_id: 1, osm_type, osm_key: "place", osm_value: "island", name, extent },
    });
    const features = [
      feature("R", "Mallorca", [2.3447252, 39.9625085, 3.4787522, 39.2643359]),
      feature("N", "Cabrera"),
      // Both sides of the 180th meridian, so the extent goes around the world.
      feature("R", "Taveuni", [-180, -16.7, 180, -17]),
    ];
    mockFetch.mockImplementation(async () => mockOk({ features }));

    const expected = [[2.3447252, 39.2643359, 3.4787522, 39.9625085], undefined, undefined];
    const found = await photonService.geocode("island");
    expect(found.map((result) => result.boundingBox)).toEqual(expected);
    const suggested = await photonService.autocomplete("island");
    expect(suggested.map((result) => result.boundingBox)).toEqual(expected);
  });

  it("builds a label with house number after street and falls back when empty", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [7.62, 51.96] },
            properties: {
              osm_id: 1,
              osm_type: "N",
              osm_key: "place",
              osm_value: "house",
              street: "Kinderhauser Straße",
              housenumber: "40",
              city: "Münster",
              country: "Germany",
            },
          },
          {
            geometry: { coordinates: [0, 0] },
            properties: {
              osm_id: 2,
              osm_type: "N",
              osm_key: "amenity",
              osm_value: "bench",
            },
          },
        ],
      }),
    );

    const results = await photonService.geocode("test");
    expect(results[0]?.label).toBe("Kinderhauser Straße 40, Münster, Germany");
    expect(results[0]?.type).toBe("address");
    expect(results[1]?.label).toBe("Unknown location");
  });

  it("sets autocomplete sublabel only when the short name differs from the full label", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [6.95, 50.94] },
            properties: {
              osm_id: 5,
              osm_type: "N",
              osm_key: "railway",
              osm_value: "station",
              name: "Köln Hauptbahnhof",
              city: "Köln",
              country: "Germany",
            },
          },
          {
            geometry: { coordinates: [0, 0] },
            properties: {
              osm_id: 6,
              osm_type: "N",
              osm_key: "place",
              osm_value: "city",
              name: "Solo",
            },
          },
        ],
      }),
    );

    const results = await photonService.autocomplete("Köln");

    expect(results[0]).toMatchObject({
      id: "osm:node/5",
      label: "Köln Hauptbahnhof",
      sublabel: "Köln Hauptbahnhof, Köln, Germany",
      coordinates: [6.95, 50.94],
      type: "poi",
      rawCategory: "railway/station",
    });
    // short === full (name only, no city/country) -> sublabel omitted.
    expect(results[1]?.label).toBe("Solo");
    expect(results[1]?.sublabel).toBeUndefined();
  });

  const house = (id: number, coordinates: [number, number], properties: object) => ({
    geometry: { coordinates },
    properties: {
      osm_id: id,
      osm_type: "N",
      osm_key: "place",
      osm_value: "house",
      country: "Germany",
      countrycode: "DE",
      ...properties,
    },
  });
  const berlin = { city: "Berlin", state: "Berlin", street: "Hauptstraße", housenumber: "5" };

  it("says in which postcode, district and state a result is", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          house(1, [13.35, 52.48], { ...berlin, postcode: "10827", district: "Schöneberg" }),
          house(2, [6.92, 50.95], {
            name: "Café Central",
            osm_key: "amenity",
            osm_value: "cafe",
            district: "Ehrenfeld",
            postcode: "50823",
            city: "Köln",
            state: "North Rhine-Westphalia",
          }),
          house(3, [8.14, 49.35], {
            name: "Neustadt",
            osm_value: "town",
            state: "Rhineland-Palatinate",
          }),
          house(4, [-89.65, 39.8], {
            street: "Main Street",
            housenumber: "5",
            postcode: "62701",
            city: "Springfield",
            state: "Illinois",
            country: "United States",
            countrycode: "US",
          }),
          house(5, [13.38, 52.53], { name: "10115", osm_value: "postcode", postcode: "10115" }),
          house(6, [13.4, 52.5], { name: "Kreuzberg", district: "Kreuzberg", city: "Berlin" }),
        ],
      }),
    );

    const results = await photonService.geocode("test");
    expect(results.map((result) => result.label)).toEqual([
      "Hauptstraße 5, Schöneberg, 10827 Berlin, Germany",
      "Café Central, Ehrenfeld, 50823 Köln, Germany",
      // Without a postcode the state tells namesakes apart.
      "Neustadt, Rhineland-Palatinate, Germany",
      // The order is the one of the country, which here also names the state.
      "5 Main Street, Springfield, Illinois 62701, United States",
      "10115, Germany",
      "Kreuzberg, Berlin, Germany",
    ]);
  });

  it("titles an address by its street, with the rest below", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          house(1, [13.35, 52.48], { ...berlin, postcode: "10827", district: "Schöneberg" }),
        ],
      }),
    );
    expect((await requiredAutocomplete("hauptstr 5"))[0]).toMatchObject({
      label: "Hauptstraße 5",
      sublabel: "Hauptstraße 5, Schöneberg, 10827 Berlin, Germany",
    });
  });

  it.each(["Hauptstraße 5, 10827 Berlin", "hauptstr 5 schöneberg"])(
    "puts the address meant by “%s” before a namesake nearer the map",
    async (query) => {
      mockFetch.mockImplementation(async () =>
        mockOk({
          features: [
            house(1, [13.35, 52.48], { ...berlin, postcode: "10827", district: "Schöneberg" }),
            house(2, [13.41, 52.52], { ...berlin, postcode: "13158", district: "Rosenthal" }),
          ],
        }),
      );
      const rows = await requiredAutocomplete(query);
      const ranked = mergeAutocompleteSuggestions(rows, {
        query,
        proximity: [13.41, 52.52],
        zoom: 14,
      });
      expect(ranked[0]?.id).toBe("osm:node/1");
    },
  );

  const params = (call: number) => new URL(String(mockFetch.mock.calls[call]?.[0])).searchParams;
  const photonFeature = (osmId: number, name: string) => ({
    geometry: { coordinates: [13.4, 52.52] },
    properties: { osm_id: osmId, osm_type: "N", osm_key: "amenity", osm_value: "cafe", name },
  });

  it("asks once near the map and once wide, so both nearby and famous far places come back", async () => {
    mockFetch.mockImplementation(async () => mockOk({ features: [] }));

    await photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52], zoom: 20.7 });

    const local = params(0);
    expect(local.get("lat")).toBe("52.52");
    expect(local.get("lon")).toBe("13.4");
    expect(local.get("zoom")).toBe("14");
    expect(local.get("location_bias_scale")).toBe("0.2");
    const wide = params(1);
    expect(wide.get("lat")).toBe("52.52");
    expect(wide.get("zoom")).toBe("10");
    expect(wide.get("location_bias_scale")).toBe("0.5");
    expect(wide.get("limit")).toBe("10");
  });

  it("keeps a zoomed-out map's own radius and defaults the radius without a zoom", async () => {
    mockFetch.mockImplementation(async () => mockOk({ features: [] }));

    await photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52], zoom: 6.4 });
    await photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52] });

    expect([params(0).get("zoom"), params(1).get("zoom")]).toEqual(["6", "6"]);
    expect([params(2).get("zoom"), params(3).get("zoom")]).toEqual(["14", "10"]);
  });

  it("sends a single unbiased lookup without a location", async () => {
    mockFetch.mockImplementation(async () => mockOk({ features: [] }));

    await photonService.autocomplete("coffee", "de");

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(params(0).has("lat")).toBe(false);
    expect(params(0).has("zoom")).toBe(false);
  });

  it("merges both lookups without repeating a place, nearby answers first", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({ features: [photonFeature(1, "Near"), photonFeature(2, "Both")] }),
      )
      .mockResolvedValueOnce(
        mockOk({ features: [photonFeature(2, "Both"), photonFeature(3, "Far")] }),
      );

    const results = await photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52] });

    expect(results.map((result) => result.label)).toEqual(["Near", "Both", "Far"]);
  });

  it("records the native name an exonym answer was found by", async () => {
    mockFetch
      .mockResolvedValueOnce(mockOk({ features: [photonFeature(1, "Kölner Straße")] }))
      .mockResolvedValueOnce(mockOk({ features: [photonFeature(2, "Cologne")] }))
      .mockResolvedValueOnce(
        mockOk({ features: [photonFeature(2, "Köln"), photonFeature(4, "Kölsch Bar")] }),
      );

    const results = await photonService.autocomplete("köln", "en", { proximity: [13.4, 52.52] });

    expect(params(2).get("lang")).toBe("default");
    expect(params(2).get("zoom")).toBe("10");
    const cologne = results.find((result) => result.label === "Cologne");
    expect(cologne?.searchMatch).toEqual({ kind: "name", value: "Köln", normalized: "koln" });
    // Already carrying the words typed, a place needs no evidence.
    expect(results.find((result) => result.label === "Kölner Straße")?.searchMatch).toBeUndefined();
  });

  it("asks for native names only when some answer lacks the words typed", async () => {
    mockFetch.mockImplementation(async () => mockOk({ features: [photonFeature(1, "Café Köln")] }));
    await photonService.autocomplete("café", "en", { proximity: [13.4, 52.52] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe("postcodes", () => {
    const proximity = { proximity: [13.4, 52.52] as [number, number] };
    const berlin = { city: "Berlin", country: "Deutschland", countrycode: "DE" };
    // Photon derives most postcodes from addresses, without an OSM object.
    const area = {
      geometry: { coordinates: [13.38735, 52.51691] },
      properties: { osm_key: "place", osm_value: "postcode", name: "10117", ...berlin },
    };
    const theatre = {
      geometry: { coordinates: [13.38853, 52.52141] },
      properties: {
        osm_type: "W",
        osm_id: 5,
        osm_key: "amenity",
        osm_value: "theatre",
        name: "Berliner Ensemble",
        street: "Bertolt-Brecht-Platz",
        housenumber: "1",
        postcode: "10117",
        ...berlin,
      },
    };

    it("lists a postcode that is no OSM object beside other places", async () => {
      mockFetch.mockImplementation(async () => mockOk({ features: [area, theatre] }));
      expect(await photonService.autocomplete("10117", "de", proximity)).toMatchObject([
        { id: "coordinate:52.516910,13.387350", label: "10117", type: "region" },
        { id: "osm:way/5" },
      ]);
      expect(await photonService.geocode("10117", "de")).toMatchObject([
        { label: "10117, Berlin, Deutschland", localities: ["Berlin"] },
        { id: "osm:way/5" },
      ]);
    });

    it("asks for the area of a postcode typed with its town when places there hide it", async () => {
      mockFetch.mockImplementation(async (url: string) =>
        mockOk({ features: new URL(url).searchParams.has("osm_tag") ? [area] : [theatre] }),
      );
      const search = async (query: string) => {
        mockFetch.mockClear();
        const rows = await photonService.autocomplete(query, "default", proximity);
        return [rows.map((row) => row.label), mockFetch.mock.calls.length];
      };
      expect(await search("10117 berlin")).toEqual([["Berliner Ensemble", "10117"], 3]);
      expect(params(2).get("osm_tag")).toBe("place:postcode");
      // Neither the address of a house nor a town alone means the area.
      expect(await search("Bertolt-Brecht-Platz 1 10117")).toEqual([["Berliner Ensemble"], 2]);
      expect(await search("berlin")).toEqual([["Berliner Ensemble"], 2]);
    });

    it.each([null, 10117])("keeps the places when one has the postcode %s", async (postcode) => {
      const odd = {
        ...theatre,
        properties: { ...theatre.properties, osm_id: 6, name: "Volksbühne", postcode },
      };
      mockFetch.mockImplementation(async (url: string) =>
        mockOk({ features: new URL(url).searchParams.has("osm_tag") ? [area] : [odd, theatre] }),
      );
      const rows = await photonService.autocomplete("10117 berlin", "default", proximity);
      expect(rows.map((row) => row.label)).toEqual(["Volksbühne", "Berliner Ensemble", "10117"]);
    });

    it("keeps the places when the area cannot be had", async () => {
      mockFetch.mockImplementation(async (url: string) =>
        new URL(url).searchParams.has("osm_tag")
          ? new Response("", { status: 500 })
          : mockOk({ features: [{ geometry: theatre.geometry }, theatre] }),
      );
      const rows = await photonService.autocomplete("10117 berlin", "default", proximity);
      expect(rows.map((row) => row.label)).toEqual(["Berliner Ensemble"]);
    });
  });

  it("answers from one lookup when the other fails, and fails only when both do", async () => {
    mockFetch
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(mockOk({ features: [photonFeature(3, "Far")] }));
    const results = await photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52] });
    expect(results.map((result) => result.label)).toEqual(["Far"]);

    mockFetch.mockRejectedValue(new Error("down"));
    await expect(
      photonService.autocomplete("coffee", "de", { proximity: [13.4, 52.52] }),
    ).rejects.toThrow();
  });

  it("builds a reverse-geocode address with city + state", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [6.95, 50.94] },
            properties: {
              osm_id: 7,
              osm_type: "N",
              osm_key: "place",
              osm_value: "house",
              street: "Bahnhofsvorplatz",
              housenumber: "1",
              postcode: "50667",
              district: "Innenstadt",
              city: "Köln",
              state: "North Rhine-Westphalia",
              country: "Germany",
            },
          },
        ],
      }),
    );

    const result = await photonService.reverseGeocode(50.94, 6.95);

    expect(result).toEqual({
      address: "Bahnhofsvorplatz 1, 50667 Köln, Germany",
      city: "Köln, North Rhine-Westphalia",
      sourceIds: ["photon"],
    });
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/reverse");
  });

  it("names a spot once when it is called like its street", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [13.41, 52.52] },
            properties: {
              osm_id: 8,
              osm_type: "N",
              osm_key: "railway",
              osm_value: "subway_entrance",
              name: "Alexanderplatz",
              street: "Alexanderplatz",
              city: "Berlin",
              country: "Germany",
            },
          },
        ],
      }),
    );

    expect(await photonService.reverseGeocode(52.52, 13.41)).toMatchObject({
      address: "Alexanderplatz, Berlin, Germany",
    });
  });

  it("returns null reverse-geocode when there are no features", async () => {
    mockFetch.mockResolvedValueOnce(mockOk({ features: [] }));
    expect(await photonService.reverseGeocode(0, 0)).toBeNull();
  });
});

it.each(["geocode", "reverseGeocode", "autocomplete"] as const)(
  "%s retains the endpoint certificate acquired before a runtime switch",
  async (method) => {
    const data = {
      features: [
        {
          geometry: { coordinates: [6.95, 50.94] },
          properties: {
            osm_id: 7,
            osm_type: "N",
            osm_key: "place",
            osm_value: "city",
            name: "Köln",
          },
        },
      ],
    };
    mockFetch.mockImplementationOnce(() => {
      setPhotonUrl("https://photon.komoot.io");
      return Promise.resolve(mockOk(data));
    });
    const result =
      method === "reverseGeocode"
        ? await photonService.reverseGeocode(50.94, 6.95)
        : method === "geocode"
          ? await photonService.geocode("Köln")
          : await requiredAutocomplete("Köln");
    const row = Array.isArray(result) ? result[0] : result;
    expect(row?.sourceIds).toEqual(["photon"]);
    expect(new URL(String(mockFetch.mock.calls[0]?.[0])).hostname).toBe("photon.test");
  },
);
it("drops supplemental native-name evidence after endpoint revocation", async () => {
  mockFetch.mockImplementationOnce(() => {
    setPhotonUrl("https://photon.komoot.io");
    return Promise.resolve(
      mockOk({
        features: [
          {
            geometry: { coordinates: [6.95, 50.94] },
            properties: {
              osm_id: 7,
              osm_type: "N",
              osm_key: "place",
              osm_value: "city",
              name: "Cologne",
            },
          },
        ],
      }),
    );
  });
  mockFetch.mockResolvedValueOnce(
    mockOk({
      features: [
        {
          geometry: { coordinates: [6.95, 50.94] },
          properties: {
            osm_id: 7,
            osm_type: "N",
            osm_key: "place",
            osm_value: "city",
            name: "Köln",
          },
        },
      ],
    }),
  );
  const [result] = await requiredAutocomplete("Köln");
  expect(mockFetch.mock.calls.map((call) => new URL(String(call[0])).hostname)).toEqual([
    "photon.test",
  ]);
  expect(result?.searchMatch).toBeUndefined();
  expect(result?.sourceIds).toEqual(["photon"]);
});

describe("Photon features that cannot be shown", () => {
  it("drops a feature without usable coordinates, and rejects an answer with none left", async () => {
    const feature = (coordinates: unknown, name: string) => ({
      geometry: { coordinates },
      properties: { osm_type: "N", osm_id: 1, osm_key: "amenity", osm_value: "cafe", name },
    });
    mockFetch.mockResolvedValueOnce(
      mockOk({ features: [feature([13.4, 52.5], "Cafe"), feature([13.4], "Broken")] }),
    );
    const results = await photonService.geocode("cafe");
    expect(results.map((r) => r.label)).toEqual(["Cafe"]);

    mockFetch.mockResolvedValueOnce(mockOk({ features: [feature([200, 52.5], "Far")] }));
    await expect(photonService.geocode("cafe")).rejects.toThrow(/no usable records/);
  });
});

function registered(
  requiredServices: Record<string, string>,
  config: Record<string, unknown> = {},
) {
  const ctx = createMockIntegrationContext({
    http: fetchFixtureHttpClient((url, init) => fetch(url, init)),
    id: "geocoding-photon",
    requiredServices,
    config,
  });
  setup(ctx);
  const provider = ctx.registered.geocoding[0];
  if (!provider) throw new Error("Missing Photon provider");
  return provider;
}

describe("Photon-compatible engines", () => {
  const both = { photon: "http://photon:2322", tachyon: "http://tachyon:8789" };
  const house = {
    geometry: { coordinates: [13.39783, 52.51721] },
    properties: {
      osm_key: "place",
      osm_value: "house",
      street: "Unter den Linden",
      housenumber: "1",
    },
  };
  const calls = () => mockFetch.mock.calls.map(([url]) => new URL(url));

  it("falls through a Photon miss and keeps an id-less Tachyon address", async () => {
    mockFetch
      .mockResolvedValueOnce(mockOk({ features: [] }))
      .mockResolvedValueOnce(mockOk({ features: [house] }));
    expect(
      await registered(both, { primaryEngine: "photon" }).geocode("Unter den Linden 1", "de-AT"),
    ).toMatchObject([
      { id: "coordinate:52.517210,13.397830", type: "address", sourceIds: ["tachyon"] },
    ]);
    expect(calls().map((url) => [url.hostname, url.searchParams.get("lang")])).toEqual([
      ["photon", "de-AT"],
      ["tachyon", "de"],
    ]);
  });

  it("retries both biases and the native name with the answering Photon", async () => {
    const city = (name: string) =>
      mockOk({
        features: [
          {
            geometry: house.geometry,
            properties: { osm_type: "R", osm_id: 1, osm_key: "place", osm_value: "city", name },
          },
        ],
      });
    mockFetch
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(city("Cologne"))
      .mockResolvedValueOnce(city("Cologne"))
      .mockResolvedValueOnce(city("Köln"));
    const result = await registered(both).autocomplete("Köln", "en", {
      proximity: [7, 51],
    });
    expect(result).toMatchObject([{ sourceIds: ["photon"], searchMatch: { value: "Köln" } }]);
    expect(calls().map((url) => url.hostname)).toEqual([
      "tachyon",
      "tachyon",
      "photon",
      "photon",
      "photon",
    ]);
  });

  it("never treats an endpoint URL as permission to fall back", async () => {
    const local = { tachyon: both.tachyon };
    mockFetch.mockImplementation(() => mockOk({ features: [] }));
    for (const endpoint of [undefined, "https://photon.komoot.io.", "https://geo.test/"]) {
      expect(await registered(local, { endpoint }).reverseGeocode(52, 13, "ja")).toBeNull();
    }
    expect(calls().map((url) => [url.hostname, url.searchParams.get("lang")])).toEqual([
      ["tachyon", "default"],
      ["tachyon", "default"],
      ["tachyon", "default"],
    ]);
    expect(mockFetch.mock.calls[0]?.[1].redirect).toBe("error");
  });

  it("does not turn a failure followed by a miss into a cacheable negative", async () => {
    mockFetch
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(mockOk({ features: [] }));
    await expect(registered(both).geocode("missing")).rejects.toThrow(/503/);
    expect(calls()).toHaveLength(2);
  });
});

describe("overpass.ch Photon account", () => {
  function account(reverse = false) {
    const admitSharedRequest = vi.fn(async () => ({ allowed: true, remaining: 12 }));
    const deferSharedRequests = vi.fn();
    const ctx = createMockIntegrationContext({
      id: "geocoding-photon",
      http: fetchFixtureHttpClient((url, init) => fetch(url, init)),
      config: {
        overpassChMode: "primary",
        overpassChPlan: "paid-approved",
        overpassChKey: "fixture-secret",
        overpassChReverse: reverse,
      },
    });
    Object.assign(ctx, {
      upstreamRuntime: { admitSharedRequest, deferSharedRequests },
      getDisallowedSourceIds: async () => new Set<string>(),
    });
    setup(ctx);
    const provider = ctx.registered.geocoding[0];
    if (!provider) throw Error("Missing provider");
    return { provider, admitSharedRequest, deferSharedRequests };
  }
  it("uses a single authenticated request per settled biased query and credits the hosted product", async () => {
    const { provider, admitSharedRequest } = account();
    mockFetch.mockResolvedValueOnce(
      mockOk({
        features: [
          {
            geometry: { coordinates: [7, 51] },
            properties: {
              name: "Cologne",
              osm_type: "R",
              osm_id: 1,
              osm_key: "place",
              osm_value: "city",
            },
          },
        ],
      }),
    );
    await expect(provider.autocomplete("Kö", "de")).resolves.toEqual([]);
    const rows = await provider.autocomplete("Köln", "en", { proximity: [7, 51] });
    expect(rows[0]?.sourceIds).toEqual(["overpass-ch-geocoding"]);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(admitSharedRequest).toHaveBeenCalledTimes(2);
    const [url, options] = mockFetch.mock.calls[0] ?? [];
    expect(url).toMatch(/^https:\/\/api\.overpass\.ch\/v1\/geocode\/api\?/);
    expect(url).not.toContain("fixture-secret");
    expect(options).toMatchObject({
      redirect: "error",
      headers: { "X-API-Key": "fixture-secret" },
    });
    await expect(provider.reverseGeocode(52, 13)).rejects.toThrow("unavailable");
    expect(mockFetch).toHaveBeenCalledOnce();
  });
  it("guards each hosted attempt and shares 429 cooldown", async () => {
    const { provider, admitSharedRequest, deferSharedRequests } = account(true);
    mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));
    await expect(provider.reverseGeocode(52, 13)).rejects.toMatchObject({ status: 429 });
    expect(mockFetch.mock.calls[0]?.[0]).toContain("/v1/geocode/reverse?");
    expect(deferSharedRequests).toHaveBeenCalledWith({
      scope: "overpass-ch",
      key: "geocoding",
      delayMs: 60_000,
    });
    admitSharedRequest.mockResolvedValueOnce({ allowed: false, remaining: 0 });
    await expect(provider.geocode("Tokyo")).rejects.toThrow("deferred");
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});
