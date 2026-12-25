import type { PlaceAddressComponents } from "@openmapx/core";
import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import type { MobilityDataSourceProvider } from "@openmapx/integration-framework";
import { fetchFixtureHttpClient } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAddressOnlyResolver } from "../../data-source/resolver.js";
import {
  lookupAddressByCoords,
  lookupByCoords,
  lookupByNameAndCoords,
  lookupByOsmFilters,
  lookupByOsmRef,
  setPlaceLookupNominatimUrl,
} from "../place-lookup.js";

afterEach(() => vi.unstubAllGlobals());

function detail(address: PlaceAddressComponents) {
  return {
    place_id: 1,
    osm_type: "way",
    osm_id: 42,
    name: "Shop",
    lat: "52.52",
    lon: "13.41",
    display_name: "Shop, Berlin",
    category: "shop",
    type: "supermarket",
    address,
  };
}

function stubResponse(body: unknown) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body)));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("reverse address lookup", () => {
  it("retains reverse evidence on an address-only data-source fallback", async () => {
    const fetch = stubResponse(
      detail({ road: "Alexanderstraße", house_number: "1", country_code: "de" }),
    );
    const provider = {
      id: "webcam",
      meta: {
        // Even accidental filters do not enable Overpass for an address-only feature.
        osmFilters: [{ key: "amenity", value: "fuel" }],
        minZoom: 8,
        showResultsList: true,
        markerStyle: {
          type: "icon",
          variantColors: {},
          defaultColor: "#1565c0",
          inactiveOpacity: 0.5,
          iconPath: "webcam",
        },
        placeCategory: "Webcam",
        placeCategoryRaw: "webcam",
      },
      attribution: [],
      getFilters: async () => [],
      search: async () => ({
        data: [],
        attributions: [],
        freshness: { fetchedAt: "2026-10-13T00:00:00Z", hasRealtimeData: false, isStale: false },
      }),
      getDetail: async () => ({
        data: null,
        attributions: [],
        freshness: { fetchedAt: "2026-10-13T00:00:00Z", hasRealtimeData: false, isStale: false },
      }),
    } satisfies MobilityDataSourceProvider;
    const place = await createAddressOnlyResolver(provider)("camera-1", {
      lat: 52.52,
      lng: 13.41,
      lang: "de",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/reverse"),
      expect.objectContaining({ headers: expect.objectContaining({ "Accept-Language": "de" }) }),
    );
    expect(place).toMatchObject({
      address: "Alexanderstraße 1, Germany",
      countryCode: "de",
      addressEvidence: { source: "geocoding-nominatim", method: "reverse", recordId: "osm:way/42" },
    });
  });

  it("keeps a street-only address without borrowing a nearby building number", async () => {
    const fetch = vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("/reverse")
              ? detail({
                  road: "Alexanderstraße",
                  postcode: "10179",
                  city: "Berlin",
                  country_code: "de",
                })
              : {
                  elements: [
                    {
                      type: "node",
                      id: 99,
                      lat: 52.52,
                      lon: 13.41,
                      tags: { "addr:street": "Alexanderstraße", "addr:housenumber": "20" },
                    },
                  ],
                },
          ),
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await lookupAddressByCoords(52.52, 13.41);
    expect(result?.address).toBe("Alexanderstraße, 10179 Berlin, Germany");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves the reverse provider's number as contextual evidence", async () => {
    stubResponse(
      detail({
        road: "Market St",
        house_number: "1",
        city: "San Francisco",
        state: "California",
        postcode: "94102",
        country_code: "us",
      }),
    );
    const result = await lookupAddressByCoords(52.52, 13.41);
    expect(result?.address).toContain("1 Market St");
    expect(result?.addressEvidence).toEqual({
      source: "geocoding-nominatim",
      method: "reverse",
      recordId: "osm:way/42",
      components: {
        road: "Market St",
        house_number: "1",
        city: "San Francisco",
        state: "California",
        postcode: "94102",
        country_code: "us",
      },
    });
  });

  it("accepts an explicit non-street full address", async () => {
    stubResponse(detail({ full: "東京都千代田区丸の内1丁目", country_code: "jp" }));
    expect((await lookupAddressByCoords(52.52, 13.41))?.address).toBe("東京都千代田区丸の内1丁目");
  });

  it("does not expose a city-only reverse response as a premises address", async () => {
    stubResponse(detail({ city: "Berlin", postcode: "10179", country_code: "de" }));
    expect(await lookupAddressByCoords(52.52, 13.41)).toBeNull();
  });
});

