import { nth } from "@openmapx/integration-framework/testing";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

let mockFetch: ReturnType<typeof vi.fn>;

// iRail has module-level stationsCache. We use vi.resetModules() + dynamic import
// to get a fresh module each test.
beforeEach(() => {
  vi.resetModules();
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The URL the first fetch call requested. */
function firstFetchUrl(): string {
  const [url] = nth(mockFetch.mock.calls, 0);
  assert(typeof url === "string", "fetch was not called with a URL string");
  return url;
}

function mockOk(data: unknown) {
  return Response.json(data);
}

function mockNotOk() {
  return { ok: false, status: 500 } as Response;
}

const SAMPLE_STATIONS = [
  {
    id: "BE.NMBS.008814001",
    name: "Brussels-South/Brussels-Midi",
    standardname: "Brussel-Zuid/Bruxelles-Midi",
    locationX: "4.336531",
    locationY: "50.835707",
  },
  {
    id: "BE.NMBS.008821006",
    name: "Leuven",
    standardname: "Leuven",
    locationX: "4.71566",
    locationY: "50.88143",
  },
  {
    id: "BE.NMBS.008891009",
    name: "Antwerp-Central",
    standardname: "Antwerpen-Centraal",
    locationX: "4.421101",
    locationY: "51.2172",
  },
];

function mockStationsResponse() {
  mockFetch.mockResolvedValueOnce(mockOk({ station: SAMPLE_STATIONS }));
}

async function loadModule() {
  return import("./provider.js");
}

describe("irail provider", () => {
  describe("getStops", () => {
    it("filters by distance and returns ir: prefixed stops with mode=rail", async () => {
      mockStationsResponse();

      const { getStops } = await loadModule();
      // Brussels-South is at (50.835707, 4.336531)
      // Use a narrow area around Brussels-South
      const stops = await getStops(50.835, 4.336, 5000);

      expect(stops.map((stop) => stop.id)).toEqual(["ir:BE.NMBS.008814001"]);
      const bxl = stops.find((s) => s.id === "ir:BE.NMBS.008814001");
      expect(bxl).toBeDefined();
      expect(bxl?.name).toBe("Brussel-Zuid/Bruxelles-Midi");
      expect(bxl?.lat).toBeCloseTo(50.835707);
      expect(bxl?.lng).toBeCloseTo(4.336531);
      expect(bxl?.modes).toEqual(["rail"]);
      expect(bxl?.provider).toBe("irail");
    });

    it("uses cache on second call", async () => {
      mockStationsResponse();

      const mod = await loadModule();
      await mod.getStops(50.8, 4.3, 100000);
      const cached = await mod.getStops(51.0, 4.4, 100000);
      expect(cached.map((stop) => stop.id)).toEqual([
        "ir:BE.NMBS.008814001",
        "ir:BE.NMBS.008821006",
        "ir:BE.NMBS.008891009",
      ]);
      expect(nth(mockFetch.mock.calls, 0)[0]).toContain("/v1/stations?");

      // Should only fetch once — cache is used for second call
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("getStopById", () => {
    it("returns stop by ID from cached stations", async () => {
      mockStationsResponse();

      const { getStopById } = await loadModule();
      const stop = await getStopById("ir:BE.NMBS.008814001");

      expect(stop).not.toBeNull();
      expect(stop?.id).toBe("ir:BE.NMBS.008814001");
      expect(stop?.name).toBe("Brussel-Zuid/Bruxelles-Midi");
    });

    it("returns null for unknown ID", async () => {
      mockStationsResponse();

      const { getStopById } = await loadModule();
      const stop = await getStopById("ir:UNKNOWN");

      expect(stop).toBeNull();
    });
  });

  describe("searchByName", () => {
    it.each([
      ["part of the local name", "Zuid", "Brussel-Zuid/Bruxelles-Midi"],
      ["the English name", "Antwerp-Central", "Antwerpen-Centraal"],
      [
        "both languages in the other order",
        "Bruxelles-Midi - Brussel-Zuid",
        "Brussel-Zuid/Bruxelles-Midi",
      ],
      ["other spelling", "LEUVÉN", "Leuven"],
    ])("finds a station by %s", async (_case, query, name) => {
      mockStationsResponse();

      const { searchByName } = await loadModule();

      expect((await searchByName(query)).map((stop) => stop.name)).toEqual([name]);
    });
  });

  describe("getDepartures", () => {
    it("maps delay in seconds and canceled flag", async () => {
      // First call: getAllStations (for the cache — getDepartures doesn't call it but just in case)
      // Actually getDepartures calls fetchLiveboard directly, no station fetch needed

      const epochSeconds = Math.floor(Date.now() / 1000) + 300; // 5 minutes from now

      mockFetch.mockResolvedValueOnce(
        mockOk({
          departures: {
            departure: [
              {
                time: String(epochSeconds),
                delay: "120", // 120 seconds
                vehicle: "BE.NMBS.IC1234",
                vehicleinfo: { shortname: "IC 1234", type: "IC", number: "1234" },
                station: "Antwerp-Central",
                stationinfo: { name: "Antwerp-Central", standardname: "Antwerpen-Centraal" },
                platform: "3",
                canceled: "0",
                occupancy: { name: "low" },
              },
              {
                time: String(epochSeconds + 60),
                delay: "0",
                vehicle: "BE.NMBS.S86581",
                vehicleinfo: { shortname: "S8 6581", type: "S8", number: "6581" },
                station: "Zottegem",
                stationinfo: { name: "Zottegem", standardname: "Zottegem" },
                platform: "?",
                canceled: "1",
              },
            ],
          },
        }),
      );

      const { getDepartures } = await loadModule();
      const deps = await getDepartures("ir:BE.NMBS.008814001", 30);

      expect(deps).toHaveLength(2);

      // First departure: 120s delay
      expect(nth(deps, 0).delaySeconds).toBe(120);
      expect(nth(deps, 0).expectedAt).toBe(new Date((epochSeconds + 120) * 1000).toISOString());
      expect(nth(deps, 0).platform).toBe("3");
      expect(nth(deps, 0).canceled).toBe(false);
      expect(nth(deps, 0).occupancy).toBe("low");
      expect(nth(deps, 0).route.mode).toBe("rail");
      expect(nth(deps, 0).route.id).toBe("ir:BE.NMBS.IC1234");
      expect(nth(deps, 0).route.shortName).toBe("IC 1234");
      expect(nth(deps, 0).headsign).toBe("Antwerpen-Centraal");
      expect(nth(deps, 0).tripId).toBe(`ir:BE.NMBS.IC1234@${epochSeconds}`);

      // Second departure: a canceled suburban train without a platform
      expect(nth(deps, 1).canceled).toBe(true);
      expect(nth(deps, 1).platform).toBeUndefined();
      expect(nth(deps, 1).route.shortName).toBe("S8");
      expect(nth(deps, 1).serviceInfo?.trainNumber).toBe("6581");
      expect(nth(deps, 1).delaySeconds).toBeUndefined();
    });

    it("strips ir: prefix before API call", async () => {
      mockFetch.mockResolvedValueOnce(mockOk({ departures: { departure: [] } }));

      const { getDepartures } = await loadModule();
      await getDepartures("ir:BE.NMBS.008814001", 30);

      const fetchUrl = firstFetchUrl();
      expect(fetchUrl).toContain("id=BE.NMBS.008814001");
      expect(fetchUrl).not.toContain("ir%3A");
    });

    it("reports a non-ok response as unavailable instead of no departures", async () => {
      mockFetch.mockResolvedValueOnce(mockNotOk());

      const { getDepartures } = await loadModule();

      await expect(getDepartures("stop-1", 30)).rejects.toThrow("iRail timetable unavailable");
    });
  });

  describe("getArrivals", () => {
    it("fetches arrivals with arrdep=arrival", async () => {
      const epochSeconds = Math.floor(Date.now() / 1000) + 300;

      mockFetch.mockResolvedValueOnce(
        mockOk({
          arrivals: {
            arrival: [
              {
                time: String(epochSeconds),
                delay: "0",
                vehicle: "BE.NMBS.IC9999",
                station: "Brussels-South",
                stationinfo: { name: "Brussels-South" },
                canceled: "0",
              },
            ],
          },
        }),
      );

      const { getArrivals } = await loadModule();
      const arrivals = await getArrivals("ir:BE.NMBS.008814001", 30);

      expect(arrivals).toHaveLength(1);

      // Verify arrdep=arrival was sent
      const fetchUrl = firstFetchUrl();
      expect(fetchUrl).toContain("arrdep=arrival");
    });
  });

  describe("getVehicleJourney", () => {
    it("strips ir: prefix and returns journey with stops", async () => {
      const depTime = Math.floor(Date.now() / 1000) + 600;
      const arrTime = depTime - 120;

      mockFetch.mockResolvedValueOnce(
        mockOk({
          vehicle: "BE.NMBS.IC1234",
          vehicleinfo: { shortname: "IC 1234", type: "IC", number: "1234" },
          stops: {
            stop: [
              {
                stationinfo: {
                  id: "BE.NMBS.008814001",
                  name: "Brussels-South/Brussels-Midi",
                  standardname: "Brussel-Zuid/Bruxelles-Midi",
                  locationX: "4.336531",
                  locationY: "50.835707",
                },
                scheduledDepartureTime: String(depTime),
                scheduledArrivalTime: String(arrTime),
                delay: "60",
                arrivalDelay: "180",
                platform: "5",
                canceled: "0",
                left: "1",
              },
            ],
          },
          occupancy: { name: "medium" },
        }),
      );

      const { getVehicleJourney } = await loadModule();
      const journey = await getVehicleJourney("ir:BE.NMBS.IC1234");

      // Verify ir: prefix stripped from API call
      const fetchUrl = firstFetchUrl();
      expect(fetchUrl).toContain("id=BE.NMBS.IC1234");
      expect(fetchUrl).not.toContain("ir%3A");

      expect(journey).not.toBeNull();
      if (!journey) throw new Error("journey was null");
      expect(journey.id).toBe("ir:BE.NMBS.IC1234");
      expect(journey.name).toBe("IC 1234");
      expect(journey.provider).toBe("irail");
      expect(journey.occupancy).toBe("medium");
      expect(journey.stops).toHaveLength(1);

      const stop = journey.stops[0];
      if (!stop) throw new Error("stop was undefined");
      expect(stop.stopId).toBe("ir:BE.NMBS.008814001");
      expect(stop.name).toBe("Brussel-Zuid/Bruxelles-Midi");
      expect(stop.platform).toBe("5");
      expect(stop.delaySeconds).toBe(60);
      expect(stop.departed).toBe(true);
      expect(stop.canceled).toBe(false);
      // Expected times should include the delay
      expect(stop.expectedDeparture).toBe(new Date((depTime + 60) * 1000).toISOString());
      expect(stop.expectedArrival).toBe(new Date((arrTime + 180) * 1000).toISOString());
    });

    // Leaves Oostende at 23:09 and calls in Brussels at 00:20 the day after.
    const run = (setsOff: string) => ({
      vehicle: "BE.NMBS.IC522",
      stops: {
        stop: [
          {
            stationinfo: SAMPLE_STATIONS[0],
            scheduledDepartureTime: String(Date.parse(setsOff) / 1000),
          },
        ],
      },
    });
    it.each([
      [
        "that calls after midnight to the day it set off",
        "2026-12-25T00:20:00+01:00",
        ["251226", "241226"],
      ],
      ["to the day it calls on", "2026-12-25T23:59:00+01:00", ["251226"]],
    ])("opens a train %s", async (_case, calledAt, dates) => {
      mockFetch.mockImplementation(async (url: string) => {
        const day = new URL(url).searchParams.get("date")?.slice(0, 2);
        return mockOk(run(`2026-12-${day}T23:09:00+01:00`));
      });
      const { getVehicleJourney } = await loadModule();

      const journey = await getVehicleJourney(`ir:BE.NMBS.IC522@${Date.parse(calledAt) / 1000}`);

      const asked = mockFetch.mock.calls.map(([url]) => new URL(String(url)).searchParams);
      expect(asked.map((params) => params.get("id"))).toEqual(dates.map(() => "BE.NMBS.IC522"));
      expect(asked.map((params) => params.get("date"))).toEqual(dates);
      const day = dates.at(-1)?.slice(0, 2);
      expect(journey?.stops[0]?.scheduledDeparture).toBe(`2026-12-${day}T22:09:00.000Z`);
    });

    it("reports a failed lookup as unavailable and an unknown vehicle as none", async () => {
      mockFetch.mockResolvedValueOnce(mockNotOk());
      const { getVehicleJourney } = await loadModule();
      await expect(getVehicleJourney("ir:test")).rejects.toThrow("iRail vehicle unavailable");

      mockFetch.mockResolvedValueOnce(new Response("not found", { status: 404 }));
      await expect(getVehicleJourney("ir:test")).resolves.toBeNull();
    });
  });

  describe("planConnections", () => {
    it("finds nearest stations and returns trip plan", async () => {
      // First call: getAllStations
      mockStationsResponse();

      const depEpoch = Math.floor(new Date("2026-03-10T10:00:00Z").getTime() / 1000);
      const arrEpoch = Math.floor(new Date("2026-03-10T10:57:00Z").getTime() / 1000);

      // Second call: connections API
      mockFetch.mockResolvedValueOnce(
        mockOk({
          connection: [
            {
              duration: 3420,
              departure: {
                time: String(depEpoch),
                stationinfo: { locationY: "50.835707", locationX: "4.336531" },
                vehicle: "BE.NMBS.IC1234",
              },
              arrival: {
                time: String(arrEpoch),
                stationinfo: { locationY: "50.88143", locationX: "4.71566" },
              },
              vias: { number: "0" },
            },
          ],
        }),
      );

      const { planConnections } = await loadModule();
      const plan = await planConnections(
        50.835,
        4.336, // near Brussels-South
        50.881,
        4.715, // near Leuven
        new Date("2026-03-10T09:00:00Z"),
      );

      expect(plan).not.toBeNull();
      if (!plan) throw new Error("plan was null");
      expect(plan.from.name).toBe("Brussel-Zuid/Bruxelles-Midi");
      expect(plan.to.name).toBe("Leuven");
      expect(plan.itineraries).toHaveLength(1);

      const itin = plan.itineraries[0];
      if (!itin) throw new Error("itin was undefined");
      expect(itin.duration).toBe(3420);
      expect(itin.transfers).toBe(0);
      expect(itin.legs).toHaveLength(1);
      expect(nth(itin.legs, 0).mode).toBe("rail");
    });

    it("builds multi-leg itinerary when vias are present", async () => {
      // First call: getAllStations
      mockStationsResponse();

      const depEpoch = Math.floor(new Date("2026-03-10T10:00:00Z").getTime() / 1000);
      const viaArrEpoch = depEpoch + 1200; // 20 min later
      const viaDepEpoch = viaArrEpoch + 120; // 2 min transfer
      const arrEpoch = viaDepEpoch + 1800; // 30 min later

      // Second call: connections API with via
      mockFetch.mockResolvedValueOnce(
        mockOk({
          connection: [
            {
              duration: 3120,
              departure: {
                time: String(depEpoch),
                stationinfo: { locationY: "50.835707", locationX: "4.336531" },
                vehicle: "BE.NMBS.IC1234",
              },
              arrival: {
                time: String(arrEpoch),
                stationinfo: { locationY: "51.2172", locationX: "4.421101" },
              },
              vias: {
                number: "1",
                via: [
                  {
                    station: "Leuven",
                    stationinfo: {
                      id: "BE.NMBS.008821006",
                      locationY: "50.88143",
                      locationX: "4.71566",
                    },
                    arrival: { time: String(viaArrEpoch) },
                    departure: { time: String(viaDepEpoch), vehicle: "BE.NMBS.IC5678" },
                  },
                ],
              },
            },
          ],
        }),
      );

      const { planConnections } = await loadModule();
      const plan = await planConnections(
        50.835,
        4.336,
        51.217,
        4.421,
        new Date("2026-03-10T09:00:00Z"),
      );

      expect(plan).not.toBeNull();
      if (!plan) throw new Error("plan was null");
      expect(plan.itineraries).toHaveLength(1);

      const itin = plan.itineraries[0];
      if (!itin) throw new Error("itin was undefined");
      expect(itin.transfers).toBe(1); // One via = one transfer
      expect(itin.legs).toHaveLength(2); // Brussels -> Leuven, Leuven -> Antwerpen

      // First leg: origin -> via
      expect(nth(itin.legs, 0).from.name).toBe("Brussel-Zuid/Bruxelles-Midi");
      expect(nth(itin.legs, 0).to.name).toBe("Leuven");

      // Second leg: via -> destination
      expect(nth(itin.legs, 1).from.name).toBe("Leuven");
    });

    it("builds legs through multiple vias", async () => {
      mockStationsResponse();

      const depEpoch = Math.floor(new Date("2026-03-10T10:00:00Z").getTime() / 1000);
      const via1Arr = depEpoch + 1200;
      const via1Dep = via1Arr + 120;
      const via2Arr = via1Dep + 600;
      const via2Dep = via2Arr + 120;
      const arrEpoch = via2Dep + 600;

      mockFetch.mockResolvedValueOnce(
        mockOk({
          connection: [
            {
              duration: 3660,
              departure: {
                time: String(depEpoch),
                stationinfo: { locationY: "50.835707", locationX: "4.336531" },
                vehicle: "BE.NMBS.IC1234",
              },
              arrival: {
                time: String(arrEpoch),
                stationinfo: { locationY: "51.2172", locationX: "4.421101" },
              },
              vias: {
                number: "2",
                via: [
                  {
                    station: "Leuven",
                    stationinfo: {
                      id: "BE.NMBS.008821006",
                      locationY: "50.88143",
                      locationX: "4.71566",
                    },
                    arrival: { time: String(via1Arr) },
                    departure: { time: String(via1Dep), vehicle: "BE.NMBS.IC2222" },
                  },
                  {
                    station: "Mechelen",
                    stationinfo: {
                      id: "BE.NMBS.008821001",
                      locationY: "51.0175",
                      locationX: "4.4832",
                    },
                    arrival: { time: String(via2Arr) },
                    departure: { time: String(via2Dep), vehicle: "BE.NMBS.IC3333" },
                  },
                ],
              },
            },
          ],
        }),
      );

      const { planConnections } = await loadModule();
      const plan = await planConnections(
        50.835,
        4.336,
        51.217,
        4.421,
        new Date("2026-03-10T09:00:00Z"),
      );

      expect(plan).not.toBeNull();
      if (!plan) throw new Error("plan was null");
      const itin = plan.itineraries[0];
      if (!itin) throw new Error("itin was undefined");
      expect(itin.transfers).toBe(2);
      expect(itin.legs.map((leg) => [leg.from.name, leg.to.name])).toEqual([
        ["Brussel-Zuid/Bruxelles-Midi", "Leuven"],
        ["Leuven", "Mechelen"],
        ["Mechelen", "Antwerpen-Centraal"],
      ]);
    });

    it("reports a failed connections request instead of answering no plan", async () => {
      mockStationsResponse();
      mockFetch.mockRejectedValueOnce(new Error("network error"));

      const { planConnections } = await loadModule();
      await expect(
        planConnections(50.835, 4.336, 50.881, 4.715, new Date("2026-03-10T09:00:00Z")),
      ).rejects.toThrow("iRail connections unavailable");
    });

    it("returns null outside Belgium without calling iRail", async () => {
      const { planConnections } = await loadModule();
      expect(await planConnections(0, 0, 1, 1, new Date("2026-03-10T09:00:00Z"))).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("serves the previous station list when the daily refresh is malformed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-11-10T08:00:00Z"));
        mockStationsResponse();
        const { getStops } = await loadModule();
        expect(await getStops(50.835, 4.336, 5000)).toHaveLength(1);

        for (const malformed of [{ station: [] }, { stations: "none" }]) {
          vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
          mockFetch.mockResolvedValueOnce(mockOk(malformed));
          const stops = await getStops(50.835, 4.336, 5000);
          expect(stops.map((s) => s.id)).toEqual(["ir:BE.NMBS.008814001"]);
        }
        expect(mockFetch).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects an empty station list instead of caching it", async () => {
      mockFetch.mockResolvedValueOnce(mockOk({ station: [] }));
      mockStationsResponse();

      const { getStops } = await loadModule();
      await expect(getStops(50.835, 4.336, 5000)).rejects.toMatchObject({
        code: "invalid_payload",
      });
      const stops = await getStops(50.835, 4.336, 5000);
      expect(stops.map((s) => s.id)).toEqual(["ir:BE.NMBS.008814001"]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});
