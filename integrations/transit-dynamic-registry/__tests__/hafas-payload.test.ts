import { classifyProviderFailure } from "@openmapx/integration-framework";
import { beforeEach, describe, expect, it, vi } from "vitest";
import departuresFixture from "../__fixtures__/hafas-departures.json";
import nearbyFixture from "../__fixtures__/hafas-nearby.json";
import type { RegistryEntry } from "../registry-types";

const client = vi.hoisted(() => ({
  nearby: vi.fn(),
  locations: vi.fn(),
  departures: vi.fn(),
  arrivals: vi.fn(),
  journeys: vi.fn(),
  trip: vi.fn(),
}));
const createClient = vi.hoisted(() => vi.fn(() => client));
vi.mock("hafas-client", () => ({ createClient }));

const { createHafasMgateAdapter } = await import("../hafas-mgate");
const hafasMgateAdapter = createHafasMgateAdapter();

let sequence = 0;
function entry(): RegistryEntry {
  sequence += 1;
  return {
    id: `de/test-${sequence}-hafas-mgate`,
    slug: "vbb",
    prefix: "vbb:",
    protocol: "hafasMgate",
    options: { endpoint: "https://hafas.test/mgate" },
    supportedLanguages: ["de"],
    timezone: "Europe/Berlin",
    coverage: { bbox: [13, 52, 14, 53], tiers: [] },
  } as unknown as RegistryEntry;
}

beforeEach(() => {
  client.nearby.mockReset();
  client.locations.mockReset();
  client.departures.mockReset();
  client.arrivals.mockReset();
  client.journeys.mockReset();
  client.trip.mockReset();
});

