import type { TemporalCapabilities } from "@openmapx/core";
import type { TripPlanRequest } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type { TripItinerary, TripPlan } from "@openmapx/mobility-core/transit";
import { assert, describe, expect, it, vi } from "vitest";
import { planTransitChain, selectItinerary } from "../chain-plan.js";

const COLOGNE = { lat: 50.94, lng: 6.96 };
const BONN = { lat: 50.73, lng: 7.1 };
const AACHEN = { lat: 50.77, lng: 6.08 };

const CAPABILITIES: TemporalCapabilities = {
  tripDepartAt: "native",
  tripArriveBy: "native",
  dwell: "emulated",
  waypointDepartAfter: "emulated",
  waypointArriveBy: "emulated",
  timeDependentTravel: "native",
};

function itinerary(
  start: string,
  end: string,
  overrides: Partial<TripItinerary> = {},
): TripItinerary {
  return {
    duration: (Date.parse(end) - Date.parse(start)) / 1000,
    startTime: start,
    endTime: end,
    transfers: 0,
    walkDistance: 0,
    legs: [],
    ...overrides,
  };
}

function result(itineraries: TripItinerary[]): MobilityResult<TripPlan | null> {
  return {
    data: {
      from: { name: "", ...COLOGNE },
      to: { name: "", ...BONN },
      itineraries,
      provider: "transit-motis-local",
    },
    attributions: [],
    freshness: { fetchedAt: new Date().toISOString() },
  } as unknown as MobilityResult<TripPlan | null>;
}

function transitLeg(overrides: Record<string, unknown>) {
  return {
    mode: "RAIL",
    from: { name: "A", lat: 0, lng: 0 },
    to: { name: "B", lat: 0, lng: 0 },
    geometry: { type: "LineString", coordinates: [] },
    ...overrides,
  } as unknown as TripItinerary["legs"][number];
}

describe("selectItinerary", () => {
  const options = [
    itinerary("2026-09-01T09:10:00Z", "2026-09-01T10:00:00Z"),
    itinerary("2026-09-01T09:20:00Z", "2026-09-01T09:50:00Z"),
  ];

  it("prefers the provider's first option when no deadline binds", () => {
    expect(selectItinerary(options, null)).toBe(options[0]);
  });

  it("picks the first option that still meets a deadline", () => {
    expect(selectItinerary(options, Date.parse("2026-09-01T09:55:00Z"))).toBe(options[1]);
  });

  it("falls back to the earliest arrival when nothing meets the deadline", () => {
    expect(selectItinerary(options, Date.parse("2026-09-01T09:00:00Z"))).toBe(options[1]);
  });

  it("returns null for an empty list", () => {
    expect(selectItinerary([], null)).toBeNull();
  });
});

