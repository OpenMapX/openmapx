import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs, expectedDepartureMs } from "./transitArrival";

const at = (minutes: number) => new Date(Date.UTC(2026, 5, 18, 12, minutes)).toISOString();
const NOON = Date.parse(at(0));

/** A ride planned to end at 12:20, in an itinerary the server refreshed at 12:05. */
function itineraryWith(leg: object = { endTime: at(20) }): TripItinerary {
  return { plannedAt: at(0), refreshedAt: at(5), legs: [leg] } as unknown as TripItinerary;
}
function stopsFrom(minutes: number, alight: object, legIndex = 0): TransitLegCapture {
  const stops = [
    { stopId: "a", expectedArrival: at(1) },
    { stopId: "b", ...alight },
  ];
  return {
    legIndex,
    tripId: "bus",
    capturedAtMs: Date.parse(at(minutes)),
    status: "captured",
    stops: stops as TransitLegCapture["stops"],
  };
}
const minutes = (itinerary: TripItinerary, ...captures: TransitLegCapture[]) => {
  const arrival = expectedArrivalMs(itinerary, captures, 0);
  return arrival === null ? null : (arrival - NOON) / 60_000;
};

describe("expectedArrivalMs", () => {
  it("believes the stops or the itinerary, whichever is newer", () => {
    expect(minutes(itineraryWith(), stopsFrom(5, { expectedArrival: at(23) }))).toBe(23);
    expect(minutes(itineraryWith(), stopsFrom(4, { expectedArrival: at(23) }))).toBe(20);
  });

  it("takes the plan where no stop says when the vehicle is expected", () => {
    expect(minutes(itineraryWith())).toBe(20);
    expect(minutes(itineraryWith(), stopsFrom(6, { scheduledArrival: at(18) }))).toBe(20);
    expect(minutes(itineraryWith(), stopsFrom(6, { expectedArrival: "soon" }))).toBe(20);
  });

  it("falls back to the timetable, and to nothing", () => {
    const timeless = itineraryWith({ endTime: "", scheduledEndTime: at(17) });
    expect(minutes(timeless, stopsFrom(4, { scheduledArrival: at(18) }))).toBe(18);
    expect(minutes(timeless)).toBe(17);
    expect(minutes(itineraryWith({ endTime: "" }))).toBeNull();
  });

  it("adds the delay to the timetable for a source without expected times", () => {
    const late = { scheduledArrival: at(18), delaySeconds: 240 };
    expect(minutes(itineraryWith(), stopsFrom(6, late))).toBe(22);
    expect(minutes(itineraryWith(), stopsFrom(6, { ...late, expectedArrival: at(19) }))).toBe(19);
    expect(minutes(itineraryWith(), stopsFrom(6, { delaySeconds: 240 }))).toBe(20);
    // Older stops are late by what was known then.
    expect(minutes(itineraryWith(), stopsFrom(4, late))).toBe(20);
  });

  it("tells two rides on the same vehicle apart", () => {
    const later = stopsFrom(6, { expectedArrival: at(50) }, 2);
    expect(minutes(itineraryWith(), later)).toBe(20);
    expect(minutes(itineraryWith(), later, stopsFrom(6, { expectedArrival: at(23) }))).toBe(23);
  });

  it("ignores predictions for a different vehicle or stop at the same leg index", () => {
    const trip = itineraryWith({ tripId: "bus", to: { stopId: "b" }, endTime: at(20) });
    const current = stopsFrom(6, { expectedArrival: at(23) });
    expect(minutes(trip, { ...current, tripId: "other" })).toBe(20);
    expect(minutes(trip, stopsFrom(6, { stopId: "other", expectedArrival: at(23) }))).toBe(20);
    expect(minutes(trip, current)).toBe(23);
  });

  it("does not use a forecast for a stop the ride skips", () => {
    const skipped = stopsFrom(6, { canceled: true, expectedArrival: at(23) });
    expect(minutes(itineraryWith(), skipped)).toBe(20);
  });
});

it("reads the departure from the stop where the rider gets on, by the same rules", () => {
  const itinerary = itineraryWith({ startTime: at(3), endTime: at(20) });
  const departure = (capture: TransitLegCapture) => {
    const ms = expectedDepartureMs(itinerary, [capture], 0);
    return ms === null ? null : (ms - NOON) / 60_000;
  };
  const board = (minutes: number, stop: object) => {
    const capture = stopsFrom(minutes, { expectedArrival: at(23), expectedDeparture: at(24) });
    Object.assign(capture.stops[0] ?? {}, stop);
    return capture;
  };
  expect(departure(board(6, { expectedDeparture: at(9) }))).toBe(9);
  expect(departure(board(6, { scheduledDeparture: at(2), delaySeconds: 240 }))).toBe(6);
  expect(departure(board(6, {}))).toBe(3);
  expect(departure(board(4, { expectedDeparture: at(9) }))).toBe(3);
});