describe("HAFAS payload validation", () => {
  it("maps documented nearby stops and passes the radius to hafas-client", async () => {
    client.nearby.mockResolvedValue(nearbyFixture);

    const stops = await hafasMgateAdapter.getStopsNearby(entry(), 52.5137, 13.4745, 399.6);

    expect(stops.map((stop) => [stop.id, stop.lat, stop.lng])).toEqual([
      ["vbb:900000120001", 52.513616, 13.475298],
      ["vbb:900000120540", 52.512339, 13.470174],
    ]);
    expect(client.nearby).toHaveBeenCalledWith(
      { type: "location", latitude: 52.5137, longitude: 13.4745 },
      { results: 30, distance: 400 },
    );
  });

  it("drops a stop without a location instead of placing it at null island", async () => {
    const [first, second] = nearbyFixture;
    client.nearby.mockResolvedValue([{ ...first, location: undefined }, second]);

    const stops = await hafasMgateAdapter.getStopsNearby(entry(), 52.5, 13.4, 400);

    expect(stops.map((stop) => stop.id)).toEqual(["vbb:900000120540"]);
  });

  it("reports a failed nearby lookup instead of answering no stops", async () => {
    const upstream = Object.assign(new Error("HAFAS: SERVER_ERROR"), { code: "SERVER_ERROR" });
    client.nearby.mockRejectedValue(upstream);

    const failure = await hafasMgateAdapter
      .getStopsNearby(entry(), 52.5, 13.4, 400)
      .catch((error: unknown) => error);

    expect((failure as Error).message).toBe("HAFAS nearby stops unavailable");
    expect(classifyProviderFailure(failure)).toBe("upstream_5xx");
  });

  it("maps a documented departure board and requests the stop's window", async () => {
    client.departures.mockResolvedValue(departuresFixture);

    const board = await hafasMgateAdapter.getDepartures(entry(), "vbb:900000024101", 30);

    expect(board.departures.map((d) => [d.route.shortName, d.scheduledAt, d.canceled])).toEqual([
      ["S9", "2017-12-17T19:32:00+01:00", false],
      ["S5", "2017-12-17T19:33:00+01:00", true],
    ]);
    expect(board.dataAsOf).toBe("2017-12-17T18:30:00.000Z");
    expect(client.departures).toHaveBeenCalledWith("900000024101", {
      duration: 30,
      results: 500,
      remarks: true,
    });
  });

  it("leaves out what an endpoint lists beyond the asked time", async () => {
    const at = (minutes: number) => ({
      tripId: `trip-${minutes}`,
      plannedWhen: new Date(Date.now() + minutes * 60_000).toISOString(),
      line: { name: "10", product: "tram" },
    });
    client.departures.mockResolvedValue([at(5), at(29), at(31), at(300)]);
    client.arrivals.mockResolvedValue([at(5), at(300)]);

    const departures = await hafasMgateAdapter.getDepartures(entry(), "vbb:900000024101", 30);
    const arrivals = await hafasMgateAdapter.getArrivals?.(entry(), "vbb:900000024101", 30);

    expect(departures.departures.map((d) => d.tripId)).toEqual(["vbb:trip-5", "vbb:trip-29"]);
    expect(arrivals?.departures.map((d) => d.tripId)).toEqual(["vbb:trip-5"]);
  });

  it("keeps timed departures and drops one with neither a planned nor current time", async () => {
    const [first, second] = departuresFixture.departures;
    client.departures.mockResolvedValue({
      departures: [{ ...first, when: null, plannedWhen: null }, second],
    });

    const board = await hafasMgateAdapter.getDepartures(entry(), "vbb:900000024101", 30);

    expect(board.departures.map((d) => d.route.shortName)).toEqual(["S5"]);
  });

  it("leaves out what an endpoint lists after the requested minutes", async () => {
    const now = new Date("2017-12-17T18:30:00Z");
    vi.useFakeTimers({ now });
    client.departures.mockResolvedValue(departuresFixture);
    client.arrivals.mockResolvedValue({ arrivals: departuresFixture.departures });

    const { departures } = await hafasMgateAdapter.getDepartures(entry(), "vbb:900000024101", 2);
    const arrivals = await hafasMgateAdapter.getArrivals?.(entry(), "vbb:900000024101", 2);
    vi.useRealTimers();

    expect(departures.map((d) => d.route.shortName)).toEqual(["S9"]);
    expect(arrivals?.departures.map((d) => d.route.shortName)).toEqual(["S9"]);
  });

  it.each([
    ["a board without departures", { realtimeDataUpdatedAt: 1 }],
    ["departures without times", { departures: [{ tripId: "1|2" }] }],
  ])("reports %s as an invalid payload", async (_case, result) => {
    client.departures.mockResolvedValue(result);

    const failure = await hafasMgateAdapter
      .getDepartures(entry(), "vbb:900000024101", 30)
      .catch((error: unknown) => error);

    expect(classifyProviderFailure(failure)).toBe("invalid_payload");
  });

  it("keeps the library error on a failed arrivals board and reports a malformed one", async () => {
    client.arrivals.mockRejectedValue(
      Object.assign(new Error("HAFAS: SERVER_ERROR"), { code: "SERVER_ERROR" }),
    );
    const failure = await hafasMgateAdapter
      .getArrivals(entry(), "vbb:900000024101", 30)
      .catch((error: unknown) => error);
    expect((failure as Error).message).toBe("HAFAS timetable unavailable");
    expect(classifyProviderFailure(failure)).toBe("upstream_5xx");

    client.arrivals.mockResolvedValue({ arrivals: [{ tripId: "1|2" }] });
    const malformed = await hafasMgateAdapter
      .getArrivals(entry(), "vbb:900000024101", 30)
      .catch((error: unknown) => error);
    expect(classifyProviderFailure(malformed)).toBe("invalid_payload");
  });

  it("treats NOT_FOUND for a caller's stop as bad input and on a nearby lookup as a failure", async () => {
    const notFound = () => Object.assign(new Error("HAFAS: LOCATION"), { code: "NOT_FOUND" });
    client.departures.mockRejectedValue(notFound());
    client.arrivals.mockRejectedValue(notFound());
    client.nearby.mockRejectedValue(notFound());

    for (const call of [
      () => hafasMgateAdapter.getDepartures(entry(), "vbb:000000000", 30),
      () => hafasMgateAdapter.getArrivals(entry(), "vbb:000000000", 30),
    ]) {
      const failure = await call().catch((error: unknown) => error);
      expect((failure as Error).message).toBe("Unknown HAFAS stop identifier");
      expect(classifyProviderFailure(failure)).toBe("input");
    }
    const nearby = await hafasMgateAdapter
      .getStopsNearby(entry(), 52.5, 13.4, 400)
      .catch((error: unknown) => error);
    expect(classifyProviderFailure(nearby)).toBe("connection");
  });

  it("treats hafas-client's INVALID_REQUEST for a malformed caller stop id as bad input", async () => {
    const { HafasInvalidRequestError, byErrorCode } = (await import(
      // @ts-expect-error hafas-client ships no types for its error module
      "hafas-client/lib/errors.js"
    )) as {
      HafasInvalidRequestError: new (message: string, hafasCode: string, props: object) => Error;
      byErrorCode: Record<string, { message: string }>;
    };
    const parameter = () =>
      new HafasInvalidRequestError(byErrorCode.PARAMETER?.message ?? "", "PARAMETER", {});
    expect(parameter()).toMatchObject({ code: "INVALID_REQUEST", hafasCode: "PARAMETER" });
    client.departures.mockRejectedValue(parameter());
    client.arrivals.mockRejectedValue(parameter());
    client.nearby.mockRejectedValue(parameter());

    for (const call of [
      () => hafasMgateAdapter.getDepartures(entry(), "vbb:not a stop", 30),
      () => hafasMgateAdapter.getArrivals(entry(), "vbb:not a stop", 30),
    ]) {
      const failure = await call().catch((error: unknown) => error);
      expect(classifyProviderFailure(failure)).toBe("input");
    }
    const nearby = await hafasMgateAdapter
      .getStopsNearby(entry(), 52.5, 13.4, 400)
      .catch((error: unknown) => error);
    expect(classifyProviderFailure(nearby)).toBe("connection");
  });

  it("searches stops only and rejects matches without coordinates", async () => {
    client.locations.mockResolvedValue([
      { type: "location", address: "Somewhere 1", latitude: 52.5, longitude: 13.4 },
      ...nearbyFixture,
    ]);

    const stops = await hafasMgateAdapter.searchByName?.(entry(), "Frankfurter", 5);

    expect(stops?.map((stop) => stop.id)).toEqual(["vbb:900000120001", "vbb:900000120540"]);
    expect(client.locations).toHaveBeenCalledWith("Frankfurter", {
      results: 5,
      stops: true,
      addresses: false,
      poi: false,
    });

    client.locations.mockResolvedValue([{ type: "stop", id: "900000000001", name: "No place" }]);
    const failure = await hafasMgateAdapter
      .searchByName?.(entry(), "No place", 5)
      .catch((error: unknown) => error);
    expect(classifyProviderFailure(failure)).toBe("invalid_payload");
  });
});