describe("Nominatim detail evidence", () => {
  it("preserves available sanitized hierarchy components as provider evidence", async () => {
    stubResponse([
      detail({
        road: " Alexanderstraße ",
        house_number: " ",
        municipality: " Berlin ",
        country_code: "de",
      }),
    ]);
    const place = await lookupByOsmRef("way", "42", "osm:way/42");
    expect(place?.addressEvidence).toEqual({
      source: "geocoding-nominatim",
      method: "provider-address",
      recordId: "osm:way/42",
      components: { road: "Alexanderstraße", municipality: "Berlin", country_code: "de" },
    });
  });

  it("tells an object the service does not have from a service that fails", async () => {
    stubResponse([]);
    await expect(lookupByOsmRef("node", "1", "osm:node/1")).resolves.toBeNull();
    stubResponse({ error: "index unavailable" });
    await expect(lookupByOsmRef("node", "1", "osm:node/1")).rejects.toThrow();
  });

  it("marks coordinate detail lookup as reverse rather than explicit OSM tags", async () => {
    stubResponse(detail({ road: "Alexanderstraße", house_number: "1", country_code: "de" }));
    expect(
      (await lookupByCoords(52.52, 13.41, "coordinate:13.41-52.52"))?.addressEvidence?.method,
    ).toBe("reverse");
  });

  it("marks a name search match as provider-address evidence", async () => {
    stubResponse([detail({ road: "Alexanderstraße", country_code: "de" })]);
    expect(
      (await lookupByNameAndCoords("Shop", 52.52, 13.41, "maptiler:shop"))?.addressEvidence?.method,
    ).toBe("provider-address");
  });
});

describe("name and coordinate lookup", () => {
  it("prefers the object tagged as the Wikidata item over a nearer one", async () => {
    const at = (osmId: number, lat: string, wikidata?: string) => ({
      ...detail({ country_code: "de" }),
      osm_type: "node",
      osm_id: osmId,
      lat,
      lon: "13.41",
      ...(wikidata ? { extratags: { wikidata } } : {}),
    });
    stubResponse([at(1, "52.5200"), at(2, "52.5210", "Q702"), at(3, "52.5205", "Q999")]);
    expect((await lookupByNameAndCoords("Station", 52.52, 13.41, "wikidata:Q702"))?.ids.osm).toBe(
      "node/2",
    );
    stubResponse([at(1, "52.5200"), at(2, "52.5210", "Q702")]);
    expect((await lookupByNameAndCoords("Station", 52.52, 13.41, "maptiler:x"))?.ids.osm).toBe(
      "node/1",
    );
  });
});

describe("contact details", () => {
  it("reads every phone number and a website without its scheme", async () => {
    stubResponse([
      {
        ...detail({ country_code: "de" }),
        extratags: {
          phone: "+49 30 1234",
          "contact:mobile": "+49 157 88948011",
          "contact:website": "www.example.de",
          cuisine: "pizza",
        },
      },
    ]);
    const place = await lookupByOsmRef("node", "2470201868", "osm:node/2470201868", "en");
    expect(place).toMatchObject({
      phone: "+49 30 1234; +49 157 88948011",
      website: "https://www.example.de",
      osmTags: { cuisine: "pizza" },
    });
    expect(place?.osmTags).not.toHaveProperty("phone");
  });
});

describe("local name", () => {
  it("keeps OSM's own name when Nominatim translates the shown one", async () => {
    stubResponse([
      {
        ...detail({ country_code: "de" }),
        name: "Munich Central Station",
        namedetails: { name: "München Hauptbahnhof", "name:en": "Munich Central Station" },
      },
    ]);
    const place = await lookupByOsmRef("node", "2470201868", "osm:node/2470201868", "en");
    expect(place?.name).toBe("Munich Central Station");
    expect(place?.localName).toBe("München Hauptbahnhof");
    expect(place?.localAliases).toBeUndefined();
  });

  it.each([
    [
      "each language's part of a bilingual name",
      {
        name: "Arts-Loi - Kunst-Wet",
        "name:fr": "Arts-Loi",
        "name:nl": "Kunst-Wet",
        "name:en": "Arts-Loi - Kunst-Wet",
      },
      ["Arts-Loi", "Kunst-Wet"],
    ],
    [
      "short, official and alternative names",
      {
        name: "Københavns Hovedbanegård",
        short_name: "København H",
        alt_name: "Hovedbanegården; København H",
        "name:de": "Kopenhagen Hauptbahnhof",
      },
      ["København H", "Hovedbanegården"],
    ],
    [
      "no part of a name in one language",
      { name: "Köln Messe/Deutz", "name:de": "Köln Messe/Deutz" },
      undefined,
    ],
  ])("lists %s", async (_what, namedetails, aliases) => {
    stubResponse([{ ...detail({ country_code: "xx" }), namedetails }]);
    const place = await lookupByOsmRef("node", "1", "osm:node/1", "en");
    expect(place?.localName).toBe(namedetails.name);
    expect(place?.localAliases).toEqual(aliases);
  });
});

