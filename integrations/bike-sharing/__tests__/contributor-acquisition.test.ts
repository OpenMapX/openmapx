import { afterEach, expect, it, vi } from "vitest";
import { searchCityBikes } from "../providers/citybikes-client.js";
import { searchNextbike } from "../providers/nextbike-client.js";
import { memoryCache } from "./fixtures.js";

const bbox = { west: 13.3, south: 52.4, east: 13.5, north: 52.6 };
afterEach(() => vi.unstubAllGlobals());

it("captures explicit CityBikes parent credit before caching native network records", async () => {
  const cache = memoryCache();
  const receipt = {
    sourceId: "citybikes",
    name: "CityBikes",
    attributionText: "Original city credit",
  };
  const http = vi.fn(
    async (input: unknown) =>
      new Response(
        JSON.stringify(
          String(input).includes("?fields=")
            ? {
                networks: [
                  {
                    id: "berlin",
                    name: "Berlin",
                    href: "/v2/networks/berlin",
                    company: ["Operator"],
                    location: { longitude: 13.4, latitude: 52.5, city: "Berlin", country: "DE" },
                  },
                ],
              }
            : {
                network: {
                  id: "berlin",
                  name: "Berlin",
                  company: ["Operator"],
                  stations: [
                    {
                      id: "one",
                      name: "Station",
                      longitude: 13.4,
                      latitude: 52.5,
                      free_bikes: 2,
                      empty_slots: 5,
                    },
                  ],
                },
              },
        ),
        { headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", http);
  const first = await searchCityBikes(bbox, cache, [receipt]);
  expect(first[0]?.sources).toEqual(["citybikes/berlin"]);
  expect(first[0]?.contributors).toEqual([receipt]);
  const retained = await searchCityBikes({ ...bbox, east: 13.45 }, cache, [
    { ...receipt, attributionText: "Changed registry" },
  ]);
  expect(retained[0]?.contributors).toEqual([receipt]);
  expect(http).toHaveBeenCalledTimes(2);
});
it("captures explicit Nextbike parent credit with the cached acquisition before bbox mapping", async () => {
  const cache = memoryCache();
  const receipt = {
    sourceId: "nextbike",
    name: "Nextbike",
    attributionText: "Original Nextbike credit",
  };
  const http = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          countries: [
            {
              domain: "bn",
              name: "nextbike Berlin",
              cities: [
                {
                  uid: 1,
                  name: "Berlin",
                  lat: 52.5,
                  lng: 13.4,
                  places: [
                    {
                      uid: 2,
                      name: "Station",
                      lat: 52.5,
                      lng: 13.4,
                      bike: false,
                      bikes_available_to_rent: 2,
                      active_place: 1,
                      bike_racks: 5,
                      free_racks: 3,
                    },
                  ],
                },
              ],
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", http);
  const first = await searchNextbike(bbox, cache, [receipt]);
  expect(first.stations[0]?.contributors).toEqual([receipt]);
  const retained = await searchNextbike({ ...bbox, east: 13.45 }, cache, [
    { ...receipt, attributionText: "Changed registry" },
  ]);
  expect(retained.stations[0]?.contributors).toEqual([receipt]);
  expect(http).toHaveBeenCalledTimes(1);
});
