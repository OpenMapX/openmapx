// @vitest-environment jsdom

import { useNavigationStore } from "@openmapx/core";
import type { TransitLegCapture } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showTransitTrip } from "@/test/trips";
import { TransitNavBottomBar, transitRemainingSeconds } from "./TransitNavBottomBar";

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

  function bar(trip: TripItinerary) {
    return (
      <NextIntlClientProvider
        locale="en"
        timeZone="UTC"
        messages={{
          navigation: {
            end: "End",
            arriveAt: "Arrive {time}",
            delayMinutes: "+{minutes} min",
            timeUnknown: "Time unavailable",
          },
        }}
      >
        <TransitNavBottomBar itinerary={trip} />
      </NextIntlClientProvider>
    );
  }

  it("drops the clock and countdown during a cancellation and restores both when it runs", () => {
    const cancelled = {
      ...itinerary,
      legs: itinerary.legs.map((leg, index) => (index === 2 ? { ...leg, cancelled: true } : leg)),
    };
    showTransitTrip(cancelled);
    const { rerender } = render(bar(cancelled));
    expect(screen.getByRole("status")).toHaveTextContent(/^Time unavailable$/);
    expect(screen.getByRole("button", { name: "End" })).toBeEnabled();
    rerender(bar(itinerary));
    expect(screen.getByRole("status")).toHaveTextContent("40 min");
    expect(screen.getByRole("status")).toHaveTextContent("Arrive");
  });

  it("counts down to an arrival that is late with the last vehicle, and says how late", () => {
    const vehicle: TransitLegCapture = {
      legIndex: 2,
      tripId: "second",
      capturedAtMs: 0,
      status: "captured",
      stops: [{ stopId: "end", expectedArrival: at(52) }] as TransitLegCapture["stops"],
    };
    showTransitTrip(itinerary, { transitCaptures: [vehicle] });
    render(bar(itinerary));
    expect(screen.getByRole("status")).toHaveTextContent("47 min");
    expect(screen.getByRole("status")).toHaveTextContent("+7 min");
  });
});
