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

/** Match the ridden stop and keep its prediction paired with its own timetable. */
export function capturedLegTime(
  itinerary: Ride,
  captures: readonly TransitLegCapture[],
  legIndex: number,
  end: "arrival" | "departure",
) {
  const leg = itinerary.legs[legIndex];
  if (!leg) return null;
  const capture = captures.find(
    (c) =>
      c.legIndex === legIndex &&
      c.status === "captured" &&
      (!leg.tripId || c.tripId === leg.tripId),
  );
  const stop = capture?.stops.at(end === "arrival" ? -1 : 0);
  const endpoint = end === "arrival" ? leg.to : leg.from;
  if (!capture || !stop || (endpoint?.stopId && stop.stopId !== endpoint.stopId)) return null;
  const scheduled = end === "arrival" ? "scheduledArrival" : "scheduledDeparture";
  const expected = end === "arrival" ? "expectedArrival" : "expectedDeparture";
  const scheduledMs = parseTimeMs(stop[scheduled]);
  const current = !stop.canceled && stopsAreCurrent(capture, itinerary);
  const explicit = current ? parseTimeMs(stop[expected]) : null;
  const delayedMs =
    current && explicit === null && scheduledMs !== null && stop.delaySeconds != null
      ? new Date(scheduledMs + stop.delaySeconds * 1_000).getTime()
      : NaN;
  const predictedMs = explicit ?? (Number.isFinite(delayedMs) ? delayedMs : null);
  const fields: string[] = scheduledMs !== null ? [scheduled] : [];
  if (predictedMs !== null) fields.push(explicit !== null ? expected : "delaySeconds");
  return { scheduledMs, predictedMs, fields, stop };
}

/** Prefer a current stop prediction, then the itinerary, then the timetable. */
function expectedMs(
  itinerary: Ride,
  captures: readonly TransitLegCapture[],
  legIndex: number,
  end: "arrival" | "departure",
): number | null {
  const leg = itinerary.legs[legIndex];
  const stop = capturedLegTime(itinerary, captures, legIndex, end);
  return (
    stop?.predictedMs ??
    parseTimeMs(end === "arrival" ? leg?.endTime : leg?.startTime) ??
    stop?.scheduledMs ??
    parseTimeMs(end === "arrival" ? leg?.scheduledEndTime : leg?.scheduledStartTime)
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
