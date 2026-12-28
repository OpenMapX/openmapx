import { captureTransitLegStops, itineraryTransferRisk } from "@openmapx/core/navigation";
import { integrationManifestSchema } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  nth,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "./index";
import manifestJson from "./manifest.json";

const manifest = integrationManifestSchema.parse(manifestJson);

const start = "2026-10-25T02:15:00+02:00";
const end = "2026-10-25T02:30:00+02:00";
const place = (name: string, lat = 48.1, lon = 11.5) => ({
  name,
  lat,
  lon,
  stop: { gtfsId: `feed:${name}` },
});
function payload() {
  return {
    data: {
      planConnection: {
        routingErrors: [],
        edges: [
          {
            node: {
              start,
              end,
              duration: 900,
              numberOfTransfers: 0,
              walkDistance: 12,
              legs: [
                {
                  mode: "BUS",
                  start: { scheduledTime: start, estimated: null },
                  end: { scheduledTime: end, estimated: null },
                  from: place("A"),
                  to: place("B", 48.2, 11.6),
                  route: { shortName: "42", longName: null, color: "ff0000" },
                  trip: { gtfsId: "feed:trip" },
                  // A night bus: its service day is the day before.
                  tripOnServiceDate: {
                    serviceDate: "2026-10-24",
                    realTimeTripState: { canceled: true, updated: true },
                  },
                  legGeometry: { points: "_p~iF~ps|U_ulLnnqC_mqNvxq`@" },
                  stopCalls: [
                    { __typename: "StopCall" },
                    { __typename: "StopCall" },
                    { __typename: "StopCall" },
                  ],
                },
              ],
            },
          },
        ],
      },
    },
  };
}
function fixture(
  endpoint = "http://otp.one:8080",
  response: () => unknown = payload,
  onPolicyCheck: () => Promise<void> = async () => {},
) {
  let denied = new Set<string>();
  const http = fakeHttpClient((req) =>
    String((req.body as { query: string }).query).includes("OtpReadiness")
      ? { data: { __typename: "QueryType" } }
      : response(),
  );
  const ctx = createMockIntegrationContext({
    id: "transit-otp",
    manifest,
    config: { endpoint, controlledEndpoint: endpoint },
    http,
  });
  const shutdown: (() => Promise<void>)[] = [];
  setup({
    ...ctx,
    onShutdown: (fn) => shutdown.push(fn),
    getDisallowedSourceIds: async () => {
      await onPolicyCheck();
      return denied;
    },
  });
  const provider = ctx.registered.transit[0];
  if (!provider?.planTrip || !provider.getVehicleJourney)
    throw new Error("OTP planner not registered");
  return {
    ctx,
    http,
    plan: provider.planTrip.bind(provider),
    journey: provider.getVehicleJourney.bind(provider),
    shutdown: () => Promise.all(shutdown.map((fn) => fn())),
    deny: () => {
      denied = new Set(["otp"]);
    },
  };
}
const request = {
  from: { lat: 48.1, lng: 11.5 },
  to: { lat: 48.2, lng: 11.6 },
  departureTime: start,
};
afterEach(() => vi.unstubAllGlobals());
describe("self-hosted generated OTP planning", () => {
  it.each([undefined, "", "  ", "https://planner.example"])(
    "stays unconfigured without a service or confirmed endpoint (%s)",
    async (endpoint) => {
      const http = fakeHttpClient();
      const ctx = createMockIntegrationContext({
        id: "transit-otp",
        manifest,
        config: { endpoint },
        http,
      });
      setup(ctx);
      expect(await nth(ctx.registered.healthChecks, 0)()).toEqual({ status: "unconfigured" });
      expect(ctx.registered.transit).toHaveLength(0);
      expect(http.calls).toHaveLength(0);
    },
  );
  it("registers without network, maps modern validated data and credits its source", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("global fetch forbidden");
      }),
    );
    const f = fixture();
    expect(f.http.calls).toHaveLength(0);
    const result = await f.plan(request);
    expect(nth(nth(result.data, 0).itineraries, 0)).toMatchObject({
      duration: 900,
      startTime: "2026-10-25T00:15:00.000Z",
      endTime: "2026-10-25T00:30:00.000Z",
      transfers: 0,
      walkDistance: 12,
      legs: [
        {
          mode: "bus",
          tripId: "otp:2026-10-24|feed:trip",
          from: { stopId: "otp:feed:A" },
          cancelled: true,
          realtime: true,
          _intermediateStopCount: 1,
          route: { shortName: "42", longName: "", color: "ff0000" },
        },
      ],
    });
    expect(nth(nth(nth(result.data, 0).itineraries, 0).legs, 0).geometry.coordinates).toHaveLength(
      3,
    );
    expect(result.attributions.length).toBeGreaterThan(0);
    expect(f.http.calls).toHaveLength(1);
    expect(nth(f.http.calls, 0).body).toMatchObject({
      variables: { dateTime: { earliestDeparture: start }, first: 3 },
    });
  });
  it("uses latestArrival with the full supplied offset and mapped mode preferences", async () => {
    const f = fixture();
    await f.plan({
      ...request,
      arrivalTime: end,
      modes: ["REGIONAL_RAIL", "SUBURBAN", "TRAM", "COACH"],
      numItineraries: 5,
    });
    expect(nth(f.http.calls, 0).body).toMatchObject({
      variables: {
        dateTime: { latestArrival: end },
        first: 5,
        modes: {
          direct: ["WALK"],
          transit: { transit: [{ mode: "RAIL" }, { mode: "TRAM" }, { mode: "BUS" }] },
        },
      },
    });
  });
  it("isolates endpoints and lifetime across two setups", async () => {
    const a = fixture();
    const b = fixture("http://otp.two:8080");
    await a.plan(request);
    await b.plan(request);
    await a.shutdown();
    await expect(a.plan(request)).rejects.toThrow("OTP request cancelled");
    await b.plan(request);
    expect(nth(a.http.calls, 0).url).toBe("http://otp.one:8080/otp/gtfs/v1");
    expect(nth(b.http.calls, 0).url).toBe("http://otp.two:8080/otp/gtfs/v1");
  });
  it("recovers after a failed initial health probe", async () => {
    const f = fixture();
    const post = vi.spyOn(f.http, "postResponse");
    post.mockRejectedValueOnce(new Error("starting"));
    expect(await nth(f.ctx.registered.healthChecks, 0)()).toMatchObject({ status: "down" });
    expect(await nth(f.ctx.registered.healthChecks, 0)()).toEqual({ status: "up" });
    expect((await f.plan(request)).data).toHaveLength(1);
  });
  it("retains D-ticket exclusion and distinguishes genuine no-journey from routing failure", async () => {
    const f = fixture();
    expect((await f.plan({ ...request, deutschlandticketOnly: true })).data).toEqual([]);
    expect(f.http.calls).toHaveLength(0);
    const empty = fixture(undefined, () => ({
      data: { planConnection: { edges: [], routingErrors: [] } },
    }));
    expect(nth((await empty.plan(request)).data, 0).itineraries).toEqual([]);
    const fail = fixture(undefined, () => ({
      data: { planConnection: { edges: [], routingErrors: [{ code: "NO_TRANSIT_CONNECTION" }] } },
    }));
    await expect(fail.plan(request)).rejects.toThrow(/^OTP /);
  });
  it.each(["coordinate", "timestamp", "polyline", "null-leg", "missing-plan", "negative-duration"])(
    "rejects malformed canonical data: %s",
    async (problem) => {
      const data = payload();
      const itinerary = nth(data.data.planConnection.edges, 0).node;
      const leg = nth(itinerary.legs, 0);
      if (problem === "coordinate") leg.from.lat = 100;
      if (problem === "timestamp") leg.start.scheduledTime = "invalid";
      if (problem === "polyline") leg.legGeometry.points = "?";
      if (problem === "null-leg") Object.assign(itinerary, { legs: [null] });
      if (problem === "missing-plan") Object.assign(data.data, { planConnection: null });
      if (problem === "negative-duration") itinerary.duration = -1;
      await expect(fixture(undefined, () => data).plan(request)).rejects.toThrow(/^OTP /);
    },
  );
  it("fails before network on denied sources or invalid input", async () => {
    const f = fixture();
    f.deny();
    await expect(f.plan(request)).rejects.toThrow("OTP source denied");
    expect(f.http.calls).toHaveLength(0);
    const g = fixture();
    await expect(g.plan({ ...request, departureTime: "2026-10-25T02:15:00" })).rejects.toThrow(
      "OTP invalid request",
    );
    expect(g.http.calls).toHaveLength(0);
  });
});

