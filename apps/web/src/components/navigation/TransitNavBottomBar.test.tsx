// @vitest-environment jsdom

import type { TripItinerary, VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  liveArrivalDelayMs,
  TransitNavBottomBar,
  transitRemainingSeconds,
} from "./TransitNavBottomBar";

const journeys = vi.hoisted(() => new Map<string | null, Partial<VehicleJourneyStop>[]>());
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useVehicleJourney: (tripId: string | null) => ({
    data: journeys.has(tripId) ? { stops: journeys.get(tripId) } : undefined,
  }),
}));
vi.mock("@/lib/mobile/useMobileRuntime", () => ({
  useMobileRuntime: () => ({ browserAuthority: true }),
}));
vi.mock("@/lib/navigation/trip/useNavigationMutations", () => ({
  useNavigationMutations: () => ({ endNavigation: vi.fn() }),
}));

describe("transitRemainingSeconds", () => {
  const arrivalMs = new Date("2026-06-18T12:00:00.000Z").getTime();

  it("counts down as wall-clock time advances toward arrival", () => {
    const tenMinBefore = transitRemainingSeconds(arrivalMs, arrivalMs - 10 * 60_000);
    const fiveMinBefore = transitRemainingSeconds(arrivalMs, arrivalMs - 5 * 60_000);
    expect(tenMinBefore).toBe(600);
    expect(fiveMinBefore).toBe(300);
    // Progressing (later `now`) yields a smaller remaining — i.e. it counts down.
    expect(fiveMinBefore < tenMinBefore).toBe(true);
  });

  it("clamps to zero at and past arrival", () => {
    expect(transitRemainingSeconds(arrivalMs, arrivalMs)).toBe(0);
    expect(transitRemainingSeconds(arrivalMs, arrivalMs + 60_000)).toBe(0);
  });

  it("returns zero for an unparseable arrival time", () => {
    expect(transitRemainingSeconds(Number.NaN, arrivalMs)).toBe(0);
  });
});

describe("liveArrivalDelayMs", () => {
  const plannedEnd = "2026-06-18T12:00:00.000Z";
  const plannedMs = new Date(plannedEnd).getTime();
  const alight = "stop-B";
  const legTo = (stopId: string | undefined, endTime = plannedEnd) => ({
    from: { name: "A", lat: 0, lng: 0, stopId: "stop-A" },
    to: { name: "B", lat: 0, lng: 0, stopId },
    endTime,
  });
  const stops = (expected: string | undefined, extra: Record<string, unknown> = {}) => [
    { stopId: "stop-A", expectedArrival: "2026-06-18T11:50:00.000Z" },
    { stopId: alight, expectedArrival: expected, ...extra },
  ];

  it("returns the positive delay when the bus runs late vs the plan", () => {
    // expectedArrival 8 min after the planned leg end.
    const stopsLate = stops(new Date(plannedMs + 8 * 60_000).toISOString());
    expect(liveArrivalDelayMs(stopsLate, legTo(alight))).toBe(8 * 60_000);
  });

  it("returns a negative delay when the bus is ahead of the plan", () => {
    const stopsEarly = stops(new Date(plannedMs - 2 * 60_000).toISOString());
    expect(liveArrivalDelayMs(stopsEarly, legTo(alight))).toBe(-2 * 60_000);
  });

  it("falls back to scheduledArrival + delaySeconds when expectedArrival is absent", () => {
    const stopsNoExpected = [
      {
        stopId: alight,
        expectedArrival: undefined,
        scheduledArrival: plannedEnd,
        delaySeconds: 180,
      },
    ];
    expect(liveArrivalDelayMs(stopsNoExpected, legTo(alight))).toBe(180 * 1000);
  });

  it("reads the visit after boarding where the vehicle passes the stop twice", () => {
    const loop = [
      { stopId: alight, expectedArrival: "2026-06-18T11:20:00.000Z" },
      ...stops(new Date(plannedMs + 7 * 60_000).toISOString()),
    ];
    expect(liveArrivalDelayMs(loop, legTo(alight))).toBe(7 * 60_000);
  });

  it("returns 0 when there is no live data, no matching stop, or no planned time", () => {
    const live = stops("2026-06-18T12:05:00.000Z");
    expect(liveArrivalDelayMs(undefined, legTo(alight))).toBe(0);
    expect(liveArrivalDelayMs(live, legTo("missing"))).toBe(0);
    expect(liveArrivalDelayMs(live, legTo(undefined))).toBe(0);
    expect(liveArrivalDelayMs(live, legTo(alight, ""))).toBe(0);
  });

  it("returns 0 when the alight stop has no realtime fields", () => {
    expect(liveArrivalDelayMs([{ stopId: alight }], legTo(alight))).toBe(0);
  });
});

describe("TransitNavBottomBar", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 5, 18, 12, minutes)).toISOString();
  const ride = (tripId: string, to: string, startTime: string, endTime: string) => ({
    mode: "rail",
    tripId,
    from: { name: "From" },
    to: { name: to, stopId: to },
    startTime,
    endTime,
  });
  const itinerary = {
    startTime: at(0),
    endTime: at(50),
    legs: [
      ride("first", "change", at(0), at(20)),
      { mode: "walking", from: { name: "change" }, to: { name: "change" } },
      ride("second", "end", at(30), at(45)),
      { mode: "walking", from: { name: "end" }, to: { name: "Home" } },
    ],
  } as unknown as TripItinerary;

  beforeEach(() => vi.useFakeTimers({ now: new Date(at(10)) }));
  afterEach(() => {
    vi.useRealTimers();
    journeys.clear();
  });

  const show = (trip = itinerary) =>
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="UTC"
        messages={{
          navigation: { end: "End", arriveAt: "Arrive {time}", delayMinutes: "+{minutes} min" },
        }}
      >
        <TransitNavBottomBar itinerary={trip} />
      </NextIntlClientProvider>,
    );

  it("keeps the arrival when a change absorbs the delay of an earlier vehicle", () => {
    journeys.set("first", [{ stopId: "change", expectedArrival: at(26) }]);
    show();
    expect(screen.getByRole("status")).toHaveTextContent("40 min");
    expect(screen.getByRole("status")).not.toHaveTextContent("+");
  });

  it("moves the arrival with the last vehicle, walks after it included", () => {
    journeys.set("second", [{ stopId: "end", expectedArrival: at(52) }]);
    show();
    expect(screen.getByRole("status")).toHaveTextContent("47 min");
    expect(screen.getByRole("status")).toHaveTextContent("+7 min");
  });

  it("ignores the delay of an earlier vehicle when the last one has no live data", () => {
    journeys.set("first", [{ stopId: "change", expectedArrival: at(26) }]);
    const legs = itinerary.legs.map((leg) =>
      leg.tripId === "second" ? { ...leg, tripId: undefined, route: { shortName: "2" } } : leg,
    );
    show({ ...itinerary, legs } as unknown as TripItinerary);
    expect(screen.getByRole("status")).toHaveTextContent("40 min");
  });
});