describe("HAFAS client ownership", () => {
  it("reuses a client within a generation and builds new ones for the next", async () => {
    client.nearby.mockResolvedValue([]);
    const first = entry();
    const replacement = { ...first, options: { endpoint: "https://replacement.test/mgate" } };
    createClient.mockClear();

    const generation = createHafasMgateAdapter();
    await generation.getStopsNearby(first, 52.5, 13.4, 100);
    await generation.getStopsNearby(first, 52.5, 13.4, 100);
    await createHafasMgateAdapter().getStopsNearby(replacement, 52.5, 13.4, 100);

    const endpoints = (createClient.mock.calls as unknown as Array<[{ endpoint?: string }]>).map(
      ([profile]) => profile.endpoint,
    );
    expect(endpoints).toEqual(["https://hafas.test/mgate", "https://replacement.test/mgate"]);
  });
});

describe("HAFAS protocol version", () => {
  it.each([
    ["the catalogue's version", "at/vvt-hafas-mgate", { ver: "1.77" }, "1.77"],
    ["a known version where VVT's entry states none", "at/vvt-hafas-mgate", {}, "1.45"],
    ["no version for an entry without a known one", "de/other-hafas-mgate", {}, undefined],
  ])("sends %s", async (_label, id, options, expected) => {
    client.nearby.mockResolvedValue([]);
    const base = entry();
    createClient.mockClear();

    await createHafasMgateAdapter().getStopsNearby(
      { ...base, id, options: { ...base.options, ...options } } as RegistryEntry,
      47.26,
      11.4,
      100,
    );

    const [[profile]] = createClient.mock.calls as unknown as [[{ ver?: string }]];
    expect(profile.ver).toBe(expected);
  });
});