describe("planTransitChain", () => {
  it("calls the planner once per segment, chaining departure times through dwell", async () => {
    const calls: { from: unknown; to: unknown; departureTime?: string }[] = [];
    const planTrip = vi.fn(async (request: TripPlanRequest) => {
      calls.push({
        from: request.from,
        to: request.to,
        departureTime: request.departureTime,
      });
      const departure = Date.parse(request.departureTime as string);
      return result([
        itinerary(
          new Date(departure + 10 * 60_000).toISOString(),
          new Date(departure + 40 * 60_000).toISOString(),
        ),
      ]);
    });

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, { dwellSeconds: 1800 }, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(planTrip).toHaveBeenCalledTimes(2);
    expect(calls[0]).toMatchObject({ from: COLOGNE, to: BONN });
    // Segment one arrives 40 min after departure, dwells 30 min, so segment two
    // is asked for 70 min after the anchor.
    const firstDeparture = nth(calls, 0).departureTime;
    const secondDeparture = nth(calls, 1).departureTime;
    assert.isDefined(firstDeparture, "segment one was asked without a departure time");
    assert.isDefined(secondDeparture, "segment two was asked without a departure time");
    expect(Date.parse(secondDeparture)).toBe(
      Date.parse(firstDeparture) + 40 * 60_000 + 30 * 60_000,
    );
    expect(plan.segments).toHaveLength(2);
    expect(nth(plan.segments, 0).boardingWaitSeconds).toBe(600);
    expect(plan.warnings).toEqual([]);
  });

  it("goes on from a stop on foot when the car or bike stayed at the first one", async () => {
    const accessModes = async (modes: Partial<TripPlanRequest>) => {
      const planTrip = vi.fn(async (_request: TripPlanRequest) =>
        result([itinerary("2026-09-01T08:00:00Z", "2026-09-01T09:00:00Z")]),
      );
      await planTransitChain({
        waypoints: [COLOGNE, BONN, AACHEN],
        schedules: [null, null, null],
        anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
        baseRequest: modes,
        planTrip,
        capabilities: CAPABILITIES,
      });
      return planTrip.mock.calls.map(([request]) => [
        request.preTransitModes?.[0],
        request.directModes?.[0],
      ]);
    };
    const car = { preTransitModes: ["CAR_PARKING"], directModes: ["CAR"] };
    expect(await accessModes(car)).toEqual([
      ["CAR_PARKING", "CAR"],
      [undefined, "WALK"],
    ]);
    const bike = { preTransitModes: ["BIKE"], directModes: ["BIKE"] };
    expect(await accessModes({ ...bike, postTransitModes: ["BIKE"] })).toEqual([
      ["BIKE", "BIKE"],
      ["BIKE", "BIKE"],
    ]);
    expect(await accessModes({})).toEqual([
      [undefined, "WALK"],
      [undefined, "WALK"],
    ]);
  });

  it("asks for arrival times on a backward solve, walking from the destination", async () => {
    const arrivals: (string | undefined)[] = [];
    const planTrip = vi.fn(async (request: TripPlanRequest) => {
      arrivals.push(request.arrivalTime);
      const arrival = Date.parse(request.arrivalTime as string);
      return result([
        itinerary(
          new Date(arrival - 40 * 60_000).toISOString(),
          new Date(arrival - 5 * 60_000).toISOString(),
        ),
      ]);
    });

    await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, { dwellSeconds: 600 }, null],
      anchor: { kind: "arriveBy", wallClock: "2026-09-01T18:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(planTrip).toHaveBeenCalledTimes(2);
    const [first, second] = arrivals;
    assert.isDefined(first, "the first plan had no arrival time");
    assert.isDefined(second, "the second plan had no arrival time");
    expect(Date.parse(second)).toBeLessThan(Date.parse(first));
  });

  it("reports the realtime arrival delay per segment", async () => {
    const planTrip = vi.fn(async () =>
      result([
        itinerary("2026-09-01T09:10:00Z", "2026-09-01T09:50:00Z", {
          legs: [
            transitLeg({
              startTime: "2026-09-01T09:10:00Z",
              endTime: "2026-09-01T09:50:00Z",
              scheduledStartTime: "2026-09-01T09:10:00Z",
              scheduledEndTime: "2026-09-01T09:44:00Z",
            }),
          ],
        }),
      ]),
    );

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN],
      schedules: [null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(nth(plan.segments, 0).delaySeconds).toBe(360);
  });

  it("warns when a chosen leg is cancelled", async () => {
    const planTrip = vi.fn(async () =>
      result([
        itinerary("2026-09-01T09:10:00Z", "2026-09-01T09:50:00Z", {
          legs: [
            transitLeg({
              startTime: "2026-09-01T09:10:00Z",
              endTime: "2026-09-01T09:50:00Z",
              cancelled: true,
            }),
          ],
        }),
      ]),
    );

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN],
      schedules: [null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.warnings).toContainEqual({ kind: "cancelled-leg", segmentIndex: 0 });
  });

  it("warns when the provider could not honour a hard requirement", async () => {
    const planTrip = vi.fn(async () =>
      result([
        itinerary("2026-09-01T09:10:00Z", "2026-09-01T09:50:00Z", {
          invalidRequirements: ["wheelchairRequired"],
        }),
      ]),
    );

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN],
      schedules: [null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.warnings).toContainEqual({
      kind: "unmet-requirement",
      segmentIndex: 0,
      requirements: ["wheelchairRequired"],
    });
  });

  it("retains the planner even when the first segment is empty", async () => {
    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip: async () => result([]),
      capabilities: CAPABILITIES,
    });
    expect(plan.provider).toBe("transit-motis-local");
    expect(plan.segments).toEqual([]);
  });

  it("stops the chain and reports no-connection when a segment is empty", async () => {
    const planTrip = vi.fn(async (request: TripPlanRequest) =>
      request.to.lat === BONN.lat
        ? result([itinerary("2026-09-01T09:10:00Z", "2026-09-01T09:50:00Z")])
        : result([]),
    );

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.warnings).toContainEqual({ kind: "no-connection", segmentIndex: 1 });
    expect(plan.schedule.violations).toContainEqual({
      kind: "unreachable",
      fromIndex: 1,
      toIndex: 2,
    });
    expect(plan.segments).toHaveLength(1);
  });

  it("reports no-connection on a backward solve when a segment is empty", async () => {
    const planTrip = vi.fn(async (request: TripPlanRequest) => {
      if (request.to.lat === BONN.lat) return result([]);
      const arrival = Date.parse(request.arrivalTime as string);
      return result([
        itinerary(
          new Date(arrival - 40 * 60_000).toISOString(),
          new Date(arrival - 5 * 60_000).toISOString(),
        ),
      ]);
    });

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "arriveBy", wallClock: "2026-09-01T18:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.warnings).toContainEqual({ kind: "no-connection", segmentIndex: 0 });
    expect(plan.schedule.violations).toContainEqual({
      kind: "unreachable",
      fromIndex: 0,
      toIndex: 1,
    });
    expect(plan.segments).toHaveLength(1);
  });

  it.each([
    ["departAt", { kind: "departAt", wallClock: "2026-09-01T09:00" }],
    ["arriveBy", { kind: "arriveBy", wallClock: "2026-09-01T18:00" }],
  ] as const)(
    "fails rather than report a planner failure as unreachable (%s)",
    async (_, anchor) => {
      const outage = new Error("transit planner unavailable");
      const planTrip = vi.fn(async () => {
        throw outage;
      });

      await expect(
        planTransitChain({
          waypoints: [COLOGNE, BONN, AACHEN],
          schedules: [null, null, null],
          anchor,
          baseRequest: {},
          planTrip,
          capabilities: CAPABILITIES,
        }),
      ).rejects.toBe(outage);
    },
  );

  it("warns when a provider returns a segment that departs before the previous one lands", async () => {
    let call = 0;
    const planTrip = vi.fn(async () => {
      call += 1;
      return call === 1
        ? result([itinerary("2026-09-01T09:10:00Z", "2026-09-01T10:00:00Z")])
        : // Departs 09:45, before the first segment lands at 10:00.
          result([itinerary("2026-09-01T09:45:00Z", "2026-09-01T10:30:00Z")]);
    });

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.warnings).toContainEqual({
      kind: "missed-connection",
      afterSegmentIndex: 0,
      overlapSeconds: 900,
    });
  });

  it("reports a deadline the chain cannot meet as a late arrival", async () => {
    const planTrip = vi.fn(async (request: TripPlanRequest) => {
      const departure = Date.parse(request.departureTime as string);
      return result([
        itinerary(
          new Date(departure).toISOString(),
          new Date(departure + 3 * 3_600_000).toISOString(),
        ),
      ]);
    });

    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN],
      // 09:00 in Europe/Berlin is 07:00 UTC; a three-hour leg lands at 10:00 UTC.
      schedules: [null, { arriveBy: "2026-09-01T09:30", timeZone: "UTC" }],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      planTrip,
      capabilities: CAPABILITIES,
    });

    expect(plan.schedule.violations).toContainEqual(
      expect.objectContaining({ kind: "late-arrival", waypointIndex: 1 }),
    );
  });

  it("carries the shared planning preferences onto every segment", async () => {
    const requests: TripPlanRequest[] = [];
    const planTrip = vi.fn(async (request: TripPlanRequest) => {
      requests.push(request);
      const departure = Date.parse(request.departureTime as string);
      return result([
        itinerary(
          new Date(departure).toISOString(),
          new Date(departure + 30 * 60_000).toISOString(),
        ),
      ]);
    });

    await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: { modes: ["BUS", "RAIL"], wheelchairRequired: true },
      planTrip,
      capabilities: CAPABILITIES,
      numItinerariesPerSegment: 3,
    });

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.modes).toEqual(["BUS", "RAIL"]);
      expect(request.wheelchairRequired).toBe(true);
      expect(request.numItineraries).toBe(3);
    }
  });
});

