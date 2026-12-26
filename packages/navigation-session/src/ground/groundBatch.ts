import {
  type FixInput,
  type GroundMobileSession,
  type GuidedRoute,
  groundSpeedLimit,
  type NavTickResult,
  navOptionsForMode,
  type PreparedRouteMatcher,
  prepareRouteMatcher,
  processFix,
  routeFingerprint,
  type SpeedLimitRoute,
  VOICE_TIMING_MULTIPLIER,
  withheldReroute,
} from "@openmapx/core/navigation";
import type { ProcessorMutation } from "../processor";
import type { SessionEffect } from "../sessionStore";
import {
  arrivalCueId,
  groundCueEffect,
  MAX_CUE_AGE_MS,
  offRouteEpisodeId,
  statusCueEffect,
} from "./groundCue";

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

type RouteGeometry = PreparedRouteMatcher["geometry"];

/** True only when both arrays hold exactly the same coordinate values. */
function sameCoordinates(owned: RouteGeometry, candidate: RouteGeometry): boolean {
  if (owned.length !== candidate.length) return false;
  for (let index = 0; index < owned.length; index += 1) {
    const a = owned[index];
    const b = candidate[index];
    if (!a || !b || a.length !== b.length) return false;
    for (let axis = 0; axis < a.length; axis += 1) if (a[axis] !== b[axis]) return false;
  }
  return true;
}

/** The route as the engine follows it, bound to the index built from its geometry. */
export interface PreparedGroundRoute {
  route: Parameters<typeof processFix>[0];
  matcher: PreparedRouteMatcher;
  fingerprint: string;
}

/**
 * What is derived from the followed route, kept in memory.
 *
 * The engine binds a prepared matcher to the exact array it was built from, and
 * a load from storage can hand back a new array with identical values, so
 * identity alone cannot be the key and a rounded fingerprint cannot be the
 * proof — two roads a few metres apart share one. The cache instead owns a
 * private copy of the geometry it indexed, remembers which session it belongs
 * to, and reuses the index only when the incoming coordinates equal that copy
 * exactly. The linear comparison replaces rebuilding the spatial index.
 *
 * One entry is held. Anything else — a different session, any changed or
 * resized coordinate, an explicit `invalidate`, or a new process — prepares
 * afresh. Route metadata (steps, durations, limits) is always the newest
 * session's.
 */
export class GroundRouteCache {
  private sessionId: string | null = null;
  private source: GuidedRoute["route"] | null = null;
  private prepared: PreparedGroundRoute | null = null;

  /** The followed route, whose `geometry` is the index's canonical array. */
  routeFor(session: GroundMobileSession): PreparedGroundRoute {
    const source = session.payload.startPackage.route;
    // A committed session never changes, so the same object is the same route.
    if (this.prepared && this.sessionId === session.sessionId && this.source === source) {
      return this.prepared;
    }
    const matcher = this.matcherFor(session);
    this.source = source;
    this.prepared = {
      route: { ...source, geometry: matcher.geometry } as unknown as PreparedGroundRoute["route"],
      matcher,
      fingerprint: routeFingerprint(matcher.geometry),
    };
    return this.prepared;
  }

  private matcherFor(session: GroundMobileSession): PreparedRouteMatcher {
    const geometry = session.payload.startPackage.route.geometry as RouteGeometry;
    const known = this.prepared?.matcher;
    if (
      known &&
      this.sessionId === session.sessionId &&
      sameCoordinates(known.geometry, geometry)
    ) {
      return known;
    }
    this.sessionId = session.sessionId;
    // A copy, so later edits to the caller's array can neither change the index
    // nor be mistaken for the geometry it was built from.
    return prepareRouteMatcher(geometry.map((point) => [...point]) as RouteGeometry);
  }

  invalidate(): void {
    this.sessionId = null;
    this.source = null;
    this.prepared = null;
  }
}

export interface GroundBatchOutcome extends ProcessorMutation {
  /** Whether the engine reported arrival, so the caller can terminalise. */
  arrived: boolean;
  /** Whether a reroute is wanted; the service decides if one is actually sent. */
  needsReroute: boolean;
}

interface CueCandidate {
  cueId: string;
  effect: Extract<SessionEffect, { kind: "speak" }>;
  atMs: number;
  /** The prompt at the destination, which says that the trip has arrived. */
  atDestination: boolean;
}

export interface ProcessGroundBatchInput {
  session: GroundMobileSession;
  fixes: readonly FixInput[];
  nowMs: number;
  cache: GroundRouteCache;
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
  const { session, fixes, nowMs, cache, rerouteAllowed = true } = input;
  const { startPackage } = session.payload;
  const { route, matcher, fingerprint } = cache.routeFor(session);

  const options = {
    ...navOptionsForMode(startPackage.mode),
    announceMultiplier: VOICE_TIMING_MULTIPLIER[startPackage.settings.voiceTiming],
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
  let rerouteFor: "leaving" | "turning-back" | null = null;
  let offRouteEpisodeStart: number | null = null;

  const ledger = session.cueLedger.spoken;
  let cueCandidates: CueCandidate[] = [];
  const spokenCueIds: string[] = [];
  const eventIds: string[] = [];

  for (const fix of fixes) {
    const result: NavTickResult = processFix(route, fix, tickState as never, options, matcher);
    tickState =
      result.needsReroute && !rerouteAllowed
        ? (withheldReroute(
            tickState as never,
            result.nextState,
            options.reroute.scoreThreshold,
          ) as never)
        : (result.nextState as never);
    weakGps = result.weakGps;

    if (result.accuracyRejected) {
      // A rejected fix says the signal is poor; it says nothing about where the
      // user is. Progress and the coasting anchor are left exactly as they were.
      continue;
    }

    if (result.progress) {
      progress = result.progress as never;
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
        coastingAnchor = {
          acceptedAtMs: fix.timestampMs,
          alongMeters: Math.max(0, result.progress.alongMeters),
          speedMps: Math.max(0, result.progress.speedMps),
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
        cueCandidates.push({ ...built, atMs: fix.timestampMs, atDestination });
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
  const newest = cueCandidates.at(-1);
  const arrivalId = arrivalCueId(session.sessionId, fingerprint);
  if (startPackage.settings.voiceEnabled && newest && nowMs - newest.atMs <= MAX_CUE_AGE_MS) {
    effects.push(newest.effect);
    if (newest.atDestination) eventIds.push(arrivalId);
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

  // One snapshot for the batch, not one per historical fix.
  effects.push({ kind: "publish-snapshot", immediate: arrived || offRouteEpisodeStart !== null });

  return {
    session: {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      status: arrived ? "arrived" : session.status,
      cueLedger: {
        spoken: appendBounded(ledger, spokenCueIds),
        events: appendBounded(session.cueLedger.events, eventIds),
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
  };
}

/** Appends without duplicates, trimming the oldest past the shared cap. */
function appendBounded(existing: readonly string[], additions: readonly string[]): string[] {
  const next = [...existing];
  for (const id of additions) if (!next.includes(id)) next.push(id);
  return next.length > 512 ? next.slice(next.length - 512) : next;
}