describe("HAFAS journeys and trips without coordinates", () => {
  const stop = (id: string, latitude?: number) => ({
    id,
    name: `Stop ${id}`,
    ...(latitude === undefined ? {} : { location: { latitude, longitude: 13.4 } }),
  });
  const leg = (from: ReturnType<typeof stop>, to: ReturnType<typeof stop>) => ({
    origin: from,
    destination: to,
    departure: "2026-03-10T10:00:00+01:00",
    arrival: "2026-03-10T10:20:00+01:00",
    line: { id: "u2", name: "U2", product: "subway" },
    tripId: "trip-1",
  });

  it("leaves out a journey with a leg that cannot be placed", async () => {
    client.journeys.mockResolvedValue({
      journeys: [
        { legs: [leg(stop("a", 52.5), stop("b"))] },
        { legs: [leg(stop("a", 52.5), stop("c", 52.6))] },
      ],
    });

    const plan = await hafasMgateAdapter.planJourney(
      entry(),
      52.5,
      13.4,
      52.6,
      13.4,
      "2026-03-10",
      "09:00",
      false,
      2,
    );

    expect(plan?.itineraries).toHaveLength(1);
    expect(plan?.itineraries[0]?.legs[0]?.to).toMatchObject({ lat: 52.6, lng: 13.4 });
  });

  it("places walking legs whose ends are addresses with top-level coordinates", async () => {
    // hafas-client's shapes: a stop nests its coordinates under `location`, an
    // address or POI is itself a `location` with top-level coordinates.
    const origin = {
      type: "location",
      address: "Alexanderplatz 1",
      latitude: 52.5219,
      longitude: 13.4132,
    };
    const destination = {
      type: "location",
      id: "900980720",
      poi: true,
      name: "Fernsehturm",
      latitude: 52.5208,
      longitude: 13.4094,
    };
    const station = (id: string, latitude: number, longitude: number) => ({
      type: "stop",
      id,
      name: `Stop ${id}`,
      location: { type: "location", id, latitude, longitude },
    });
    const a = station("900100003", 52.5216, 13.4115);
    const b = station("900100005", 52.5206, 13.4096);
    client.journeys.mockResolvedValue({
      journeys: [
        {
          legs: [
            {
              origin,
              destination: a,
              departure: "2026-03-10T09:58:00+01:00",
              arrival: "2026-03-10T10:00:00+01:00",
              walking: true,
            },
            leg(a as unknown as ReturnType<typeof stop>, b as unknown as ReturnType<typeof stop>),
            {
              origin: b,
              destination,
              departure: "2026-03-10T10:20:00+01:00",
              arrival: "2026-03-10T10:23:00+01:00",
              walking: true,
            },
          ],
        },
      ],
    });

    const plan = await hafasMgateAdapter.planJourney(
      entry(),
      52.5219,
      13.4132,
      52.5208,
      13.4094,
      "2026-03-10",
      "09:00",
    );

    const legs = plan?.itineraries[0]?.legs ?? [];
    expect(legs.map((l) => l.mode)).toEqual(["walking", "subway", "walking"]);
    expect(legs.map((l) => l.durationSeconds)).toEqual([120, undefined, 180]);
    expect(legs[0]?.from).toMatchObject({ lat: 52.5219, lng: 13.4132 });
    expect(legs[0]?.to).toMatchObject({ lat: 52.5216, lng: 13.4115, stopId: "vbb:900100003" });
    expect(legs[2]?.to).toMatchObject({ name: "Fernsehturm", lat: 52.5208, lng: 13.4094 });
    // A POI's id is not a stop id.
    expect(legs[2]?.to?.stopId).toBeUndefined();
  });

  it.each([
    ["a transfer window", { transfer: true }, undefined],
    ["check-in", { checkin: true }, undefined],
    ["a missing line", { walking: false }, undefined],
    ["reversed times", { arrival: "2026-03-10T09:59:00+01:00" }, undefined],
    ["an invalid arrival", { arrival: "invalid" }, undefined],
    [
      "only the departure updated",
      {
        plannedDeparture: "2026-03-10T09:00:00Z",
        departure: "2026-03-10T09:04:00Z",
        departureDelay: 240,
        plannedArrival: "2026-03-10T09:05:00Z",
        arrival: "2026-03-10T09:05:00Z",
        arrivalDelay: null,
      },
      300,
    ],
    [
      "only the arrival updated",
      {
        plannedDeparture: "2026-03-10T09:00:00Z",
        departure: "2026-03-10T09:00:00Z",
        departureDelay: null,
        plannedArrival: "2026-03-10T09:05:00Z",
        arrival: "2026-03-10T09:09:00Z",
        arrivalDelay: 240,
      },
      300,
    ],
    [
      "two live times, including an on-time departure",
      {
        plannedDeparture: "2026-03-10T09:00:00Z",
        departure: "2026-03-10T09:00:00Z",
        departureDelay: 0,
        plannedArrival: "2026-03-10T09:05:00Z",
        arrival: "2026-03-10T09:06:00Z",
        arrivalDelay: 60,
      },
      360,
    ],
    [
      "an unpaired live departure and scheduled arrival",
      { plannedArrival: "2026-03-10T10:20:00+01:00", arrivalDelay: null },
      undefined,
    ],
    [
      "a mix of planned and live times",
      { arrival: null, plannedArrival: "2026-03-10T09:20:00Z" },
      undefined,
    ],
    [
      "a planned pair",
      {
        arrival: null,
        plannedDeparture: "2026-03-10T09:18:00Z",
        plannedArrival: "2026-03-10T10:20:00+01:00",
      },
      120,
    ],
  ] as const)("uses only the walk's own times for %s", async (_, fields, seconds) => {
    const { origin, destination, departure, arrival } = leg(stop("a", 52.5), stop("b", 52.6));
    const walk = { origin, destination, departure, arrival, walking: true, ...fields };
    client.journeys.mockResolvedValue({ journeys: [{ legs: [walk] }] });
    const plan = await hafasMgateAdapter.planJourney(
      entry(),
      52.5,
      13.4,
      52.6,
      13.4,
      "2026-03-10",
      "09:00",
    );
    const legs = plan?.itineraries[0]?.legs;
    expect(legs).toHaveLength(1);
    expect(legs?.[0]?.durationSeconds).toBe(seconds);
  });

  it("answers no plan when no journey can be placed", async () => {
    client.journeys.mockResolvedValue({ journeys: [{ legs: [leg(stop("a"), stop("b"))] }] });

    expect(
      await hafasMgateAdapter.planJourney(entry(), 52.5, 13.4, 52.6, 13.4, "2026-03-10", "09:00"),
    ).toBeNull();
  });

  it("keeps a stopover without coordinates in a trip, unplaced", async () => {
    client.trip.mockResolvedValue({
      trip: {
        id: "trip-1",
        stopovers: [{ stop: stop("a", 52.5) }, { stop: stop("b") }, { stop: stop("c", 52.6) }],
      },
    });

    const trip = await hafasMgateAdapter.getTrip?.(entry(), "vbb:trip-1");

    expect(trip?.stops.map((s) => [s.stopId, s.lat])).toEqual([
      ["vbb:a", 52.5],
      ["vbb:b", undefined],
      ["vbb:c", 52.6],
    ]);
  });
});

