import { haversineDistance } from "@openmapx/core/coordinates";
import {
  appendToLedger,
  type FixInput,
  type GroundMobileSession,
  type GuidedRoute,
  groundSpeedLimit,
  type LngLat,
  type NavProgress,
  type NavTickOptions,
  type NavTickResult,
  navOptionsForMode,
  processFix,
  type RouteStopWaypointPosition,
  routeStopWaypointPositions,
  type SpeedLimitRoute,
  VOICE_TIMING_MULTIPLIER,
  type VoiceCue,
  visitedRouteMeters,
  withheldReroute,
} from "@openmapx/core/navigation";
import type { SessionEffect, SessionMutation } from "../sessionStore";
import {
  arrivalCueId,
  type GroundCueEffect,
  groundCueEffect,
  MAX_CUE_AGE_MS,
  offRouteEpisodeId,
  statusCueEffect,
} from "./groundCue";
import { routeLine } from "./routeLine";

/**
 * One batch of fixes becomes one committed revision.
 *
 * The operating system delivers fixes in clumps, sometimes long after they were
 * taken. Processing each one and committing each one would multiply writes,
 * multiply snapshots, and — worst — speak a queue of maneuvers the user has
 * already driven past. So every fix runs through the engine, all of the engine's
 * state changes are kept, and only the *effects* are filtered by whether they
 * still describe the present.
 */

export interface GroundBatchOutcome extends SessionMutation<GroundMobileSession> {
  /** Whether the engine reported arrival, so the caller can terminalise. */
  arrived: boolean;
  /** Whether a reroute is wanted; the service decides if one is actually sent. */
  needsReroute: boolean;
  /** Whether a fix said where the user is, or coasting did. Where none did, the position is an old one. */
  moved: boolean;
}

interface CueCandidate extends GroundCueEffect {
  tier: VoiceCue["tier"];
  atMs: number;
  /** The prompt at the destination, which says that the trip has arrived. */
  atDestination: boolean;
}

const stopPositions = new WeakMap<GuidedRoute, RouteStopWaypointPosition[]>();

/** Only a measured visit starts a stay. Going past a stop or returning to it cannot restart it. */
function currentStays(
  trip: GuidedRoute,
  previous: NavProgress | null,
  progress: NavProgress,
  fix: FixInput,
  options: NavTickOptions,
): NavProgress["stays"] {
  const { journey } = trip;
  if (!journey?.schedules) return;
  if (fix.coasted) return previous?.stays;
  let stops = stopPositions.get(trip);
  if (!stops) {
    stops = routeStopWaypointPositions(trip.route.geometry, trip.destinationWaypoints);
    stopPositions.set(trip, stops);
  }
  const visited = visitedRouteMeters(progress);
  const first = journey.waypoints.length - stops.length;
  const stays = (previous?.stays ?? []).filter(({ index }) => {
    const stop = stops[index - first];
    return !stop || stop.alongMeters <= visited;
  });
  // Arrival can be measured on the road before the car reaches a bay.
  // Keep the stay near either position. A new route may omit the visited stop.
  const limit = options.reroute.thresholdMeters + fix.accuracy;
  const stillHere = stays.some(({ index }) => {
    const stop = stops[index - first];
    if (
      stop &&
      Math.abs(progress.alongMeters - stop.alongMeters) + progress.deviationMeters <= limit
    )
      return true;
    const point = journey.waypoints[index];
    if (!point) return false;
    const target: LngLat = point.place?.routingEntrance ?? [point.lng, point.lat];
    return haversineDistance(fix.coords, target) <= limit;
  });
  if (!stillHere) stays.length = 0;
  const before = previous ? visitedRouteMeters(previous) : -1;
  for (const [i, stop] of stops.entries()) {
    if (stop.final || stop.alongMeters > visited) break;
    if (stop.alongMeters <= before) continue;
    const index = first + i;
    if (!journey.schedules[index]) continue;
    // The route can stop at the entrance while the fix is in a charging bay.
    // Keep the along-route check so a later visit to the same place stays separate.
    const along = Math.abs(progress.alongMeters - stop.alongMeters);
    const radius = options.arrivalThresholdMeters;
    if (along > radius) continue;
    if (
      along + progress.deviationMeters <= radius ||
      haversineDistance(fix.coords, stop.coordinates) <= radius
    ) {
      stays.push({ index, arrivedAtMs: fix.timestampMs });
    }
  }
  return stays.length ? stays : undefined;
}

