// @vitest-environment jsdom

import { useNavigationStore } from "@openmapx/core";
import type { TransitLegCapture } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showTransitTrip } from "@/test/trips";
import {
  liveArrivalDelayMs,
  TransitNavBottomBar,
  transitRemainingSeconds,
} from "./TransitNavBottomBar";

vi.mock("@/lib/navigation/trip/useNavigationMutations", () => ({
  useNavigationMutations: () => ({ endNavigation: vi.fn() }),
}));

/** What the trip knows of the stops of one vehicle. */
const captureOf = (tripId: string, stops: object[], legIndex = 0): TransitLegCapture => ({
  legIndex,
  tripId,
  capturedAtMs: 0,
  status: "captured",
  stops: stops as TransitLegCapture["stops"],
});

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
    tripId: "bus",
    from: { name: "A", lat: 0, lng: 0, stopId: "stop-A" },
    to: { name: "B", lat: 0, lng: 0, stopId },
    endTime,
  });
  const stops = (expected: string) => [
    { stopId: "stop-A", expectedArrival: "2026-06-18T11:50:00.000Z" },
    { stopId: alight, expectedArrival: expected },
  ];
  const delay = (stops: object[], leg = legTo(alight)) =>
    liveArrivalDelayMs([captureOf("bus", stops)], leg, 0);

  it("returns the positive delay when the bus runs late vs the plan", () => {
    // expectedArrival 8 min after the planned leg end.
    const stopsLate = stops(new Date(plannedMs + 8 * 60_000).toISOString());
    expect(delay(stopsLate)).toBe(8 * 60_000);
  });

  it("returns a negative delay when the bus is ahead of the plan", () => {
    const stopsEarly = stops(new Date(plannedMs - 2 * 60_000).toISOString());
    expect(delay(stopsEarly)).toBe(-2 * 60_000);
  });

  it("reads the visit after boarding where the vehicle passes the stop twice", () => {
    const loop = [
      { stopId: alight, expectedArrival: "2026-06-18T11:20:00.000Z" },
      ...stops(new Date(plannedMs + 7 * 60_000).toISOString()),
    ];
    expect(delay(loop)).toBe(7 * 60_000);
  });

  it("tells two rides on the same vehicle apart", () => {
    const captures = [3, 9].map((minutes, i) =>
      captureOf("bus", stops(new Date(plannedMs + minutes * 60_000).toISOString()), i * 2),
    );
    expect(liveArrivalDelayMs(captures, legTo(alight), 2)).toBe(9 * 60_000);
  });

  it("returns 0 when there is no live data, no matching stop, or no planned time", () => {
    const live = stops("2026-06-18T12:05:00.000Z");
    expect(liveArrivalDelayMs([], legTo(alight), 0)).toBe(0);
    expect(liveArrivalDelayMs([captureOf("other", live)], legTo(alight), 0)).toBe(0);
    expect(delay(live, legTo("missing"))).toBe(0);
    expect(delay(live, legTo(undefined))).toBe(0);
    expect(delay(live, legTo(alight, ""))).toBe(0);
  });

  it("returns 0 when the alight stop has no realtime fields", () => {
    expect(delay([{ stopId: alight }])).toBe(0);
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
    useNavigationStore.getState().clearTrip();
  });

  const show = (vehicle: TransitLegCapture, trip = itinerary) => {
    showTransitTrip(trip, { transitCaptures: [vehicle] });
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
  };

  it("keeps the arrival when a change absorbs the delay of an earlier vehicle", () => {
    show(captureOf("first", [{ stopId: "change", expectedArrival: at(26) }]));
    expect(screen.getByRole("status")).toHaveTextContent("40 min");
    expect(screen.getByRole("status")).not.toHaveTextContent("+");
  });

  it("moves the arrival with the last vehicle, walks after it included", () => {
    show(captureOf("second", [{ stopId: "end", expectedArrival: at(52) }], 2));
    expect(screen.getByRole("status")).toHaveTextContent("47 min");
    expect(screen.getByRole("status")).toHaveTextContent("+7 min");
  });

  it("ignores the delay of an earlier vehicle when the last one has no live data", () => {
    const legs = itinerary.legs.map((leg) =>
      leg.tripId === "second" ? { ...leg, tripId: undefined, route: { shortName: "2" } } : leg,
    );
    show(captureOf("first", [{ stopId: "change", expectedArrival: at(26) }]), {
      ...itinerary,
      legs,
    } as unknown as TripItinerary);
    expect(screen.getByRole("status")).toHaveTextContent("40 min");
  });
});