describe("backward actual transit times", () => {
  const base = {
    waypoints: [COLOGNE, BONN],
    schedules: [{ timeZone: "UTC" }, { timeZone: "UTC" }],
    anchor: { kind: "arriveBy" as const, wallClock: "2026-09-01T10:00" },
    baseRequest: {},
    capabilities: CAPABILITIES,
  };

  it("reports the actual late arrival and exact shortfall", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () => result([itinerary("2026-09-01T09:30:00Z", "2026-09-01T10:30:00Z")]),
    });
    expect(plan.schedule.arrival).toBe("2026-09-01T10:30:00+00:00");
    expect(plan.schedule.totalTravelSeconds).toBe(3600);
    expect(plan.schedule.violations).toContainEqual({
      kind: "late-arrival",
      waypointIndex: 1,
      requiredBy: "2026-09-01T10:00:00+00:00",
      earliestArrival: "2026-09-01T10:30:00+00:00",
      shortfallSeconds: 1800,
    });
  });

  it("preserves early arrival without adding destination waiting", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () => result([itinerary("2026-09-01T09:00:00Z", "2026-09-01T09:50:00Z")]),
    });
    expect(plan.schedule.arrival).toBe("2026-09-01T09:50:00+00:00");
    expect(plan.schedule.totalTravelSeconds).toBe(3000);
    expect(plan.schedule.totalWaitSeconds).toBe(0);
    expect(plan.schedule.violations).toEqual([]);
  });

  it("selects an on-time alternative instead of the provider's first late service", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () =>
        result([
          itinerary("2026-09-01T09:30:00Z", "2026-09-01T10:30:00Z"),
          itinerary("2026-09-01T09:00:00Z", "2026-09-01T09:55:00Z"),
        ]),
    });
    expect(nth(plan.segments, 0).itinerary.endTime).toBe("2026-09-01T09:55:00Z");
  });

  it("uses the stricter final waypoint deadline for requests and violations", async () => {
    const planTrip = vi.fn(async (_request: TripPlanRequest) =>
      result([itinerary("2026-09-01T09:00:00Z", "2026-09-01T09:50:00Z")]),
    );
    const plan = await planTransitChain({
      ...base,
      schedules: [{ timeZone: "UTC" }, { timeZone: "UTC", arriveBy: "2026-09-01T09:45" }],
      planTrip,
    });
    expect(nth(planTrip.mock.calls, 0)[0]).toMatchObject({
      arrivalTime: "2026-09-01T09:45:00.000Z",
    });
    expect(plan.schedule.violations.filter((v) => v.kind === "late-arrival")).toEqual([
      {
        kind: "late-arrival",
        waypointIndex: 1,
        requiredBy: "2026-09-01T09:45:00+00:00",
        earliestArrival: "2026-09-01T09:50:00+00:00",
        shortfallSeconds: 300,
      },
    ]);
  });

  it("separates boarding wait from mandatory dwell and departure windows", async () => {
    const plan = await planTransitChain({
      ...base,
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [
        { timeZone: "UTC" },
        { timeZone: "UTC", dwellSeconds: 600, departAfter: "2026-09-01T10:20" },
        { timeZone: "UTC" },
      ],
      anchor: { kind: "arriveBy", wallClock: "2026-09-01T12:00" },
      planTrip: async (request) =>
        result([
          request.from.lat === BONN.lat
            ? itinerary("2026-09-01T10:30:00Z", "2026-09-01T11:00:00Z")
            : itinerary("2026-09-01T09:00:00Z", "2026-09-01T10:00:00Z"),
        ]),
    });
    expect(plan.segments.map((segment) => segment.boardingWaitSeconds)).toEqual([0, 600]);
    expect(plan.schedule.totalWaitSeconds).toBe(1200);
  });

  it("walks from service departure minus dwell and reports insufficient dwell", async () => {
    const planTrip = vi.fn(async (request: TripPlanRequest) =>
      request.from.lat === BONN.lat
        ? result([itinerary("2026-09-01T11:00:00Z", "2026-09-01T11:50:00Z")])
        : result([itinerary("2026-09-01T10:00:00Z", "2026-09-01T10:55:00Z")]),
    );
    const plan = await planTransitChain({
      ...base,
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [{ timeZone: "UTC" }, { timeZone: "UTC", dwellSeconds: 600 }, { timeZone: "UTC" }],
      anchor: { kind: "arriveBy", wallClock: "2026-09-01T12:00" },
      planTrip,
    });
    expect(nth(planTrip.mock.calls, 1)[0].arrivalTime).toBe("2026-09-01T10:50:00.000Z");
    expect(plan.schedule.stops[1]).toMatchObject({
      arrival: "2026-09-01T10:55:00+00:00",
      departure: "2026-09-01T11:00:00+00:00",
      dwellSeconds: 600,
      waitSeconds: 0,
    });
    expect(plan.schedule.violations).toContainEqual({
      kind: "early-departure",
      waypointIndex: 1,
      allowedFrom: "2026-09-01T11:05:00+00:00",
      latestDeparture: "2026-09-01T11:00:00+00:00",
      shortfallSeconds: 300,
    });
    expect(plan.warnings).not.toContainEqual(
      expect.objectContaining({ kind: "missed-connection" }),
    );
  });

  it("retains original suffix indices and overlap warnings when the prefix fails", async () => {
    const planTrip = vi.fn(async (request: TripPlanRequest) =>
      request.from.lat === AACHEN.lat
        ? result([itinerary("2026-09-01T11:00:00Z", "2026-09-01T11:50:00Z")])
        : request.from.lat === BONN.lat
          ? result([itinerary("2026-09-01T10:00:00Z", "2026-09-01T11:05:00Z")])
          : result([]),
    );
    const plan = await planTransitChain({
      ...base,
      waypoints: [COLOGNE, BONN, AACHEN, COLOGNE],
      schedules: [
        { timeZone: "UTC" },
        { timeZone: "UTC", dwellSeconds: 600 },
        { timeZone: "UTC" },
        { timeZone: "UTC" },
      ],
      anchor: { kind: "arriveBy", wallClock: "2026-09-01T12:00" },
      planTrip,
    });
    expect(plan.segments.map((s) => s.fromIndex)).toEqual([1, 2]);
    expect(plan.schedule.stops.map((s) => s.waypointIndex)).toEqual([1, 2, 3]);
    expect(plan.schedule.stops[0]).toMatchObject({
      dwellSeconds: 0,
      waitSeconds: 0,
      departure: "2026-09-01T10:00:00+00:00",
    });
    expect(nth(plan.schedule.stops, 0).arrival).toBeUndefined();
    expect(plan.schedule.totalDwellSeconds).toBe(0);
    expect(plan.warnings).toContainEqual({
      kind: "missed-connection",
      afterSegmentIndex: 1,
      overlapSeconds: 300,
    });
    expect(plan.warnings).toContainEqual({ kind: "no-connection", segmentIndex: 0 });
  });

  it("filters invalid intervals but retains zero-duration service", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () =>
        result([
          itinerary("invalid", "2026-09-01T09:00:00Z"),
          itinerary("2026-09-01T09:30:00Z", "2026-09-01T09:00:00Z"),
          itinerary("2026-09-01T10:00:00Z", "2026-09-01T10:00:00Z"),
        ]),
    });
    expect(plan.schedule.totalTravelSeconds).toBe(0);
    expect(plan.schedule.departure).toBe("2026-09-01T10:00:00+00:00");
    expect(nth(plan.segments, 0).alternatives).toEqual([]);
  });

  it("returns a destination-only diagnostic when every interval is invalid", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () => result([itinerary("invalid", "invalid")]),
    });
    expect(plan.segments).toEqual([]);
    expect(plan.schedule.stops).toEqual([
      { waypointIndex: 1, timeZone: "UTC", dwellSeconds: 0, waitSeconds: 0, utcOffsetMinutes: 0 },
    ]);
    expect(plan.schedule.departure).toBe("2026-09-01T10:00:00+00:00");
    expect(plan.schedule.arrival).toBe("2026-09-01T10:00:00+00:00");
    expect(plan.schedule.violations).toContainEqual({
      kind: "unreachable",
      fromIndex: 0,
      toIndex: 1,
    });
  });

  it("retains positive actual duration when the service starts after the deadline", async () => {
    const plan = await planTransitChain({
      ...base,
      planTrip: async () => result([itinerary("2026-09-01T10:15:00Z", "2026-09-01T10:45:00Z")]),
    });
    expect(plan.schedule.totalTravelSeconds).toBe(1800);
    expect(plan.schedule.departure).toBe("2026-09-01T10:15:00+00:00");
    expect(plan.schedule.arrival).toBe("2026-09-01T10:45:00+00:00");
  });
});

