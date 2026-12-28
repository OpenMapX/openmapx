import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs, type ItineraryDates } from "./transitArrival";
import { isTransitRide } from "./transitStopAreas";

/**
 * When a public transport trip ends, and how much later than planned. Only the
 * last vehicle counts, also without live data for it: the delay of an earlier one
 * says nothing about the arrival.
 */
export function tripArrival(
  itinerary: Pick<TripItinerary, "legs" | "endTime"> & ItineraryDates,
  captures: readonly TransitLegCapture[],
): { arrivalMs: number; delayMs: number } {
  const lastRideIndex = itinerary.legs.map(isTransitRide).lastIndexOf(true);
  const lastRide = itinerary.legs[lastRideIndex];
  // Against the plan, not the timetable: the plan's times already hold what was
  // late when it was made.
  const expectedMs = expectedArrivalMs(itinerary, captures, lastRideIndex);
  const delayMs = expectedMs === null ? 0 : expectedMs - Date.parse(lastRide?.endTime ?? "") || 0;
  return { arrivalMs: Date.parse(itinerary.endTime) + delayMs, delayMs };
}