describe("OTP routing diagnostics", () => {
  it("retains an explicitly better walking itinerary instead of treating the diagnostic as acquisition failure", async () => {
    const response = payload();
    Object.assign(response.data.planConnection, {
      routingErrors: [{ code: "WALKING_BETTER_THAN_TRANSIT" }],
    });
    nth(nth(response.data.planConnection.edges, 0).node.legs, 0).mode = "WALK";
    const result = await fixture(undefined, () => response).plan(request);
    expect(nth(result.data, 0).itineraries).toHaveLength(1);
  });
});

describe("OTP walks between two rides", () => {
  it("counts a walk of five minutes against a change of four", async () => {
    const response = payload();
    const { node } = nth(response.data.planConnection.edges, 0);
    const ride = nth(node.legs, 0);
    const planned = (minute: string) => ({ scheduledTime: at(minute), estimated: null });
    node.legs = [
      ride,
      { ...ride, mode: "WALK", start: planned("30"), end: planned("35") },
      { ...ride, start: planned("34"), end: planned("50") },
    ];
    const result = await fixture("http://otp.one:8080", () => response).plan(request);
    const { legs } = nth(nth(result.data, 0).itineraries, 0);
    expect(legs.map((leg) => leg.durationSeconds)).toEqual([undefined, 300, undefined]);
    expect(itineraryTransferRisk(legs)).toEqual({ bufferSeconds: -60, level: "missed" });
  });
});
describe("OTP result realtime evidence", () => {
  it("marks empty and excluded plans as having no realtime data", async () => {
    const excluded = await fixture().plan({ ...request, deutschlandticketOnly: true });
    expect(excluded.freshness.hasRealtimeData).toBe(false);
    const empty = await fixture(undefined, () => ({
      data: { planConnection: { edges: [], routingErrors: [] } },
    })).plan(request);
    expect(empty.freshness.hasRealtimeData).toBe(false);
  });
  it.each(["scheduled", "walking", "estimated", "updated", "cancelled"])(
    "derives realtime evidence from retained %s legs",
    async (kind) => {
      const data = payload();
      const leg = nth(nth(data.data.planConnection.edges, 0).node.legs, 0);
      Object.assign(leg, {
        tripOnServiceDate: {
          serviceDate: "2026-10-24",
          realTimeTripState: { canceled: kind === "cancelled", updated: kind === "updated" },
        },
      });
      if (kind === "walking") {
        leg.mode = "WALK";
        Object.assign(leg, { tripOnServiceDate: null });
      }
      if (kind === "estimated")
        Object.assign(leg.start, { estimated: { time: start, delay: "PT0S" } });
      const result = await fixture(undefined, () => data).plan(request);
      expect(result.freshness.hasRealtimeData).toBe(
        ["estimated", "updated", "cancelled"].includes(kind),
      );
      expect(nth(nth(nth(result.data, 0).itineraries, 0).legs, 0).realtime).toBe(
        ["estimated", "updated", "cancelled"].includes(kind),
      );
    },
  );
});