describe("chain contributor receipts", () => {
  it("credits chosen timing suppliers while keeping unused alternatives independent", async () => {
    const a = {
      sourceId: "feed-a",
      name: "A",
      url: "https://a.test",
      licensing: licensingFromDeclaration("CC0", undefined, "A"),
    };
    const b = {
      sourceId: "feed-b",
      name: "B",
      url: "https://b.test",
      licensing: licensingFromDeclaration("CC0", undefined, "B"),
    };
    const c = {
      sourceId: "feed-c",
      name: "C",
      url: "https://c.test",
      licensing: licensingFromDeclaration("CC0", undefined, "C"),
    };
    const selectedA = itinerary("2026-09-01T09:10:00Z", "2026-09-01T09:30:00Z", {
      contributors: [a],
    });
    const unusedB = itinerary("2026-09-01T09:15:00Z", "2026-09-01T09:40:00Z", {
      contributors: [b],
    });
    const selectedC = itinerary("2026-09-01T09:45:00Z", "2026-09-01T10:00:00Z", {
      contributors: [c],
    });
    const planTrip = vi
      .fn()
      .mockResolvedValueOnce(result([selectedA, unusedB]))
      .mockResolvedValueOnce(result([selectedC]));
    const plan = await planTransitChain({
      waypoints: [COLOGNE, BONN, AACHEN],
      schedules: [null, null, null],
      anchor: { kind: "departAt", wallClock: "2026-09-01T09:00" },
      baseRequest: {},
      capabilities: CAPABILITIES,
      planTrip,
    });
    expect(plan.contributors?.map((x) => x.sourceId)).toEqual(["feed-a", "feed-c"]);
    expect(nth(plan.segments, 0).contributors?.map((x) => x.sourceId)).toEqual(["feed-a"]);
    expect(nth(nth(plan.segments, 0).alternatives, 0).contributors).toEqual([b]);
    expect(
      nth(plan.segments, 1).fieldContributors?.boardingWaitSeconds?.map((x) => x.sourceId),
    ).toEqual(["feed-c", "feed-a"]);
    expect(plan.fieldContributors?.schedule?.map((x) => x.sourceId)).toEqual(["feed-a", "feed-c"]);
    expect(selectedA).not.toHaveProperty("fieldContributors");
  });
});
