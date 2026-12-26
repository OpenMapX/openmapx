import type { Route } from "../types/routing";
import { eta } from "./eta";
import { prepareManeuverPositions } from "./maneuverPosition";
import { computeProgress } from "./progress";
import type { NavProgress } from "./types";

/**
 * How long the roads being followed take by a newer answer, which begins
 * `fromMeters` along the route. Only the times are kept, not the answer itself.
 */
export interface RouteTiming {
  fromMeters: number;
  /**
   * The seconds left at shares of the answer's length, from its start to its
   * end. Between two of them the time passes evenly.
   */
  remaining: [share: number, seconds: number][];
}

/** The times of `answer`, a route from `fromMeters` of the followed one to its destination. */
export function routeTimingFrom(answer: Route, fromMeters: number): RouteTiming {
  const { ends, total } = prepareManeuverPositions(answer);
  // Without steps the time passes evenly all the way.
  const parts = ends.length > 0 ? ends : [total];
  const shares = total > 0 ? [0, ...parts.map((end) => end / total)] : [0];
  return {
    fromMeters,
    remaining: shares.map((share) => [
      share,
      computeProgress(answer, share * total).durationRemaining,
    ]),
  };
}

/**
 * The time left from a point of the route being followed, by a newer answer.
 * Both routes end at the destination, so the point maps by the share of the way
 * that is left. Null when the answer begins at the end of the route.
 */
export function timedDurationRemaining(
  followed: Route,
  { fromMeters, remaining }: RouteTiming,
  alongMeters: number,
): number | null {
  const span = prepareManeuverPositions(followed).total - fromMeters;
  if (span <= 0) return null;
  const share = Math.min(1, Math.max(0, (alongMeters - fromMeters) / span));
  const next = remaining.findIndex(([at]) => at >= share);
  const after = remaining[next];
  if (!after) return remaining.at(-1)?.[1] ?? null;
  const before = remaining[next - 1] ?? after;
  const length = after[0] - before[0];
  const part = length > 0 ? (share - before[0]) / length : 0;
  return before[1] + part * (after[1] - before[1]);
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
