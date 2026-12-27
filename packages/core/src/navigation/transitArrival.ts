import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { isTransitRide } from "./transitStopAreas";

/**
 * When a vehicle reaches the stop where the rider gets off: one answer for the
 * alarm, the countdown and the warning about a change, which would otherwise
 * contradict each other.
 */

/** When an itinerary was planned and last refreshed, as the server says. */
export type ItineraryDates = Pick<TripItinerary, "refreshedAt" | "plannedAt">;

export function parseTimeMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * When the server planned or last refreshed an itinerary, 0 if it does not say.
 *
 * Captured stops get the time of the itinerary they came with, or were renewed
 * for: older stops are the ones a later itinerary arrived without. The phone's
 * clock has no part in it, since it can be ahead of the server's or behind.
 */
export function itineraryTimeMs({
  refreshedAt,
  plannedAt,
}: {
  refreshedAt?: unknown;
  plannedAt?: unknown;
}): number {
  return parseTimeMs(refreshedAt ?? plannedAt) ?? 0;
}

/**
 * Whether captured stops are as new as the itinerary. The two are renewed by
 * separate requests, and either can fail: what the newer one says counts.
 */
export function stopsAreCurrent(
  capture: Pick<TransitLegCapture, "capturedAtMs">,
  itinerary: ItineraryDates,
): boolean {
  return capture.capturedAtMs >= itineraryTimeMs(itinerary);
}

/** When the vehicle is expected at a stop: as its source says, or by the delay it gives instead. */
function stopArrivalMs({
  expectedArrival,
  scheduledArrival,
  delaySeconds,
}: TransitLegCapture["stops"][number]): number | null {
  const scheduledMs = parseTimeMs(scheduledArrival);
  return (
    parseTimeMs(expectedArrival) ??
    (scheduledMs === null || delaySeconds === undefined ? null : scheduledMs + delaySeconds * 1_000)
  );
}

/** The expected end of the ride `legIndex`, or null when nothing tells it. */
export function expectedArrivalMs(
  itinerary: Pick<TripItinerary, "legs"> & ItineraryDates,
  captures: readonly TransitLegCapture[],
  legIndex: number,
): number | null {
  const leg = itinerary.legs[legIndex];
  const capture = captures.find((c) => c.legIndex === legIndex && c.status === "captured");
  const alight = capture?.stops.at(-1);
  return (
    (capture && alight && stopsAreCurrent(capture, itinerary) ? stopArrivalMs(alight) : null) ??
    parseTimeMs(leg?.endTime) ??
    parseTimeMs(alight?.scheduledArrival) ??
    parseTimeMs(leg?.scheduledEndTime)
  );
}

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
