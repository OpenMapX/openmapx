import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs, type ItineraryDates } from "./transitArrival";
import { skippedRideStop } from "./transitConnection";
import type { TransitProgress } from "./transitProgress";
import { isTransitRide } from "./transitStopAreas";

/**
 * When a public transport trip ends, or null when the rider has left the plan
 * or cannot follow it. Only the last vehicle's delay moves the arrival.
 */
export function tripArrival(
  itinerary: Pick<TripItinerary, "legs" | "endTime"> & ItineraryDates,
  captures: readonly TransitLegCapture[],
  progress?: Pick<TransitProgress, "currentLegIndex" | "phase" | "offPlan" | "walkRevision"> | null,
): { arrivalMs: number; delayMs: number } | null {
  if (progress?.offPlan) return null;
  const current = progress?.currentLegIndex ?? 0;
  let lastRideIndex = -1;
  for (const [index, leg] of itinerary.legs.entries()) {
    if (!isTransitRide(leg)) continue;
    lastRideIndex = index;
    if (index < current) continue;
    if (leg.cancelled) return null;
    // The first leg on a through train already checks where the rider leaves it.
    if (index > current && leg.interlineWithPrevious) continue;
    const aboard = index === current && progress?.phase === "riding";
    if (skippedRideStop(itinerary, index, captures, aboard ? "riding" : "waiting-to-board"))
      return null;
  }
  // A walk repair replaces the duration but keeps the original times. An earlier
  // walk can also have raised the revision, so check the active leg itself.
  if (progress?.phase === "walking" && progress.walkRevision && current > lastRideIndex) {
    const walk = itinerary.legs[current];
    if (
      walk?.mode === "walking" &&
      walk.durationSeconds !== (Date.parse(walk.endTime) - Date.parse(walk.startTime)) / 1000
    )
      return null;
  }
  const lastRide = itinerary.legs[lastRideIndex];
  // Against the plan, not the timetable: the plan's times already hold what was
  // late when it was made.
  const expectedMs = expectedArrivalMs(itinerary, captures, lastRideIndex);
  const delayMs = expectedMs === null ? 0 : expectedMs - Date.parse(lastRide?.endTime ?? "") || 0;
  return { arrivalMs: Date.parse(itinerary.endTime) + delayMs, delayMs };
}
