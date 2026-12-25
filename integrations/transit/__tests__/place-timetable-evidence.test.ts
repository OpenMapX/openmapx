import type { IntegrationContext, TransitProvider } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type { Departure, TransitStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import type { TransitOrchestrator } from "../orchestrator.js";
import { createPlaceTransit } from "../place-transit.js";

const stops: TransitStop[] = ["ms", "mo"].map((provider) => ({
  id: `${provider}:root`,
  provider,
  name: "Aachen Central",
  lat: 50.775,
  lng: 6.084,
  modes: ["rail"],
}));
function result<T>(data: T): MobilityResult<T> {
  return {
    data,
    attributions: [],
    freshness: { fetchedAt: "2026-10-07T08:00:00Z", hasRealtimeData: false, isStale: false },
  };
}
const departure: Departure = {
  tripId: "ms:trip",
  route: { id: "ms:line", shortName: "RE1", longName: "", mode: "rail" },
  headsign: "Düren",
  scheduledAt: "2026-10-07T08:10:00Z",
};
function resolver(
  fetch: (id: string) => Promise<MobilityResult<Departure[]>>,
  discovered = stops,
  providers: Partial<TransitProvider>[] = [],
) {
  const ctx = {
    cache: {
      get: async () => null,
      set: async () => {},
      withCache: (_key: string, _ttl: number, load: () => unknown) => load(),
    },
  } as unknown as IntegrationContext;
  const orchestrator = {
    searchByNameRaw: vi.fn(async () => result(discovered)),
    getStopsNearbyRaw: async () => result([]),
    collectProviders: () => providers,
    getDepartures: fetch,
    getArrivals: fetch,
  } as unknown as TransitOrchestrator;
  return createPlaceTransit(ctx, orchestrator);
}

describe.each(["getMergedDepartures", "getMergedArrivals"] as const)(
  "%s provider drift",
  (method) => {
    const place = { lat: 50.775, lng: 6.084, name: "Aachen Central" };

    it.each([
      ["10:01:30", "10:03:00", 1],
      ["10:00:00", "10:01:31", 2],
      ["10:00:00", "10:02:59", 2],
    ] as const)(
      "applies the 90-second limit to %s and %s in either order",
      async (early, late, count) => {
        const fetch = async (id: string) =>
          result([
            {
              ...departure,
              tripId: id.startsWith("ms:") ? "ms:trip" : "mo:trip",
              scheduledAt: `2026-10-07T${id.startsWith("ms:") ? early : late}Z`,
            },
          ]);
        for (const order of [stops, [...stops].reverse()]) {
          const { data } = await resolver(fetch, order)[method](place, 60);
          expect(data).toHaveLength(count);
          expect(data[0]?.scheduledAt).toBe(`2026-10-07T${early}Z`);
          expect(data.flatMap((row) => row.tripIds).sort()).toEqual(["mo:trip", "ms:trip"]);
        }
      },
    );
  },
);

describe("the stops asked for a board", () => {
  const platform = (id: string, meters: number, name = "Aachen Central"): TransitStop => ({
    id,
    provider: id.replace(/:.*/, ""),
    name,
    lat: 50.775 + meters / 111_000,
    lng: 6.084,
    modes: ["bus"],
  });

  const source = (prefix: string, stationBoards: boolean, arrivals = true) =>
    ({
      prefix,
      capabilities: { stationBoards },
      getDepartures: vi.fn(),
      ...(arrivals ? { getArrivals: vi.fn() } : {}),
    }) as unknown as TransitProvider;

  it("leaves out sources without arrivals instead of calling the board incomplete", async () => {
    const fetch = vi.fn(async (_id: string) => result([departure]));
    const linked = [platform("mo:1", 0), platform("mbta:1", 0)];
    const sources = [source("mo:", true), source("mbta:", false, false)];
    const place = { lat: 50.775, lng: 6.084, name: "Aachen Central" };
    await resolver(fetch, linked, sources).getMergedArrivals(place, 60);
    expect(fetch.mock.calls.map(([id]) => id)).toEqual(["mo:1"]);
    await resolver(fetch, linked, sources).getMergedDepartures(place, 60);
    expect(fetch.mock.calls.map(([id]) => id)).toEqual(["mo:1", "mo:1", "mbta:1"]);
  });

  it("leaves out a street's other stations that a station's board brings back", async () => {
    const at = (lat: number) => ({ stopPosition: { lat, lng: -73.9929 } });
    const board = [
      { ...departure, tripId: "mo:f", ...at(40.743) },
      { ...departure, tripId: "mo:r", headsign: "Astoria", ...at(40.7461) },
      { ...departure, tripId: "mo:x", headsign: "Jamaica" },
    ];
    const linked = [{ ...platform("mo:1", 0, "23 St"), lat: 40.7429, lng: -73.9929 }];
    const place = { lat: 40.7429, lng: -73.9929, name: "23rd Street" };
    const merged = await resolver(async () => result(board), linked).getMergedDepartures(place, 60);
    expect(merged.data.map((row) => [row.tripId, row.stopPosition])).toEqual([
      ["mo:f", undefined],
      ["mo:x", undefined],
    ]);
  });

  it.each(["getMergedDepartures", "getMergedArrivals"] as const)(
    "%s asks a source whose stops share a station's board once per station",
    async (method) => {
      const fetch = vi.fn(async (_id: string) => result([departure]));
      const linked = [
        platform("mo:1", 0),
        platform("mo:2", 200),
        platform("mo:3", 450),
        platform("mo:4", 10, "Aachen Central station"),
        platform("ms:1", 0),
        platform("ms:2", 200),
      ];
      const place = { lat: 50.775, lng: 6.084, name: "Aachen Central" };
      await resolver(fetch, linked, [source("mo:", true), source("ms:", false)])[method](place, 60);
      expect(fetch.mock.calls.map(([id]) => id).sort()).toEqual([
        "mo:1",
        "mo:3",
        "mo:4",
        "ms:1",
        "ms:2",
      ]);
    },
  );

  describe("of a source whose boards cover the station", () => {
    const place = { lat: 50.775, lng: 6.084, name: "Aachen Central" };
    const linked = [
      platform("mo:1", 0),
      platform("mo:2", 40, "Aachen Central (tram)"),
      platform("mo:3", 60, "Aachen Central (tram)"),
      platform("mo:4", 80, "Aachen Central (bus)"),
      platform("mo:5", 330, "Aachen Central (tram)"),
    ];
    const asked = async (first: () => Promise<MobilityResult<Departure[]>>) => {
      const fetch = vi.fn((id: string) =>
        id === "mo:1" ? first() : Promise.resolve(result([{ ...departure, tripId: id }])),
      );
      const board = await resolver(fetch, linked, [source("mo:", true)]).getMergedDepartures(
        place,
        60,
      );
      return { ids: fetch.mock.calls.map(([id]) => id), board };
    };

    it("leaves out the stops the first board names, and those of their name beside it", async () => {
      const stop = { id: "mo:2", name: "Aachen Central (tram)" };
      const { ids } = await asked(async () => result([{ ...departure, stop }]));
      expect(ids).toEqual(["mo:1", "mo:4", "mo:5"]);
    });

    it.each([
      ["is empty", async () => result<Departure[]>([]), undefined],
      ["fails", () => Promise.reject(new Error("timeout")), true],
    ])("asks the others when the first board %s", async (_, first, isPartial) => {
      const { ids, board } = await asked(first);
      expect(ids).toEqual(["mo:1", "mo:2", "mo:4"]);
      expect(board.data).not.toEqual([]);
      expect(board.freshness.isPartial).toBe(isPartial);
    });
  });
});

describe("linked timetable source failures", () => {
  it.each(["getMergedDepartures", "getMergedArrivals"] as const)(
    "%s retains successful scheduled results with explicit incomplete coverage",
    async (method) => {
      const api = resolver(async (id) => {
        if (id.startsWith("mo:")) throw new Error("upstream failed");
        return result([departure]);
      });
      const response = await api[method]({ lat: 50.775, lng: 6.084, name: "Aachen Central" }, 60);
      expect(response.data).toHaveLength(1);
      expect(response.data[0]).toMatchObject({
        tripId: "ms:trip",
        route: { id: "ms:line" },
        providers: ["ms"],
      });
      expect(response.freshness).toMatchObject({ isPartial: true, hasRealtimeData: false });
    },
  );
  it("rejects total provider failure so a cached timetable is not replaced by a successful empty answer", async () => {
    const api = resolver(async () => {
      throw new Error("secret upstream details");
    });
    await expect(
      api.getMergedDepartures({ lat: 50.775, lng: 6.084, name: "Aachen Central" }, 60),
    ).rejects.toThrow("Transit timetable sources unavailable");
  });
  it("keeps an independently successful empty timetable and zero linked stops valid", async () => {
    const fetch = vi.fn(async () => result<Departure[]>([]));
    expect(
      (
        await resolver(fetch).getMergedDepartures(
          { lat: 50.775, lng: 6.084, name: "Aachen Central" },
          60,
        )
      ).data,
    ).toEqual([]);
    expect(
      (
        await resolver(fetch, []).getMergedDepartures(
          { lat: 50.775, lng: 6.084, name: "Aachen Central" },
          60,
        )
      ).data,
    ).toEqual([]);
  });
});

describe("linked stop discovery failures", () => {
  function discovering(search: TransitOrchestrator["searchByNameRaw"]) {
    const ctx = {
      cache: {
        get: async () => null,
        set: async () => {},
        withCache: (_key: string, _ttl: number, load: () => unknown) => load(),
      },
    } as unknown as IntegrationContext;
    const fetch = vi.fn(async () => result([departure]));
    const orchestrator = {
      searchByNameRaw: search,
      getStopsNearbyRaw: async () => result([]),
      collectProviders: () => [],
      getDepartures: fetch,
      getArrivals: fetch,
    } as unknown as TransitOrchestrator;
    return createPlaceTransit(ctx, orchestrator);
  }

  it("answers an empty board from a partial discovery as incomplete, not as no service", async () => {
    const partial = result<TransitStop[]>([]);
    partial.freshness.isPartial = true;
    const api = discovering(vi.fn(async () => partial));

    const board = await api.getMergedDepartures(
      { lat: 50.775, lng: 6.084, name: "Aachen Central" },
      60,
    );

    expect(board.data).toEqual([]);
    expect(board.freshness.isPartial).toBe(true);
  });

  it("keeps the stops found by one name variant when another variant's search fails", async () => {
    const search = vi.fn(async (query: string) => {
      if (query === "Aachen Hauptbahnhof") throw new Error("Transit stop sources unavailable");
      return result(stops.map((stop) => ({ ...stop, name: "Aachen Hbf" })));
    });
    const api = discovering(search as unknown as TransitOrchestrator["searchByNameRaw"]);

    const linked = await api.getLinkedStops({ lat: 50.775, lng: 6.084, name: "Aachen Hbf" });

    expect(search.mock.calls.map(([query]) => query)).toEqual(
      expect.arrayContaining(["Aachen Hbf", "Aachen Hauptbahnhof"]),
    );
    expect(linked.data.map((stop) => stop.id)).toEqual(["ms:root", "mo:root"]);
    expect(linked.freshness.isPartial).toBe(true);
  });

  it("rejects when no stop search answered, so the board reports a failure", async () => {
    const api = discovering(
      vi.fn(async () => {
        throw new Error("Transit stop sources unavailable");
      }),
    );

    await expect(
      api.getMergedDepartures({ lat: 50.775, lng: 6.084, name: "Aachen Central" }, 60),
    ).rejects.toThrow("Transit stop sources unavailable");
  });
});

describe("linked stop line, alert and facility failures", () => {
  const panels = {
    getMergedRoutes: ["getRoutesForStop", "route"],
    getMergedAlerts: ["getStopAlerts", "alert"],
    getMergedFacilities: ["getFacilities", "facility"],
  } as const;

  function linked(
    lookup: (id: string) => Promise<MobilityResult<unknown[]>>,
    discovered = stops,
    providers: Partial<TransitProvider>[] = [],
  ) {
    const ctx = {
      cache: {
        get: async () => null,
        set: async () => {},
        withCache: (_key: string, _ttl: number, load: () => unknown) => load(),
      },
    } as unknown as IntegrationContext;
    const orchestrator = {
      searchByNameRaw: vi.fn(async () => result(discovered)),
      getStopsNearbyRaw: async () => result([]),
      collectProviders: () => providers,
      getRoutesForStop: lookup,
      getStopAlerts: lookup,
      getFacilities: lookup,
    } as unknown as TransitOrchestrator;
    return createPlaceTransit(ctx, orchestrator);
  }

  it("lists the lines of a station once, asking a shared board for one of its stops", async () => {
    const line = (shortName: string) => ({ id: shortName, shortName, longName: "", mode: "rail" });
    const lines = ["S11", "ICE 859", "ICE 16", "RE 9", "26416", ""].map(line);
    const lookup = vi.fn(async (id: string) =>
      result(id.startsWith("mo:") ? lines : [line("RE9"), line("S1 59418")]),
    );
    const at = ["mo:1", "mo:2", "ms:1", "ms:2"].map((id) => ({ ...nth(stops, 0), id }));
    const source = {
      attribution: [],
      capabilities: { stationBoards: true },
      getDepartures: vi.fn(),
    };
    const api = linked(
      lookup,
      at.map((stop) => ({ ...stop, provider: stop.id.slice(0, 2) })),
      [
        { ...source, prefix: "mo:" },
        { ...source, prefix: "ms:", getRoutesForStop: vi.fn() },
      ] as unknown as TransitProvider[],
    );
    const { data } = await api.getMergedRoutes({ lat: 50.775, lng: 6.084, name: "Aachen Central" });
    expect(lookup.mock.calls.map(([id]) => id).sort()).toEqual(["mo:1", "ms:1", "ms:2"]);
    expect(data.map((route) => route.shortName)).toEqual(["ICE", "RE 9", "S1", "S11"]);
  });

  it.each(Object.keys(panels) as (keyof typeof panels)[])(
    "%s keeps what one stop answered and marks the panel incomplete when another stop failed",
    async (panel) => {
      const api = linked(async (id) => {
        if (id.startsWith("mo:")) throw new Error("upstream failed");
        return result([]);
      });
      const response = await api[panel]({ lat: 50.775, lng: 6.084, name: "Aachen Central" });
      expect(response.freshness.isPartial).toBe(true);
    },
  );

  it.each(Object.entries(panels) as [keyof typeof panels, (typeof panels)[keyof typeof panels]][])(
    "%s rejects when every linked stop's lookup failed",
    async (panel, [, what]) => {
      const api = linked(async () => {
        throw new Error("upstream failed");
      });
      await expect(api[panel]({ lat: 50.775, lng: 6.084, name: "Aachen Central" })).rejects.toThrow(
        `Transit ${what} sources unavailable`,
      );
    },
  );

  it("asks a source whose stops share a station's board for its alerts once", async () => {
    const lookup = vi.fn(async (_id: string) => result([]));
    const [first] = stops as [TransitStop];
    const source = {
      prefix: "ms:",
      capabilities: { stationBoards: true },
      getAlertsForStop: vi.fn(),
    } as unknown as TransitProvider;
    const platforms = [first, { ...first, id: "ms:platform", lat: first.lat + 0.001 }];
    const api = linked(lookup, platforms, [source]);
    await api.getMergedAlerts({ lat: 50.775, lng: 6.084, name: "Aachen Central" });
    expect(lookup.mock.calls).toEqual([["ms:root", expect.anything()]]);
  });
});