describe("HAFAS client profile", () => {
  /** The profile hafas-client gets for a catalogue entry with these options. */
  async function profileFor(id: string, options: Record<string, unknown>) {
    client.nearby.mockResolvedValue([]);
    createClient.mockClear();
    const adapter = createHafasMgateAdapter();
    await adapter.getStopsNearby({ ...entry(), id, options }, 47.8, 13, 400);
    return (createClient.mock.calls as unknown as [Record<string, unknown>][])[0]?.[0];
  }

  it("uses the address an operator moved its endpoint to", async () => {
    const profile = await profileFor("at/svv-hafas-mgate", {
      endpoint: "https://fahrplan.salzburg-verkehr.at/bin/mgate.exe",
    });
    expect(profile?.endpoint).toBe("https://fahrplan.salzburg-verkehr.at/hamm/gate/");
  });

  it("keeps an address the catalogue has since changed", async () => {
    const endpoint = "https://fahrplan.salzburg-verkehr.at/next/";
    expect((await profileFor("at/svv-hafas-mgate", { endpoint }))?.endpoint).toBe(endpoint);
  });

  it("adds the products an entry leaves out", async () => {
    const profile = await profileFor("dk/rejseplanen-hafas-mgate", {
      products: [{ id: "s-tog", bitmasks: [16], name: "S-Tog" }],
    });
    expect(profile?.products).toEqual([
      expect.objectContaining({ id: "s-tog", mode: "train", bitmasks: [16] }),
      expect.objectContaining({ id: "bus", mode: "bus", bitmasks: [32, 64, 128, 256] }),
      expect.objectContaining({ id: "ferry", mode: "watercraft", bitmasks: [512] }),
      expect.objectContaining({ id: "metro", mode: "train", bitmasks: [1024] }),
      expect.objectContaining({ id: "tram", mode: "train", bitmasks: [2048] }),
    ]);
  });

  it("moves a class from the product an entry files it under by mistake", async () => {
    const profile = await profileFor("de/nvv-hafas-mgate", {
      products: [
        { id: "regional", bitmasks: [4], name: "Regionalzug" },
        { id: "tram", bitmasks: [4, 32], name: "Tram" },
      ],
    });
    expect(profile?.products).toEqual([
      expect.objectContaining({ id: "tram", bitmasks: [32] }),
      expect.objectContaining({ id: "regional-train", bitmasks: [4] }),
    ]);
  });

  it("sends Hannover's endpoint the plain stop id", async () => {
    const profile = await profileFor("de/gvh-hafas-mgate", {});
    const formatStation = profile?.formatStation as (id: string) => unknown;
    expect(formatStation("de:03241:11")).toEqual({ type: "S", lid: "de:03241:11" });
  });

  it("states a protocol version only where the entry has none", async () => {
    expect((await profileFor("us/bart-hafas-mgate", {}))?.ver).toBe("1.40");
    expect((await profileFor("us/bart-hafas-mgate", { ver: "1.50" }))?.ver).toBe("1.50");
  });
});
