import { createPassthroughCache } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCache } from "../__tests__/fixtures.js";
import { searchNextbike } from "./nextbike-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Nextbike bulk feed", () => {
  it("accepts the reviewed production feed size while still using a bounded response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              countries: [
                {
                  country: "DE",
                  country_name: "Germany",
                  cities: [
                    {
                      uid: 1,
                      name: "Berlin",
                      alias: "berlin",
                      lat: 52.52,
                      lng: 13.4,
                      available_bikes: 2,
                      places: [
                        {
                          uid: 2,
                          name: "Alexanderplatz",
                          lat: 52.521,
                          lng: 13.413,
                          bikes: 2,
                          bike_racks: 10,
                          free_racks: 8,
                          spot: true,
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
            {
              headers: {
                "Content-Type": "application/json",
                "Content-Length": "28561122",
              },
            },
          ),
      ),
    );

    await expect(
      searchNextbike(
        { west: 13.3, south: 52.4, east: 13.5, north: 52.6 },
        createPassthroughCache(),
      ),
    ).resolves.toEqual([expect.objectContaining({ id: "nextbike/1/2", name: "Alexanderplatz" })]);
  });

  it("keeps the stations in the shared cache, not the bikes at them", async () => {
    const station = {
      uid: 2,
      name: "Alexanderplatz",
      lat: 52.521,
      lng: 13.413,
      bikes: 1,
      bike_racks: 10,
      free_racks: 9,
    };
    const city = {
      uid: 1,
      name: "",
      available_bikes: 1,
      places: [
        { ...station, spot: true, bike_list: [{ number: "17", bike_type: 71, active: true }] },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ countries: [{ country: "DE", country_name: "Germany", cities: [city] }] }),
      ),
    );
    const cache = memoryCache();
    const stored = vi.spyOn(cache, "set");
    const bbox = { west: 13.3, south: 52.4, east: 13.5, north: 52.6 };

    const first = await searchNextbike(bbox, cache);

    expect(first).toEqual([
      {
        id: "nextbike/1/2",
        name: "Alexanderplatz",
        coordinates: [13.413, 52.521],
        availableVehicles: 1,
        emptySlots: 9,
        capacity: 10,
        operator: "Germany",
        vehicleTypes: ["bicycle"],
        isActive: true,
        sources: ["nextbike/1"],
      },
    ]);
    expect(await searchNextbike(bbox, cache)).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(stored.mock.calls.map(([, value]) => value)).toEqual([
      { cities: [{ uid: 1, operator: "Germany", places: [station] }] },
    ]);
  });
});
