import {
  expectedArrivalMs,
  needsTrainSectionCheck,
  type TransitLegCapture,
  type TransitProgress,
} from "@openmapx/core/navigation";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";

/** A train can split even though both rides are on the same vehicle. */
export function continuationLabels(leg: TripLeg) {
  return needsTrainSectionCheck(leg)
    ? ({ instruction: "checkTrainSection", confirmation: "confirmTrainSection" } as const)
    : ({ instruction: "stayOnBoard", confirmation: "stayOnBoard" } as const);
}

/** A tap advances to the next service. Without GPS, make the button available when due. */
export function canConfirmContinuation(
  onward: TripLeg,
  progress: TransitProgress,
  {
    itinerary,
    captures,
    now,
    nearStop,
  }: {
    itinerary: TripItinerary;
    captures: readonly TransitLegCapture[];
    now: number;
    nearStop: boolean;
  },
): boolean {
  if (!needsTrainSectionCheck(onward)) return true;
  if (progress.confidence === "gps") return progress.approachingAlight || nearStop;
  const arrival = expectedArrivalMs(itinerary, captures, progress.currentLegIndex);
  return arrival !== null && now >= arrival;
}

/**
 * The legs a trip's summary chain names: its rides. The walking between them
 * is given as a distance beside the chain; a trip that is all walking keeps its walk.
 */
export function summaryChainLegs<T extends { mode: string }>(legs: readonly T[]): readonly T[] {
  const rides = legs.filter((leg) => leg.mode !== "walking");
  return rides.length > 0 ? rides : legs;
}

/**
 * A trip place's name. The planner names its stops, but the trip's own start
 * and end are points it only calls "START" and "END"; those show the place the
 * rider chose instead.
 */
export function tripPlaceName(place: { stopId?: string; name: string }, chosen: string): string {
  return place.stopId ? place.name : chosen || place.name;
}
