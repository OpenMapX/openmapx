import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCache } from "../__tests__/fixtures.js";
import { searchNextbike } from "./nextbike-client";

const bbox = { west: 13.3, south: 52.4, east: 13.5, north: 52.6 };

/** A place as the feed describes it, with some of the fields the client leaves out. */
function place(overrides: Record<string, unknown> = {}) {
  return {
    uid: 2,
    name: "Alexanderplatz",
    lat: 52.521,
    lng: 13.413,
    bike: false,
    spot: true,
    number: 1670,
    bikes: 1,
    bikes_available_to_rent: 1,
    bike_racks: 10,
    free_racks: 9,
    active_place: 1,
    bike_list: [{ number: "17", bike_type: 71, active: true, pedelec_battery: null }],
    ...overrides,
  };
}

const singleBike = (uid: number, overrides: Record<string, unknown> = {}) =>
  place({
    uid,
    name: `BIKE 1029${uid}`,
    lat: 52.53,
    bike: true,
    spot: false,
    bike_racks: 0,
    free_racks: 0,
    ...overrides,
  });

function stubFeed(places: unknown[], headers: Record<string, string> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        {
          countries: [
            {
              domain: "bn",
              name: "nextbike Berlin",
              country_name: "Germany",
              cities: [{ uid: 362, name: "Berlin", available_bikes: 5787, places }],
            },
          ],
        },
        { headers },
      ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchNextbike", () => {
  it("accepts the size of the production feed", async () => {
    stubFeed([place()], { "Content-Length": "28561122" });

    const { stations } = await searchNextbike(bbox, memoryCache());

    expect(stations).toHaveLength(1);
  });

  it("lists stations under the IDs and links of nextbike's GBFS feeds", async () => {
    stubFeed([place(), place({ uid: 3, lng: 14 })]);

    expect(await searchNextbike(bbox, memoryCache())).toEqual({
      stations: [
        {
          id: "nextbike/362/2",
          systemId: "nextbike_bn",
          nativeId: "2",
          name: "Alexanderplatz",
          coordinates: [13.413, 52.521],
          availableVehicles: 1,
          emptySlots: 9,
          capacity: 10,
          operator: "nextbike Berlin",
          vehicleTypes: ["bicycle"],
          isActive: true,
          rentalUris: {
            web: "https://nxtb.it/p/2",
            android: "https://app.nextbike.net/station?id=2",
            ios: "https://app.nextbike.net/station?id=2",
          },
          sources: ["nextbike/362"],
        },
      ],
      vehicles: [],
    });
  });

  it("keeps an empty station without racks in service until nextbike closes it", async () => {
    const empty = { bikes: 0, bikes_available_to_rent: 0, bike_racks: 0, free_racks: 0 };
    stubFeed([place({ uid: 3, ...empty }), place({ uid: 4, ...empty, active_place: 0 })]);

    const { stations } = await searchNextbike(bbox, memoryCache());

    expect(stations).toMatchObject([
      { nativeId: "3", availableVehicles: 0, isActive: true },
      { nativeId: "4", availableVehicles: 0, isActive: false },
    ]);
  });

  it("lists a bike parked outside of a station as a bike", async () => {
    stubFeed([
      singleBike(5),
      singleBike(6, { bike_list: [{ pedelec_battery: 83 }] }),
      singleBike(7, { bike_list: [{ pedelec_battery: 0 }] }),
      singleBike(8, { bikes_available_to_rent: 0 }),
    ]);

    const { stations, vehicles } = await searchNextbike(bbox, memoryCache());

    expect(stations).toEqual([]);
    expect(vehicles.map(({ nativeId, batteryLevel }) => [nativeId, batteryLevel])).toEqual([
      ["5", undefined],
      ["6", 83],
      ["7", undefined],
    ]);
    expect(vehicles[1]).toMatchObject({
      id: "nextbike/362/6",
      coordinates: [13.413, 52.53],
      formFactor: "bicycle",
      propulsion: "electric_assist",
      operator: "nextbike Berlin",
      rentalUris: { web: "https://nxtb.it/p/6" },
    });
  });

  it("keeps the places in the shared cache, not the bikes at a station", async () => {
    stubFeed([place(), singleBike(5)]);
    const cache = memoryCache();
    const stored = vi.spyOn(cache, "set");

    const first = await searchNextbike(bbox, cache);

    expect(await searchNextbike(bbox, cache)).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(stored.mock.calls.map(([, value]) => value)).toEqual([
      {
        cities: [
          {
            uid: 362,
            systemId: "nextbike_bn",
            operator: "nextbike Berlin",
            stations: [
              {
                uid: 2,
                name: "Alexanderplatz",
                lat: 52.521,
                lng: 13.413,
                bikes: 1,
                racks: 10,
                freeRacks: 9,
                active: true,
              },
            ],
            bikes: [{ uid: 5, lat: 52.53, lng: 13.413 }],
          },
        ],
      },
    ]);
  });
});
