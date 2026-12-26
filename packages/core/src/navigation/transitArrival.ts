import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";

/**
 * When a vehicle reaches the stop where the rider gets off: one answer for the
 * alarm, the countdown and the warning about a change, which would otherwise
 * contradict each other.
 */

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
 * The expected end of the ride `legIndex`, or null when nothing tells it.
 *
 * Itinerary and stops are renewed by separate requests, and either can fail:
 * the arrival comes from whichever is newer.
 */
export function expectedArrivalMs(
  itinerary: Pick<TripItinerary, "legs" | "refreshedAt" | "plannedAt">,
  captures: readonly TransitLegCapture[],
  legIndex: number,
): number | null {
  const leg = itinerary.legs[legIndex];
  const capture = captures.find((c) => c.legIndex === legIndex && c.status === "captured");
  const alight = capture?.stops.at(-1);
  const stopsAreCurrent = (capture?.capturedAtMs ?? 0) >= itineraryTimeMs(itinerary);
  return (
    (stopsAreCurrent ? parseTimeMs(alight?.expectedArrival) : null) ??
    parseTimeMs(leg?.endTime) ??
    parseTimeMs(alight?.scheduledArrival) ??
    parseTimeMs(leg?.scheduledEndTime)
  );
}
