import { coordinateId, savedPlaceKey } from "@openmapx/core";
import {
  type MobilityDataSourceProvider,
  setNominatimServices,
} from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { afterEach, expect, it, vi } from "vitest";
import { createAddressOnlyResolver, createDataSourceResolver } from "../../data-source/resolver.js";
import { setup } from "../../geocoding-nominatim/index.js";
import {
  fetchOsmBoundary,
  lookupByCoords,
  lookupByOsmFilters,
  lookupByOsmRef,
  reverseGeocodeCity,
  reverseGeocodeCountry,
  setPlaceLookupNominatimUrl,
} from "../place-lookup.js";

const local = "http://openmapx-geors:2322";
const enabled = { geors: "enabled", nominatim: "http://old" } as const;
afterEach(() => setNominatimServices(null));

it("does not attach a newer boundary to place details from a retired database", async () => {
  let gol = "first.gol";
  const http = fakeHttpClient(() => [
    {
      gol,
      osm_type: "relation",
      osm_id: 123,
      lat: "47",
      lon: "9",
      name: "Vaduz",
      address: {},
      display_name: "Vaduz",
      extratags: { boundary: "administrative" },
      geojson: {
        type: "Polygon",
        coordinates: [
          [
            [9, 47],
            [10, 47],
            [10, 48],
            [9, 47],
          ],
        ],
      },
    },
  ]);
  setNominatimServices(enabled);
  setPlaceLookupNominatimUrl(local, http);
  const place = await lookupByOsmRef("relation", "123", "osm:relation/123");
  if (!place) throw new Error("no place");
  expect((await fetchOsmBoundary(place))?.boundary.type).toBe("Polygon");
  gol = "second.gol";
  expect(await fetchOsmBoundary(place)).toBeNull();
});
const houses = [12, 14].map((n) => ({
  interpolated: true,
  osm_type: "way",
  osm_id: 123,
  lat: "52.5",
  lon: String(13 + n / 10000),
  category: "place",
  type: "house",
  display_name: `Testweg ${n}`,
  address: { road: "Testweg", house_number: String(n) },
}));
it("retains two interpolated addresses as distinct coordinate identities through saving", async () => {
  const http = fakeHttpClient(({ url }) =>
    url.includes("/search")
      ? houses
      : houses.find((h) => new URL(url).searchParams.get("lon") === h.lon),
  );
  const ctx = createMockIntegrationContext({ id: "geocoding-nominatim", http });
  setup(ctx);
  const provider = ctx.registered.geocoding[0];
  if (!provider) throw Error("missing provider");
  setNominatimServices(enabled);
  setPlaceLookupNominatimUrl(local, http);
  const ids = houses.map((h) => `coordinate:${coordinateId([Number(h.lon), 52.5])}`);
  for (const result of [
    await provider.geocode("Testweg"),
    await provider.autocomplete("Testweg"),
  ]) {
    expect(result.map((r) => r.id)).toEqual(ids);
    expect(result.map((r) => r.addressEvidence?.recordId)).toEqual(ids);
    expect(result[0]).toMatchObject({ sourceIds: ["geors"], addressEvidence: { source: "geors" } });
  }
  for (const [i, h] of houses.entries()) {
    const reverse = await provider.reverseGeocode(52.5, Number(h.lon));
    expect(reverse).toMatchObject({ sourceIds: ["geors"], addressEvidence: { recordId: ids[i] } });
    const place = await lookupByCoords(52.5, Number(h.lon), "wikidata:Q1");
    expect(place?.id).toBe(ids[i]);
    expect(place?.ids).toEqual({ coordinate: ids[i]?.split(":")[1], wikidata: "Q1" });
    const saved = await lookupByCoords(52.5, Number(h.lon), ids[i] as string);
    expect(saved && savedPlaceKey(saved)).toBe(ids[i]);
  }
  expect(http.calls.every((c) => c.url.startsWith(`${local}/`))).toBe(true);
});

it("uses the original point on each side of a border and bypasses old results", async () => {
  const http = fakeHttpClient(({ url }) => ({
    address:
      Number(new URL(url).searchParams.get("lat")) > 47.1234
        ? { country_code: "AT", city: "East" }
        : { country_code: "CH", city: "West" },
  }));
  setPlaceLookupNominatimUrl(local, http);
  setNominatimServices(enabled);
  for (const lat of [47.12339, 47.12341, 47.12341]) {
    expect(await reverseGeocodeCountry(lat, 9)).toBe(lat > 47.1234 ? "at" : "ch");
    expect(await reverseGeocodeCity(lat, 9)).toBe(lat > 47.1234 ? "East" : "West");
  }
  expect(http.calls).toHaveLength(6);
  expect(http.calls[0]?.options).toMatchObject({ redirect: "error" });
});

