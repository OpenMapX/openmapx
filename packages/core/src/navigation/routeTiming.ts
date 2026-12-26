import type { Route } from "../types/routing";
import { eta } from "./eta";
import { prepareManeuverPositions } from "./maneuverPosition";
import { computeProgress } from "./progress";
import type { NavProgress } from "./types";

/** A newer answer for the roads being followed, which begins `fromMeters` along the route. */
export interface RouteTiming {
  route: Route;
  fromMeters: number;
}

/**
 * The time left from a point of the route being followed, by a newer answer.
 * Both routes end at the destination, so the point maps by the share of the way
 * that is left. Null when the answer begins at the end of the route.
 */
export function timedDurationRemaining(
  followed: Route,
  timing: RouteTiming,
  alongMeters: number,
): number | null {
  const span = prepareManeuverPositions(followed).total - timing.fromMeters;
  if (span <= 0) return null;
  const share = Math.min(1, Math.max(0, (alongMeters - timing.fromMeters) / span));
  return computeProgress(timing.route, share * prepareManeuverPositions(timing.route).total)
    .durationRemaining;
}

/** The progress with another remaining time, and the arrival moved with it. */
function withDurationRemaining(progress: NavProgress, durationRemaining: number): NavProgress {
  return {
    ...progress,
    durationRemaining,
    etaEpochMs: eta(durationRemaining - progress.durationRemaining, progress.etaEpochMs),
  };
}

/**
 * The progress with its remaining time and arrival taken from a newer answer.
 * Position, distances and steps still belong to the route being followed.
 */
export function withRouteTiming(
  progress: NavProgress,
  followed: Route,
  timing: RouteTiming,
): NavProgress {
  const durationRemaining = timedDurationRemaining(followed, timing, progress.alongMeters);
  return durationRemaining === null ? progress : withDurationRemaining(progress, durationRemaining);
}

/** The progress as the route being followed was planned, without a newer answer. */
export function withPlannedTiming(progress: NavProgress, followed: Route): NavProgress {
  const { durationRemaining } = computeProgress(followed, progress.alongMeters);
  return withDurationRemaining(progress, durationRemaining);
}
