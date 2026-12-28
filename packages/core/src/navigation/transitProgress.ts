import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { LngLat } from "../types/geometry";
import { haversineDistance } from "../utils/coordinates";
import { type PreparedRouteMatcher, prepareRouteMatcher } from "./routeMatcher";

export type TransitPhase = "walking" | "waiting-to-board" | "riding" | "transferring" | "arrived";

export interface TransitProgress {
  currentLegIndex: number;
  confidence?: "gps" | "uncertain" | "stale";
  /**
   * Whether the last position was close to where the rider gets off. Missing in
   * the snapshots of apps from before this field.
   */
  approachingAlight?: boolean;
  /** First trusted fix at this ride's alighting stop, even before confirmation. */
  reachedAlightAtMs?: number;
  stopCursor?: number;
  currentWalkStepIndex?: number;
  walkRevision?: number;
  /** The walk whose route was repaired locally, if it is still in the itinerary. */
  repairedWalkLegIndex?: number;
  distanceToNextStepMeters?: number;
  positionTimestampMs?: number;
  offPlan?: boolean;
  canUndo?: boolean;
  lastActionLegIndex?: number;
  lastActionAtMs?: number;
  /** The fix itself, where the rider is; absent when no fix has been accepted yet. */
  position?: LngLat;
  snapped: LngLat;
  fractionAlongLeg: number;
  deviationMeters: number;
  arrived: boolean;
  /** Where the rider is in the leg: walking to it, waiting at its stop, or aboard. */
  phase: TransitPhase;
}

export const TRANSIT_FIX_MAX_AGE_MS = 30_000;

/** A refresh or a screen clock can run long after the last GPS update. */
export function currentRideClockMs(
  nowMs: number,
  confidence: TransitProgress["confidence"],
  positionTimestampMs: number | undefined,
): number | undefined {
  return confidence === "gps" &&
    positionTimestampMs !== undefined &&
    positionTimestampMs >= nowMs - TRANSIT_FIX_MAX_AGE_MS &&
    positionTimestampMs <= nowMs + 5000
    ? nowMs
    : undefined;
}

/** One usable leg's prepared index and its total polyline length in metres. */
export interface PreparedTransitLeg {
  readonly matcher: PreparedRouteMatcher;
  readonly lengthMeters: number;
}

/**
 * The per-leg indexes and lengths an itinerary needs for follow-along. Built
 * once per itinerary identity and reused for every fix; a replan produces a new
 * itinerary and therefore a new prepared object.
 */
export interface PreparedTransitProgress {
  readonly itinerary: TripItinerary;
  readonly legs: readonly (PreparedTransitLeg | null)[];
}

/** Total length of a polyline in metres (sum of segment haversine distances). */
function lineLength(coords: LngLat[]): number {
  let total = 0;
  let previous = coords[0];
  for (const vertex of coords.slice(1)) {
    if (previous) total += haversineDistance(previous, vertex);
    previous = vertex;
  }
  return total;
}

/**
 * Index every leg of an itinerary that has usable geometry, together with its
 * length. Legs without a polyline hold a null slot so leg indices stay aligned.
 */
export function prepareTransitProgress(itinerary: TripItinerary): PreparedTransitProgress {
  const legs = (itinerary.legs ?? []).map((leg) => {
    const coords = leg.geometry?.coordinates as LngLat[] | undefined;
    if (!coords || coords.length < 2) return null;
    return { matcher: prepareRouteMatcher(coords), lengthMeters: lineLength(coords) };
  });
  return { itinerary, legs };
}

/** How close (m) to its last stop a ride counts as approaching it. */
const APPROACH_METERS = 1_000;

/** A nonstop ride can have one stop remaining for hours; counting alone is not an approach. */
export function isApproachingTransitAlight(
  stops: readonly { lat: number; lng: number }[],
  cursor: number,
  position: LngLat,
): boolean {
  const target = stops.at(-1);
  return (
    !!target &&
    stops.length >= 2 &&
    cursor >= stops.length - 1 &&
    haversineDistance(position, [target.lng, target.lat]) <= APPROACH_METERS
  );
}

/**
 * Whether a ride is on the last stretch of its line. Without a stop list nothing else
 * tells its end from a place where the line passes close by the last stop.
 */
export function isOnLastStretch(
  { lengthMeters }: PreparedTransitLeg,
  alongMeters: number,
): boolean {
  return lengthMeters - alongMeters <= Math.min(APPROACH_METERS, lengthMeters / 2);
}