export interface ProcessGroundBatchInput {
  session: GroundMobileSession;
  fixes: readonly FixInput[];
  nowMs: number;
  /**
   * Whether the guards would send a reroute now. When they would not, a
   * reroute the engine asks for is withheld rather than spent, so its own
   * backoff does not grow and it asks again on the next off-route fix.
   */
  rerouteAllowed?: boolean;
}

/**
 * Runs a batch through the engine and returns one complete mutation.
 *
 * Every accepted fix advances the engine, so tick state, the off-route score
 * and the step gate all see the whole history. Cues are collected as candidates
 * and filtered afterwards: a batch that arrived thirty seconds late has real
 * cues in it, but speaking them now would direct the user to turns already
 * behind them.
 */
export function processGroundBatch(input: ProcessGroundBatchInput): GroundBatchOutcome {
  const { session, fixes, nowMs, rerouteAllowed = true } = input;
  const { startPackage } = session.payload;
  const route = startPackage.route as unknown as Parameters<typeof processFix>[0];
  const { fingerprint } = routeLine(route.geometry);

  const [askedFrom, ...stops] = startPackage.destinationWaypoints;
  const [start] = route.geometry;
  const options = {
    ...navOptionsForMode(startPackage.mode),
    announceMultiplier: VOICE_TIMING_MULTIPLIER[startPackage.settings.voiceTiming],
    startOffsetMeters: askedFrom && stops.length && start ? haversineDistance(askedFrom, start) : 0,
  };

  let tickState = session.payload.tickState;
  let progress = session.payload.progress;
  let weakGps = session.payload.weakGps;
  let offRoute = session.payload.offRoute;
  let currentSpeedLimit = session.payload.currentSpeedLimit;
  let lastAcceptedFix = session.lastAcceptedFix;
  let coastingAnchor = session.payload.coastingAnchor;
  let coasting = session.payload.coasting;
  let arrived = false;
  let moved = false;
  let rerouteFor: "leaving" | "turning-back" | null = null;
  let offRouteEpisodeStart: number | null = null;

  const ledger = session.cueLedger.spoken;
  let cueCandidates: CueCandidate[] = [];
  let setOff: (GroundCueEffect & { atMs: number }) | null = null;
  const spokenCueIds: string[] = [];
  const eventIds: string[] = [];

  for (const fix of fixes) {
    const result: NavTickResult = processFix(route, fix, tickState as never, options);
    tickState =
      result.needsReroute && !rerouteAllowed
        ? (withheldReroute(
            tickState as never,
            result.nextState,
            options.reroute.scoreThreshold,
          ) as never)
        : (result.nextState as never);
    // A coasted fix is as precise as the estimate, which says nothing about the signal.
    if (!fix.coasted) weakGps = result.weakGps;

    if (result.accuracyRejected) {
      // A rejected fix says the signal is poor; it says nothing about where the
      // user is. Progress and the coasting anchor are left exactly as they were.
      continue;
    }
    moved = true;

    if (result.progress) {
      const stays = currentStays(
        startPackage,
        progress as unknown as NavProgress | null,
        result.progress,
        fix,
        options,
      );
      progress = stays ? { ...result.progress, stays } : (result.progress as never);
      currentSpeedLimit = groundSpeedLimit({
        mode: startPackage.mode,
        offRoute: result.offRoute,
        route: startPackage.route as SpeedLimitRoute,
        liveSpeedLimits: startPackage.speedLimits,
        segmentIndex: result.progress.segmentIndex,
        stepIndex: result.progress.currentStepIndex,
      });
      // A coasted fix moves what is shown, never what was measured: the last
      // accepted fix and the coasting anchor stay with the last real fix.
      coasting = fix.coasted === true;
      if (!fix.coasted) {
        lastAcceptedFix = {
          coords: fix.coords,
          accuracy: fix.accuracy,
          timestampMs: fix.timestampMs,
          ...(typeof fix.heading === "number" ? { heading: fix.heading } : {}),
          ...(typeof fix.speed === "number" ? { speed: fix.speed } : {}),
        };
        const { alongMeters, onRouteMeters, speedMps } = result.progress;
        coastingAnchor = {
          acceptedAtMs: fix.timestampMs,
          alongMeters: Math.max(0, alongMeters),
          // Beside the route, also aboard a ferry, the way along it is a guess already.
          speedMps: onRouteMeters === alongMeters ? Math.max(0, speedMps) : 0,
        };
      }
    }

    // A new off-route episode starts when the flag flips, not on every fix.
    if (result.offRoute && !offRoute) offRouteEpisodeStart = fix.timestampMs;
    offRoute = result.offRoute;
    if (result.needsReroute) rerouteFor = offRoute ? "leaving" : "turning-back";
    else if (!offRoute && rerouteFor === "leaving") {
      // Whoever is back by the end of the batch needs neither the warning nor a
      // new route, and the wait after a reroute does not start.
      rerouteFor = null;
      tickState = { ...tickState, lastRerouteAtMs: session.payload.tickState.lastRerouteAtMs };
    }
    if (!offRoute) offRouteEpisodeStart = null;

    // Back on an earlier pass of the route, a cue for the pass just left would be wrong.
    if (result.restarted) cueCandidates = [];
    if (result.setOff) {
      // The way to set off is due again on a new route along the same roads.
      const built = groundCueEffect(session, startPackage.routeId, result.setOff);
      if (built) setOff = { ...built, atMs: fix.timestampMs };
    }
    if (result.voiceCue) {
      const built = groundCueEffect(
        session,
        fingerprint,
        result.voiceCue,
        result.nextState.restarts,
      );
      if (built && !ledger.includes(built.cueId)) {
        spokenCueIds.push(built.cueId);
        const { step, stepIndex, tier } = result.voiceCue;
        const atDestination =
          tier === "now" &&
          step.maneuver?.type === "arrive" &&
          stepIndex === route.steps.length - 1;
        cueCandidates.push({ ...built, tier, atMs: fix.timestampMs, atDestination });
      }
    }

    if (result.arrived) {
      arrived = true;
      // Nothing after arrival can matter, and continuing would announce turns
      // beyond a journey that has ended.
      break;
    }
  }

  const effects: SessionEffect[] = [];

  // Speak at most the newest cue, and only while it still describes something
  // ahead. An older cue in the same batch is already recorded as spoken, so it
  // will not be re-announced later either.
  const isCurrent = ({ atMs }: { atMs: number }) => nowMs - atMs <= MAX_CUE_AGE_MS;
  const newest = cueCandidates.at(-1);
  const cue = newest && isCurrent(newest) ? newest : null;
  const arrivalId = arrivalCueId(session.sessionId, fingerprint);
  if (startPackage.settings.voiceEnabled) {
    // The way to set off comes first while it holds, unless a turn is due.
    if (
      setOff &&
      isCurrent(setOff) &&
      tickState.atStart &&
      !progress?.strayed &&
      cue?.tier !== "now"
    )
      effects.push(setOff.effect);
    if (cue) {
      // At the start, only the prompt at the turn itself cuts off the first step.
      const waits = tickState.atStart && cue.tier !== "now";
      effects.push(waits ? { ...cue.effect, wait: true } : cue.effect);
      if (cue.atDestination) eventIds.push(arrivalId);
    }
  }

  if (offRouteEpisodeStart !== null) {
    const episodeId = offRouteEpisodeId(session.sessionId, fingerprint, offRouteEpisodeStart);
    if (!session.cueLedger.events.includes(episodeId)) {
      eventIds.push(episodeId);
      // A turn prompt while off route would be worse than silence, so the
      // engine's own cue is already suppressed; this is the one thing to say.
      if (startPackage.settings.voiceEnabled) {
        const spoken = statusCueEffect(session, episodeId, "off-route");
        if (spoken) effects.push(spoken);
      }
    }
  }

  if (arrived && ![...session.cueLedger.events, ...eventIds].includes(arrivalId)) {
    eventIds.push(arrivalId);
    if (startPackage.settings.voiceEnabled) {
      const spoken = statusCueEffect(session, arrivalId, "arrival");
      if (spoken) effects.push(spoken);
    }
  }

  // One snapshot for the batch, not one per historical fix. That the signal
  // became poor is said at once: positions too poor to use bring no other.
  effects.push({
    kind: "publish-snapshot",
    immediate: arrived || offRouteEpisodeStart !== null || (weakGps && !session.payload.weakGps),
  });

  return {
    session: {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      status: arrived ? "arrived" : session.status,
      cueLedger: {
        spoken: appendToLedger(ledger, spokenCueIds),
        events: appendToLedger(session.cueLedger.events, eventIds),
      },
      ...(lastAcceptedFix ? { lastAcceptedFix } : {}),
      payload: {
        ...session.payload,
        tickState,
        progress,
        weakGps,
        offRoute,
        coasting,
        currentSpeedLimit,
        ...(coastingAnchor ? { coastingAnchor } : {}),
      },
    },
    effects,
    arrived,
    needsReroute: rerouteFor !== null,
    moved,
  };
}