describe("a place without a name", () => {
  const unnamed = {
    ...detail({ road: "Gormannstraße", house_number: "14", country_code: "de" }),
    name: "",
    display_name: "14, Gormannstraße, Berlin",
    category: "amenity",
  };

  it.each([
    ["an ATM", { type: "atm", ref: "49001407", extratags: { operator: "CashZone" } }, "CashZone"],
    ["an ATM of nobody known", { type: "atm", ref: "49001407" }, "Geldautomat"],
    ["a post box", { type: "post_box", ref: "Burgstr. 29, 10178 Berlin" }, "Briefkasten"],
    [
      "a table tennis table",
      { category: "leisure", type: "pitch", extratags: { sport: "table_tennis" } },
      "Tischtennisplatte",
    ],
    ["a numbered car park", { type: "parking", ref: "P9" }, "P9"],
    ["a numbered pier", { type: "ferry_terminal", ref: "F3" }, "F3"],
    ["a numbered stop", { category: "highway", type: "bus_stop", ref: "12" }, "12"],
    ["a building", { category: "building", type: "yes" }, "Gormannstraße 14"],
  ])(
    "goes by what people call it: %s",
    async (_what, { ref, ...tags }: { type: string; ref?: string }, name) => {
      stubResponse([
        {
          ...unnamed,
          ...tags,
          ...(ref ? { name: ref, namedetails: { ref } } : { namedetails: null }),
        },
      ]);
      const place = await lookupByOsmRef("node", "1", "osm:node/1", "de");
      expect(place?.name).toBe(name);
    },
  );

  it("knows a reference that the local lookup lists among the tags", async () => {
    stubResponse([
      {
        ...unnamed,
        type: "atm",
        name: "49001407",
        namedetails: {},
        extratags: { amenity: "atm", ref: "49001407", operator: "CashZone" },
      },
    ]);
    const place = await lookupByOsmRef("node", "1", "osm:node/1", "de");
    expect(place?.name).toBe("CashZone");
  });

  it("does not name the point it is nearest to", async () => {
    stubResponse({
      ...unnamed,
      type: "atm",
      name: "49001407",
      namedetails: { ref: "49001407" },
    });
    const place = await lookupByCoords(52.52, 13.41, "coordinate:13.41-52.52", "de");
    expect(place?.name).toBe("Gormannstraße 14");
  });
});

describe("category", () => {
  it("stays the same in every language and comes with a label to show", async () => {
    stubResponse([detail({ country_code: "de" })]);
    const german = await lookupByOsmRef("way", "42", "osm:way/42", "de");
    expect(german).toMatchObject({ category: "Supermarket", categoryLabel: "Supermarkt" });

    stubResponse([detail({ country_code: "de" })]);
    const english = await lookupByOsmRef("way", "42", "osm:way/42", "en");
    expect(english).toMatchObject({ category: "Supermarket" });
    expect(english).not.toHaveProperty("categoryLabel");
  });
});

describe("Overpass own address tags", () => {
  beforeEach(() => {
    setOsmQueryEngineState({
      selectionVerified: true,
      engines: [{ serviceId: "overpass", url: "http://overpass.test" }],
      allowPublicOverpass: false,
    });
  });
  afterEach(() => setOsmQueryEngineState(null));

  it.each([
    [
      { "addr:full": "東京都千代田区丸の内1丁目", "addr:country": "JP" },
      "東京都千代田区丸の内1丁目",
    ],
    [
      {
        "addr:place": "Little Hamlet",
        "addr:housenumber": "7",
        "addr:postcode": "12345",
        "addr:city": "Town",
        "addr:country": "DE",
      },
      "Little Hamlet 7, 12345 Town",
    ],
    [
      {
        "addr:housename": "Rose Cottage",
        "addr:city": "Little Village",
        "addr:postcode": "AB1 2CD",
        "addr:country": "GB",
      },
      "Rose Cottage, Little Village, AB1 2CD",
    ],
    [
      {
        "addr:street": "Market St",
        "addr:housenumber": "1",
        "addr:city": "San Francisco",
        "addr:state": "California",
        "addr:postcode": "94102",
        "addr:country": "US",
      },
      "1 Market St, San Francisco, CA 94102",
    ],
  ])("formats its own address tags %j", async (addressTags, expected) => {
    stubResponse({
      elements: [
        {
          type: "node",
          id: 42,
          lat: 52.52,
          lon: 13.41,
          tags: { name: "Station", amenity: "bicycle_rental", ...addressTags },
        },
      ],
    });
    const place = await lookupByOsmFilters(
      52.52,
      13.41,
      [{ key: "amenity", value: "bicycle_rental" }],
      "osm:node/42",
    );
    expect(place?.address).toBe(expected);
    expect(place?.addressEvidence).toMatchObject({
      source: "overpass",
      method: "osm-tags",
      recordId: "osm:node/42",
    });
    expect(place?.addressEvidence?.components.country_code).toBe(
      addressTags["addr:country"].toLowerCase(),
    );
  });

  it("does not invent premises from the element's name", async () => {
    stubResponse({
      elements: [
        {
          type: "node",
          id: 42,
          lat: 52.52,
          lon: 13.41,
          tags: { name: "Station", amenity: "bicycle_rental" },
        },
      ],
    });
    const place = await lookupByOsmFilters(
      52.52,
      13.41,
      [{ key: "amenity", value: "bicycle_rental" }],
      "osm:node/42",
    );
    expect(place?.address).toBe("");
    expect(place?.addressEvidence).toBeUndefined();
  });
});

beforeEach(() =>
  setPlaceLookupNominatimUrl(
    "https://detail.test",
    fetchFixtureHttpClient((url, init) => fetch(url, init)),
  ),
);