it("rejects foreign lookup results, outages and unverified endpoints without falling back", async () => {
  const http = fakeHttpClient(({ url }) =>
    url.includes("/lookup") ? [houses[0]] : httpStatus(503),
  );
  const ctx = createMockIntegrationContext({ id: "geocoding-nominatim", http });
  setup(ctx);
  const provider = ctx.registered.geocoding[0];
  if (!provider) throw Error("missing provider");
  setNominatimServices(enabled);
  setPlaceLookupNominatimUrl(local, http);
  await expect(lookupByOsmRef("node", "123", "osm:node/123")).rejects.toThrow();
  await expect(provider.geocode("A")).rejects.toThrow();
  const filters = [{ key: "amenity", value: "fuel" }];
  expect(await lookupByOsmFilters(52.5, 13, filters, "test:1")).toBeNull();
  expect(http.calls.map((c) => new URL(c.url).pathname)).toEqual(["/lookup", "/search", "/nearby"]);
  setNominatimServices({ geors: "blocked", nominatim: null });
  await expect(provider.geocode("A")).rejects.toThrow();
  expect(await lookupByOsmFilters(52.5, 13, filters, "test:1")).toBeNull();
  expect(http.calls).toHaveLength(3);
});

it.each([true, false])(
  "uses only the paired reverse evidence for a matched item (reverse present %s)",
  async (available) => {
    const http = fakeHttpClient(() => ({
      elements: [
        { type: "node", id: 12, lat: 52.5, lon: 13, tags: { ref: "other" } },
        { type: "node", id: 13, lat: 52.5001, lon: 13, tags: { ref: "wanted" } },
      ],
      reverse: available ? houses[0] : undefined,
    }));
    setNominatimServices(enabled);
    setPlaceLookupNominatimUrl(local, http);
    const resolver = createDataSourceResolver({
      id: "station",
      meta: { osmFilters: [{ key: "amenity", value: "fuel" }] },
      getDetail: vi.fn(async () => ({ data: { identity: { ref: "wanted" } } })),
    } as unknown as MobilityDataSourceProvider);
    const place = await resolver("one", { lat: 52.5, lng: 13 });
    expect(place?.ids).toEqual({ osm: "node/13", station: "one" });
    expect(place?.addressEvidence?.source).toBe(available ? "geors" : undefined);
    expect(http.calls).toHaveLength(1);
    const url = new URL(http.calls[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe(`${local}/nearby`);
    expect(url.searchParams.get("filters")).toBe('[["amenity","fuel"]]');
  },
);

it("moves activated place lookups onto geors and back without reusing the old cache", async () => {
  const http = fakeHttpClient(({ url }) => ({
    address: { country_code: url.startsWith(local) ? "CH" : "DE" },
  }));
  const ctx = createMockIntegrationContext({
    id: "geocoding",
    http,
    requiredServices: { nominatim: "https://first.example" },
  });
  const { setup: activate } = await import("../index.js");
  activate(ctx);
  expect(await reverseGeocodeCountry(47.1234, 9)).toBe("de");
  setNominatimServices(enabled);
  expect(await reverseGeocodeCountry(47.1234, 9)).toBe("ch");
  setNominatimServices({ geors: "blocked", nominatim: null });
  expect(await reverseGeocodeCountry(47.1234, 9)).toBeUndefined();
  setNominatimServices({ geors: "off", nominatim: "https://replacement.example" });
  expect(await reverseGeocodeCountry(47.1234, 9)).toBe("de");
  expect(http.calls.map((c) => new URL(c.url).origin)).toEqual([
    "https://first.example",
    local,
    "https://replacement.example",
  ]);
});

it("credits the local address even when there is no matched OSM feature", async () => {
  const http = fakeHttpClient(() => houses[0]);
  setNominatimServices(enabled);
  setPlaceLookupNominatimUrl(local, http);
  const resolve = createAddressOnlyResolver({ id: "camera" } as MobilityDataSourceProvider);
  const place = await resolve("1", { lat: 52.5, lng: 13 });
  expect(place?.contributors).toEqual([OPENSTREETMAP_ATTRIBUTION]);
  expect(place?.ids).toEqual({ camera: "1" });
});

it.each([undefined, "https://operator.test"])(
  "blocks missing or mismatched geors URLs (%s)",
  async (url) => {
    const http = fakeHttpClient(() => houses[0]);
    setNominatimServices(enabled);
    setPlaceLookupNominatimUrl(url, http);
    expect(await lookupByCoords(52.5, 13, "camera:1")).toBeNull();
    expect(http.calls).toHaveLength(0);
  },
);

it("says that there is no lookup service rather than that the place is unknown", async () => {
  setPlaceLookupNominatimUrl(
    undefined,
    fakeHttpClient(() => []),
  );

  await expect(lookupByOsmRef("node", "1", "osm:node/1")).rejects.toMatchObject({
    statusCode: 503,
  });
});
