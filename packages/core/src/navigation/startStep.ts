import type { Route } from "../types/routing";
import type { NavTickOptions, NavTickState, ProgressResult, VoiceCue } from "./types";

/** About how long it takes to say the first step. */
const SPEAKING_SECONDS = 6;

export interface StartStep {
  /**
   * Whether the first step still holds and the screen shows it: on foot over its
   * first metres, at most half of a short step, and in a vehicle until it moves.
   */
  atStart: boolean;
  /** The first step, if it is to be said now. */
  setOff?: VoiceCue;
}

/**
 * What becomes of the first step of a route, which says which way to set off. That
 * is decided at the first position, once and for good.
 *
 * On foot the step is said, because whoever walks can turn round at once, and without
 * a compass the map does not say which way that is. A vehicle on the move already has
 * a direction, so there the step is said only to one that stands. A turn that comes
 * due before the step is said goes first.
 *
 * `turnDueAt` tells whether the next turn is due so many metres before it.
 */
export function startStep(
  route: Route,
  at: ProgressResult & {
    alongMeters: number;
    speedMps: number;
    /** Whether the device reported a speed with this position. */
    speedKnown: boolean;
    /** Off the route, or aboard a ferry that keeps to its own course. */
    beside: boolean;
  },
  state: NavTickState,
  opts: NavTickOptions,
  turnDueAt: (metersToManeuver: number) => boolean,
): StartStep {
  const over = { atStart: false };
  const { alongMeters, currentStepIndex, distanceToNextManeuver, speedMps, beside } = at;
  const step = route.steps[0];
  const first = state.lastFixMs === undefined;
  if (!step || currentStepIndex > 0 || (first ? beside : !state.atStart)) return over;

  const onFoot = opts.mode === "walking";
  const shownMeters = Math.min(
    opts.arrivalThresholdMeters,
    onFoot ? step.distance / 2 : Number.POSITIVE_INFINITY,
  );
  const moving = speedMps > opts.minMovingSpeedMps;
  if (alongMeters > shownMeters || (moving && (beside || !onFoot))) return over;
  if (!first) return { atStart: true };

  // A track that is only followed has no words for its first step.
  if (step.maneuver?.type !== "depart" || !step.instruction?.trim()) return over;
  // Whoever stands has to get going first. Without a speed, a vehicle may be on the move.
  const { refSpeedMps } = opts.voice;
  const paceMps = at.speedKnown ? Math.max(speedMps, refSpeedMps / 2) : refSpeedMps;
  if (turnDueAt(distanceToNextManeuver - SPEAKING_SECONDS * paceMps)) return over;
  // The spoken text of an engine can already name the turn after this step.
  const written = { ...step, verbalPre: undefined };
  return {
    atStart: true,
    setOff: { key: "0:start", tier: "now", step: written, stepIndex: 0, distance: 0 },
  };
}
