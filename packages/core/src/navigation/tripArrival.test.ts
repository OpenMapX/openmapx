import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import { tripArrival } from "./tripArrival";

const at = (minutes: number) => new Date(Date.UTC(2026, 5, 18, 12, minutes)).toISOString();
const ride = { route: { shortName: "S1" }, endTime: at(20) };
/** The first ride of the trip as its stops are known now, three minutes late. */
const late = {
  legIndex: 0,
  tripId: "s1",
  capturedAtMs: Date.parse(at(6)),
  status: "captured",
  stops: [{ stopId: "a" }, { stopId: "b", expectedArrival: at(23) }],
} as TransitLegCapture;

/** The end and the delay, in minutes, of a trip planned to end at 12:25. */
function arrival(legs: object[], captures: TransitLegCapture[] = []) {
  const itinerary = { plannedAt: at(0), refreshedAt: at(5), endTime: at(25), legs };
  const { arrivalMs, delayMs } = tripArrival(itinerary as unknown as TripItinerary, captures);
  return [(arrivalMs - Date.parse(at(0))) / 60_000, delayMs / 60_000];
}

it("moves the end of the trip by the delay of its last vehicle", () => {
  expect(arrival([ride, { endTime: at(25) }], [late])).toEqual([28, 3]);
  // The delay of an earlier vehicle says nothing about the arrival.
  expect(arrival([ride, ride, { endTime: at(25) }], [late])).toEqual([25, 0]);
});

it("keeps the planned end of a walk, and of a ride that nothing is known about", () => {
  expect(arrival([{ endTime: at(25) }])).toEqual([25, 0]);
  expect(arrival([{ ...ride, endTime: "" }])).toEqual([25, 0]);
});