const rideId = "otp:2026-10-24|feed:trip";
const at = (minute: string) => `2026-10-25T02:${minute}:00+02:00`;
function call(id: string, minute: string, estimate: string | null = null) {
  const time = estimate && { time: at(estimate) };
  return {
    schedule: {
      time: { __typename: "ArrivalDepartureTime", arrival: at(minute), departure: at(minute) },
    },
    realTime: time && { arrival: time, departure: time },
    stopLocation: {
      __typename: "Stop",
      gtfsId: `feed:${id}`,
      name: id,
      lat: 48.1 as number | null,
      lon: 11.5,
      platformCode: null as string | null,
    } as Record<string, unknown>,
  };
}
function journeyPayload() {
  const stopCalls = [
    call("0", "05"),
    call("A", "15", "17"),
    call("M", "20", "20"),
    call("B", "30"),
  ];
  return {
    data: {
      trip: {
        route: { shortName: "N42", longName: "Night bus" },
        onServiceDate: { stopCalls },
        stoptimesForDate: stopCalls.map((_, i) => ({
          realtimeState: i === 2 ? "CANCELED" : "UPDATED",
        })),
      },
    },
  };
}

describe("OTP stops of a ride", () => {
  it("lists the stops of the planned ride on its service day", async () => {
    const f = fixture(undefined, journeyPayload);
    const { data, attributions, freshness } = await f.journey(rideId);
    expect(nth(f.http.calls, 0).body).toMatchObject({
      variables: { id: "feed:trip", date: "2026-10-24", day: "20261024" },
    });
    expect(data).toMatchObject({ id: rideId, name: "N42", provider: "otp" });
    expect(data?.stops).toMatchObject([
      { stopId: "otp:feed:0", canceled: false },
      {
        stopId: "otp:feed:A",
        name: "A",
        lat: 48.1,
        lng: 11.5,
        scheduledDeparture: "2026-10-25T00:15:00.000Z",
        expectedDeparture: "2026-10-25T00:17:00.000Z",
        delaySeconds: 120,
        canceled: false,
      },
      { stopId: "otp:feed:M", scheduledArrival: "2026-10-25T00:20:00.000Z", canceled: true },
      { stopId: "otp:feed:B", canceled: false },
    ]);
    // OTP calls the stop that is left out punctual, and knows nothing live about the last one.
    for (const i of [2, 3]) {
      expect(data?.stops[i]?.expectedArrival).toBeUndefined();
      expect(data?.stops[i]?.delaySeconds).toBeUndefined();
    }
    expect(freshness.hasRealtimeData).toBe(true);
    expect(attributions.length).toBeGreaterThan(0);

    const plan = nth((await fixture().plan(request)).data, 0);
    const { legs } = nth(plan.itineraries, 0);
    const captures = captureTransitLegStops(legs, { [rideId]: data?.stops }, 0);
    expect(captures).toMatchObject([{ tripId: rideId, status: "captured" }]);
    expect(nth(captures, 0).stops.map((stop) => stop.name)).toEqual(["A", "M", "B"]);
  });
  it("keeps a stop without a usable position or fixed times in the list", async () => {
    const response = journeyPayload();
    const calls = response.data.trip.onServiceDate.stopCalls;
    nth(calls, 0).stopLocation.lat = null;
    nth(calls, 1).stopLocation.lat = 100;
    Object.assign(nth(calls, 2), {
      schedule: { time: { __typename: "TimeWindow" } },
      realTime: null,
      stopLocation: { __typename: "Location", gtfsId: "feed:zone", areaName: "Zone" },
    });
    Object.assign(nth(calls, 3), {
      schedule: null,
      stopLocation: { __typename: "LocationGroup", gtfsId: "feed:group", areaName: null },
    });
    // A list of another length says nothing about these stops.
    response.data.trip.stoptimesForDate.pop();
    const { data } = await fixture(undefined, () => response).journey(rideId);
    expect(data?.stops.map(({ name, lat, canceled }) => [name, lat, canceled])).toEqual([
      ["0", undefined, false],
      ["A", undefined, false],
      ["Zone", undefined, false],
      ["", undefined, false],
    ]);
    expect(data?.stops[2]?.scheduledArrival).toBeUndefined();
  });
  it.each([
    ["an unknown trip", { trip: null }],
    ["a day without the trip", { trip: { ...journeyPayload().data.trip, onServiceDate: null } }],
    [
      "a trip without stops",
      { trip: { ...journeyPayload().data.trip, onServiceDate: { stopCalls: [] } } },
    ],
  ])("has no stops for %s", async (_, data) => {
    const result = await fixture(undefined, () => ({ data })).journey(rideId);
    expect(result.data).toBeNull();
    expect(result.freshness.hasRealtimeData).toBe(false);
  });
  it.each([
    ["OTP invalid response", { data: { trip: { route: null } } }],
    ["OTP GraphQL request failed", { data: null, errors: [{ message: "private detail" }] }],
  ])("reports %s", async (message, response) => {
    await expect(fixture(undefined, () => response).journey(rideId)).rejects.toThrow(message);
  });
  it.each([
    "otp:feed:trip",
    "otp:2026-02-30|feed:trip",
    "otp:20261024|feed:trip",
    "otp:2026-10-24|trip",
    "other:2026-10-24|feed:trip",
    `otp:2026-10-24|feed:${"x".repeat(200)}`,
  ])("refuses %s without a request and without blaming the server", async (id) => {
    const f = fixture();
    await expect(f.journey(id)).rejects.toMatchObject({ code: "invalid_request" });
    expect(f.http.calls).toHaveLength(0);
  });
  it.each([
    ["feed:a|b/ü 1:2", "2026-10-24", "otp:2026-10-24|feed:a|b/ü 1:2"],
    ["feed:trip", "24 October", "otp:feed:trip"],
    ["feed:trip", null, "otp:feed:trip"],
    // The day would make the id too long for navigation, which then could not start.
    [`feed:${"x".repeat(115)}`, "2026-10-24", `otp:feed:${"x".repeat(115)}`],
  ])("gives trip %s on %s the id %s", async (gtfsId, serviceDate, id) => {
    const response = payload();
    Object.assign(nth(nth(response.data.planConnection.edges, 0).node.legs, 0), {
      trip: { gtfsId },
      tripOnServiceDate: serviceDate && { serviceDate, realTimeTripState: null },
    });
    const plan = nth((await fixture(undefined, () => response).plan(request)).data, 0);
    expect(nth(nth(plan.itineraries, 0).legs, 0).tripId).toBe(id);
    if (!id.includes("|")) return;
    const f = fixture(undefined, journeyPayload);
    await f.journey(id);
    expect(nth(f.http.calls, 0).body).toMatchObject({ variables: { id: gtfsId } });
  });
});

describe("OTP publication fences at every policy await", () => {
  it.each(
    [
      { load: "plan" as const, awaits: 5 },
      { load: "journey" as const, awaits: 4 },
    ].flatMap(({ load, awaits }) =>
      Array.from({ length: awaits }, (_, i) => i + 1).flatMap((boundary) =>
        ["retire", "deny"].map((action) => ({ load, boundary, action })),
      ),
    ),
  )("prevents $load publication after $action at boundary $boundary", async (fence) => {
    const { load, boundary, action } = fence;
    let checks = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(undefined, load === "plan" ? payload : journeyPayload, async () => {
      if (++checks === boundary) await held;
    });
    const result = load === "plan" ? f.plan(request) : f.journey(rideId);
    const assertion = expect(result).rejects.toThrow(
      action === "retire" ? "OTP request cancelled" : "OTP source denied",
    );
    try {
      await vi.waitFor(() => expect(checks).toBe(boundary));
      if (action === "retire") await f.shutdown();
      else f.deny();
      release();
      await assertion;
      expect(f.http.calls).toHaveLength(boundary <= 2 ? 0 : 1);
    } finally {
      release();
    }
  });
});
