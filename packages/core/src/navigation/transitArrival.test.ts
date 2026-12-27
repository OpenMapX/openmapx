import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs, tripArrival } from "./transitArrival";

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
});

describe("tripArrival", () => {
  const ride = { route: { shortName: "S1" }, endTime: at(20) };
  const trip = (...legs: object[]) =>
    ({ ...itineraryWith(), endTime: at(25), legs }) as unknown as TripItinerary;
  const arrival = (itinerary: TripItinerary, ...captures: TransitLegCapture[]) => {
    const { arrivalMs, delayMs } = tripArrival(itinerary, captures);
    return [(arrivalMs - NOON) / 60_000, delayMs / 60_000];
  };

  it("moves the end of the trip by the delay of its last vehicle", () => {
    const late = stopsFrom(6, { expectedArrival: at(23) });
    expect(arrival(trip(ride, { endTime: at(25) }), late)).toEqual([28, 3]);
    // The delay of an earlier vehicle says nothing about the arrival.
    expect(arrival(trip(ride, ride, { endTime: at(25) }), late)).toEqual([25, 0]);
  });

  it("keeps the planned end of a walk, and of a ride that nothing is known about", () => {
    expect(arrival(trip({ endTime: at(25) }))).toEqual([25, 0]);
    expect(arrival(trip({ ...ride, endTime: "" }))).toEqual([25, 0]);
  });
});
