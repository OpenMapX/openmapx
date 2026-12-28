import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";

/**
 * When a vehicle reaches the stop where the rider gets off, or leaves the one
 * where the rider gets on: one answer for the alarm, the countdown and the
 * warning about a change, which would otherwise contradict each other.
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

type Ride = Pick<TripItinerary, "legs"> & ItineraryDates;

/**
 * When a ride ends or starts for the rider: as its stop's source says, or by the
 * delay it gives instead, then by the itinerary, then by the timetable.
 */
function expectedMs(
  itinerary: Ride,
  captures: readonly TransitLegCapture[],
  legIndex: number,
  end: "arrival" | "departure",
): number | null {
  const leg = itinerary.legs[legIndex];
  const capture = captures.find((c) => c.legIndex === legIndex && c.status === "captured");
  const stop = capture?.stops.at(end === "arrival" ? -1 : 0);
  const [expected, scheduled, legTime, legScheduled] =
    end === "arrival"
      ? [stop?.expectedArrival, stop?.scheduledArrival, leg?.endTime, leg?.scheduledEndTime]
      : [
          stop?.expectedDeparture,
          stop?.scheduledDeparture,
          leg?.startTime,
          leg?.scheduledStartTime,
        ];
  const scheduledMs = parseTimeMs(scheduled);
  const delayedMs =
    scheduledMs === null || stop?.delaySeconds === undefined
      ? null
      : scheduledMs + stop.delaySeconds * 1_000;
  return (
    (capture && stopsAreCurrent(capture, itinerary)
      ? (parseTimeMs(expected) ?? delayedMs)
      : null) ??
    parseTimeMs(legTime) ??
    scheduledMs ??
    parseTimeMs(legScheduled)
  );
}

/** The expected end of the ride `legIndex`, or null when nothing tells it. */
export function expectedArrivalMs(
  itinerary: Ride,
  captures: readonly TransitLegCapture[],
  legIndex: number,
): number | null {
  return expectedMs(itinerary, captures, legIndex, "arrival");
}

/** The expected start of the ride `legIndex`, or null when nothing tells it. */
export function expectedDepartureMs(
  itinerary: Ride,
  captures: readonly TransitLegCapture[],
  legIndex: number,
): number | null {
  return expectedMs(itinerary, captures, legIndex, "departure");
}
