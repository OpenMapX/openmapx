import type { LngLat } from "../types/geometry";
import type { Route, RouteStep } from "../types/routing";
import { haversineDistance } from "../utils/coordinates";
import { angularDifference, bearingBetween, routeBearingAt } from "./bearing";
import { eta } from "./eta";
import { isOnFerry, snapAboard } from "./ferry";
import { maneuverStartMeters } from "./maneuverPosition";
import { navigationSpeed } from "./navigationSpeed";
import { computeProgress, upcomingManeuverIndex } from "./progress";
import { shouldReroute, updateOffRouteScore } from "./reroute";
import {
  type PreparedRouteMatcher,
  routeLengthMeters,
  routeMatcherFor,
  routePointAt,
  snapOntoFirstPass,
  snapWithinStretch,
  snapWithProgress,
} from "./routeMatcher";
import { type StartStep, startStep } from "./startStep";
import { advanceStepGate } from "./stepGate";
import type {
  FixInput,
  NavTickOptions,
  NavTickResult,
  NavTickState,
  RoutePosition,
  SnapResult,
} from "./types";
import { MAX_SPOKEN_CUES, nextVoiceCue } from "./voiceCue";

/** Heading-vs-route angle past which the traveller is going the wrong way. */
const WRONG_DIRECTION_DEG = 90;
/** Heading-vs-route angle that counts as a U-turn. */
const U_TURN_DEG = 135;
/** A U-turn must persist this long (ms) before it forces a reroute on its own. */
const U_TURN_SUSTAIN_MS = 10_000;
/** Minimum raw movement (m) between fixes to trust a derived motion bearing. */
const MIN_MOTION_METERS = 3;
/** Visits whose distance from a fix differs by no more than this (m) share one road. */
const SAME_ROAD_METERS = 1e-6;
/** Travel (m) beside another pass in the same direction that shows the trip is on that one. */
const SIDE_BY_SIDE_METERS = 200;

/**
 * The direction the traveller is actually moving (deg clockwise from north), or
 * null when it can't be told. Prefers the GPS-reported heading; otherwise
 * derives it from the raw movement between fixes, but only once they're far
 * enough apart to be meaningful.
 */
function motionBearing(fix: FixInput, lastRaw: LngLat | undefined, moving: boolean): number | null {
  if (!moving) return null;
  if (fix.heading != null && fix.heading >= 0) return fix.heading;
  if (lastRaw && haversineDistance(lastRaw, fix.coords) >= MIN_MOTION_METERS) {
    return bearingBetween(lastRaw, fix.coords);
  }
  return null;
}

/** Deviation up to which a fix still counts as on the route, widened by its own accuracy. */
function onRouteMeters(fix: FixInput, opts: NavTickOptions): number {
  return opts.reroute.thresholdMeters + fix.accuracy;
}

/** How far (m) a fix may lie from the true position along the route. */
function alongUncertaintyMeters(fix: FixInput, opts: NavTickOptions): number {
  return Math.min(opts.stepGateEntryMeters, Math.max(MIN_MOTION_METERS, fix.accuracy));
}

/** Where the last fix was, measured or not. */
function lastPosition(state: NavTickState): RoutePosition | undefined {
  const { lastAlongMeters: alongMeters, lastFixMs: timestampMs } = state;
  return alongMeters === undefined ? undefined : { alongMeters, timestampMs };
}

/** The last measured position on the route. A trip stored by an earlier version has only its last fix. */
function lastOnRoute(state: NavTickState, opts: NavTickOptions): RoutePosition | undefined {
  const { onRoute, lastDeviation } = state;
  const wasOnRoute = lastDeviation !== undefined && lastDeviation <= opts.reroute.thresholdMeters;
  return onRoute ?? (wasOnRoute ? lastPosition(state) : undefined);
}

/**
 * The position a fix continues from. Estimates continue from one another. A
 * measured position continues neither from an estimate nor from a fix off the
 * route, which projects onto any part of it.
 */
function originOf(
  fix: FixInput,
  state: NavTickState,
  opts: NavTickOptions,
): RoutePosition | undefined {
  return fix.coasted ? lastPosition(state) : lastOnRoute(state, opts);
}

function secondsSince(origin: RoutePosition, fix: FixInput): number {
  return Math.max(0, fix.timestampMs - (origin.timestampMs ?? fix.timestampMs)) / 1000;
}

/** The nearest point of the route, telling equally close visits apart by the trip so far. */
function nearestVisit(
  matcher: PreparedRouteMatcher,
  fix: FixInput,
  state: NavTickState,
  origin: RoutePosition,
  opts: NavTickOptions,
): SnapResult {
  const previous = origin.alongMeters;
  const speed = fix.speed ?? state.speedEstimate?.speedMps ?? 0;
  const seconds = secondsSince(origin, fix);
  const moving = speed > opts.minMovingSpeedMps && Number.isFinite(speed * seconds);
  const heading = motionBearing(fix, state.lastRaw, moving);
  // After a tunnel the estimate says how far the traveller can have come meanwhile.
  const estimated = (state.lastAlongMeters ?? previous) - previous;
  const bound = Math.max(opts.stepGateEntryMeters, estimated);
  const directed = heading !== null || (moving && estimated > 0);
  const travel = directed ? Math.min(bound, speed * seconds) : 0;
  // Slow, headingless fixes can turn just short of the vertex. Once movement
  // away from the closest approach crosses the maneuver exit margin, allow
  // the turn anywhere within GPS uncertainty. Only equally close projections
  // compete, so a real reversal away from a turnaround still moves backwards.
  const approach = state.approachMeters ?? previous;
  const uncertainty = alongUncertaintyMeters(fix, opts);
  // Below the heading speed floor require displacement outside the accuracy
  // margin too. Test this fix's projections so a gap cannot skip the window.
  const exit = moving ? opts.stepGateExitMeters : Math.max(opts.stepGateExitMeters, uncertainty);
  return snapWithProgress(matcher, fix.coords, (along, segment, otherAlong) => {
    const retreat = approach - Math.min(along, otherAlong);
    // On a retraced road the turn lies halfway between the two visits.
    // Outside the uncertainty window, keep the heading and travel evidence.
    const turn = (along + otherAlong) / 2;
    if (
      !fix.coasted &&
      fix.speed !== 0 &&
      retreat >= exit &&
      Math.abs(turn - approach) <= uncertainty
    ) {
      return Math.abs(along - (approach + uncertainty));
    }
    // Fixes can straddle a turnaround. Compare forward matches in the direction
    // of travel to the expected position, bounded to the maneuver entry zone.
    // A noisy heading alone must never favor jumping back to an earlier visit.
    // Without a direction, travel through a tunnel is taken to have gone on.
    const delta = along - previous;
    const forward =
      delta >= 0 &&
      directed &&
      (heading === null ||
        angularDifference(heading, routeBearingAt(matcher.geometry, segment)) <
          WRONG_DIRECTION_DEG);
    return forward ? Math.abs(delta - travel) : Math.abs(delta) + travel;
  });
}

/**
 * Where on the route the fix lies. A route that crosses itself or returns beside
 * its own outbound road passes one place more than once, and GPS noise can make
 * the wrong pass the nearest. The trip therefore stays on its current pass while
 * that is still on route, and changes to another only once the traveller has
 * advanced along it. `jumpMeters` says how far along the route such a change
 * goes, negative towards the start.
 */
function snapFix(
  matcher: PreparedRouteMatcher,
  fix: FixInput,
  state: NavTickState,
  opts: NavTickOptions,
): Pick<NavTickState, "otherPass"> & { snap: SnapResult; jumpMeters?: number } {
  const limit = onRouteMeters(fix, opts);
  // Around a bend the nearest point can move on by more than the traveller did.
  // Two passes have a longer stretch of the route between them.
  const isOtherPass = (pass: SnapResult | null, nearest: SnapResult): pass is SnapResult =>
    pass !== null &&
    pass.deviationMeters <= limit &&
    Math.abs(nearest.alongMeters - pass.alongMeters) > limit;

  const origin = originOf(fix, state, opts);
  if (!origin) {
    // Most trips begin near the start of their route, and a round trip also ends
    // there. A later pass that is the right one shows as soon as the traveller moves
    // along it, but an arrival with the first fix would be final.
    const nearest = snapWithProgress(matcher, fix.coords, (along) => along);
    if (nearest.deviationMeters > limit) return { snap: nearest };
    return { snap: snapOntoFirstPass(matcher, fix.coords, limit) ?? nearest };
  }

  const nearest = nearestVisit(matcher, fix, state, origin, opts);
  // Twice the distance covered allows for bends between the fixes, a changing
  // speed and the error of both positions.
  const speed = Math.max(fix.speed ?? 0, state.speedEstimate?.speedMps ?? 0);
  const { alongMeters: previous } = origin;
  const moved = haversineDistance(routePointAt(matcher, previous), fix.coords);
  const uncertainty = alongUncertaintyMeters(fix, opts);
  const reach = 2 * Math.max(speed * secondsSince(origin, fix), moved) + uncertainty;
  const settled = opts.stepGateEntryMeters + uncertainty;
  const jumpMeters = nearest.alongMeters - previous;
  if (Math.abs(jumpMeters) <= reach) {
    // After a long gap even another pass can be within reach.
    const skipped =
      jumpMeters > limit &&
      isOtherPass(
        snapWithinStretch(matcher, fix.coords, previous, nearest.alongMeters - limit),
        nearest,
      );
    // So can the pass that the trip left for such a later one by mistake. A traveller who
    // turned round on the later one can look the same, and a stop too many is better than
    // one too few.
    const returned =
      jumpMeters < -limit &&
      state.laterPasses?.some((pass) => pass.alongMeters - nearest.alongMeters > limit);
    // A single fix nearer to the current pass does not refute another one while
    // the traveller goes back on the current pass.
    const back = (state.otherPass?.currentMeters ?? 0) - nearest.alongMeters;
    return {
      snap: nearest,
      jumpMeters: skipped || returned ? jumpMeters : undefined,
      otherPass: back > 0 && back <= settled + reach ? state.otherPass : undefined,
    };
  }

  const current = snapWithinStretch(matcher, fix.coords, previous - reach, previous + reach);
  if (!isOtherPass(current, nearest)) {
    // Too far for a bend, so the current pass has left the traveller's road.
    return { snap: nearest, jumpMeters: Math.abs(jumpMeters) > limit ? jumpMeters : undefined };
  }
  // On a retraced road the trip so far has already decided between the visits.
  if (current.deviationMeters - nearest.deviationMeters <= SAME_ROAD_METERS) {
    return { snap: nearest, jumpMeters };
  }

  // Position noise while standing still is no advance.
  if (fix.speed != null && fix.speed >= 0 && fix.speed <= opts.minMovingSpeedMps) {
    return { snap: current };
  }
  const here = { nearestMeters: nearest.alongMeters, currentMeters: current.alongMeters };
  const since = state.otherPass ?? here;
  const advance = here.nearestMeters - since.nearestMeters;
  const currentAdvance = here.currentMeters - since.currentMeters;
  const gained = advance - currentAdvance;
  // A larger change means that yet another pass is the nearest now.
  if (Math.min(Math.abs(advance), Math.abs(gained)) > settled + reach) {
    return { snap: current, otherPass: here };
  }
  // The last metres to the destination can be too short to advance that far. On a
  // round trip they also lie beside its first ones.
  const remaining = routeLengthMeters(matcher) - since.nearestMeters;
  const needed =
    previous > limit ? Math.min(settled, Math.max(uncertainty, remaining / 2)) : settled;
  if (advance >= needed && gained >= needed) return { snap: nearest, jumpMeters };
  // Passes that run side by side in one direction both advance. The traveller is
  // on the other one after a long stretch with every fix clearly nearer to it.
  if (currentAdvance >= MIN_MOTION_METERS) {
    const clearlyNearer = current.deviationMeters - nearest.deviationMeters > fix.accuracy;
    if (!clearlyNearer) return { snap: current, otherPass: here };
    if (advance >= SIDE_BY_SIDE_METERS) return { snap: nearest, jumpMeters };
  }
  return { snap: current, otherPass: since };
}

/**
 * Process one GPS fix against the active route. Pure: returns the new progress,
 * off-route / reroute / arrival flags, an optional voice cue, and the next tick
 * state. Fixes worse than the sanity accuracy cap are rejected (progress=null);
 * merely-noisy fixes are kept but flag `weakGps` and widen the off-route
 * envelope. Off-route evidence accrues into a speed-weighted score (escalating
 * when heading the wrong way / U-turning) that, once high enough and past a
 * growing back-off, asks for a reroute.
 *
 * `matcher` is the caller's prepared index for `route.geometry`. It belongs to
 * the route, not to the fix, so the live engine builds it once when the route
 * is selected or replaced and passes the same object on every fix; omit it and
 * one is prepared (and cached) here instead.
 */
export function processFix(
  route: Route,
  fix: FixInput,
  state: NavTickState,
  opts: NavTickOptions,
  matcher?: PreparedRouteMatcher,
): NavTickResult {
  // Reject fixes that are too inaccurate or have a non-finite coordinate: a
  // NaN/Infinity longitude or latitude would throw in the snap and otherwise
  // poison every downstream distance with NaN.
  if (
    fix.accuracy > opts.accuracyCapMeters ||
    !Number.isFinite(fix.coords[0]) ||
    !Number.isFinite(fix.coords[1])
  ) {
    return {
      progress: null,
      accuracyRejected: true,
      weakGps: true,
      offRoute: false,
      needsReroute: false,
      arrived: false,
      voiceCue: null,
      restarted: false,
      nextState: state,
    };
  }

  const weakGps = fix.accuracy > opts.weakGpsMeters;
  const prepared = routeMatcherFor(route.geometry, matcher);
  const nearest = snapFix(prepared, fix, state, opts);

  // Off-route test, with the threshold widened by the fix's reported accuracy so
  // a noisy fix in an urban canyon doesn't read as a deviation.
  const corridorMeters = onRouteMeters(fix, opts);
  const beside = nearest.snap.deviationMeters > corridorMeters;
  // Without a connection a reroute that is due stays due, and only the score tells of it.
  const left = state.offRouteScore >= opts.reroute.scoreThreshold;
  const aboard =
    beside && !left
      ? snapAboard(route, prepared, fix.coords, state, corridorMeters, opts.startOffsetMeters ?? 0)
      : null;
  const offRoute = beside && !aboard;
  const { snap, otherPass, jumpMeters }: ReturnType<typeof snapFix> = aboard
    ? { snap: aboard }
    : nearest;
  const onFerry = aboard !== null || isOnFerry(route, snap.alongMeters);
  // Only a measured position on the route moves the trip on for good. An estimate
  // can overshoot a turn the traveller has yet to make, and a fix beside the route,
  // also one aboard a ferry, projects onto any part of it, while the gate never goes back.
  const measuredOnRoute = !fix.coasted && !beside;
  // Back on an earlier pass, because the trip followed the wrong one or the
  // traveller turned round, the turns from there on are ahead again.
  const restarted = measuredOnRoute && jumpMeters !== undefined && jumpMeters < 0;

  // Gate which step is shown/announced on maneuver completion, so the banner
  // doesn't flip before the turn is made and a brief forward GPS jump can't skip
  // a step. The gate is monotonic; arrival (below) stays distance-based so it's
  // never blocked by the gate.
  const guided: Pick<NavTickState, "committedStepIndex" | "reachedStepEnd" | "spokenCues"> =
    restarted ? { spokenCues: [] } : state;
  const gate = advanceStepGate(
    route,
    snap.alongMeters,
    {
      committedStepIndex: guided.committedStepIndex ?? 0,
      reachedStepEnd: guided.reachedStepEnd ?? false,
    },
    opts.stepGateEntryMeters,
    opts.stepGateExitMeters,
  );
  const prog = computeProgress(route, snap.alongMeters, gate.committedStepIndex);

  const { speedMps, state: speedEstimate } = navigationSpeed(
    state.speedEstimate,
    fix,
    snap.alongMeters,
  );
  const moving = speedMps > opts.minMovingSpeedMps;

  // Compare the travel heading to the route's heading here to spot wrong-way
  // travel and U-turns, which escalate / force a reroute ahead of the score.
  const routeBearing = routeBearingAt(route.geometry, snap.segmentIndex);
  const heading = motionBearing(fix, state.lastRaw, moving);
  const bearingOff = heading === null ? null : angularDifference(heading, routeBearing);
  const wrongDirection = offRoute && bearingOff !== null && bearingOff > WRONG_DIRECTION_DEG;
  // Advancing along another pass of the route is not a wrong way, nor is a ship turning.
  const uTurnNow =
    bearingOff !== null && bearingOff > U_TURN_DEG && otherPass === undefined && !onFerry;
  const uTurnSinceMs = uTurnNow ? (state.uTurnSinceMs ?? fix.timestampMs) : null;
  const sustainedUTurn =
    uTurnSinceMs !== null && fix.timestampMs - uTurnSinceMs >= U_TURN_SUSTAIN_MS;

  const score = updateOffRouteScore(
    state.offRouteScore,
    offRoute,
    moving,
    wrongDirection,
    snap.deviationMeters,
    state.lastDeviation,
  );
  // A sustained U-turn forces the decision even before the score builds up.
  const decisionScore = sustainedUTurn ? Math.max(score, opts.reroute.scoreThreshold) : score;
  // Heading the wrong way collapses the back-off so the reroute can fire now.
  const currentBackoff =
    state.rerouteBackoffMs > 0 ? state.rerouteBackoffMs : opts.reroute.backoffBaseMs;
  const decisionBackoff = wrongDirection ? opts.reroute.backoffBaseMs : currentBackoff;
  const needsReroute = shouldReroute(
    decisionScore,
    state.lastRerouteAtMs,
    decisionBackoff,
    fix.timestampMs,
    opts.reroute,
  );

  // Arrival: within the threshold of the destination AND at or past the final
  // manoeuvre. Real engines append a 0-distance "arrive" maneuver, so
  // `lastIndex - 1` is the last travel step and its start is the final
  // manoeuvre. Keying on that position (not on the final step's distance, which
  // would collapse to `<= 0`) keeps a fix on the approach, before the final
  // turn, from arriving at a destination just around the corner. The gate's
  // commitment also counts, but it alone is not enough: it waits until the
  // position is `stepGateExitMeters` past the manoeuvre, which a final stretch
  // shorter than that margin, or a traveller who stops just past the turn,
  // never reaches. Also require actual destination proximity: a distant
  // off-route fix can project onto the endpoint with zero remaining distance.
  // A route with fewer than two steps has no final manoeuvre to pass. Coasting
  // can estimate progress into this range, but only a real fix can confirm
  // arrival.
  const lastIndex = route.steps.length - 1;
  const destination = route.geometry.at(-1);
  const pastFinalManeuver =
    lastIndex <= 0 ||
    gate.committedStepIndex >= lastIndex - 1 ||
    snap.alongMeters >= maneuverStartMeters(route, lastIndex - 1);
  const arrived =
    !fix.coasted &&
    destination !== undefined &&
    haversineDistance(fix.coords, destination) <= opts.arrivalThresholdMeters &&
    prog.distanceRemaining <= opts.arrivalThresholdMeters &&
    pastFinalManeuver;

  // Announce the UPCOMING maneuver (at the end of the current step), not the one
  // already performed at the start of it. distanceToNextManeuver counts down to
  // exactly this maneuver.
  const upcomingIndex = upcomingManeuverIndex(prog.currentStepIndex, route.steps.length);
  const step: RouteStep | undefined = route.steps[upcomingIndex];
  // Suppress voice while beside the route: the snapped distance-to-maneuver is a
  // phantom (a laterally-far fix still projects onto the line somewhere), so any
  // countdown read off it would be wrong. The off-route/reroute UI is the right
  // cue instead; normal cues resume on return. A step-less (or exhausted)
  // route has no maneuver to announce — `step == null` covers both — so this
  // can never surface an undefined step to the caller. Nor has a route whose only
  // step is the one that says which way to set off.
  const noManeuver = step == null || (upcomingIndex === 0 && step.maneuver?.type === "depart");
  const cueAt = (metersToManeuver: number) =>
    arrived || beside || noManeuver
      ? null
      : nextVoiceCue(
          step,
          upcomingIndex,
          metersToManeuver,
          speedMps,
          opts.voice,
          opts.announceMultiplier,
          guided.spokenCues,
        );
  const cue = cueAt(prog.distanceToNextManeuver);
  const { atStart, setOff }: StartStep = arrived
    ? { atStart: false }
    : startStep(
        route,
        {
          ...prog,
          alongMeters: snap.alongMeters,
          speedMps,
          speedKnown: typeof fix.speed === "number",
          beside,
        },
        state,
        opts,
        (metersToManeuver) => cueAt(metersToManeuver)?.tier === "now",
      );

  const spokenCues = cue
    ? [...guided.spokenCues, cue.key].slice(-MAX_SPOKEN_CUES)
    : guided.spokenCues;

  // A stop counts as visited within the radius that also counts for the destination.
  // Going back or leaving the route does not undo a visit. Only a trip that comes
  // back from a later pass goes on with the visits from before it changed to that
  // pass. A trip stored by an earlier version goes by its last position.
  let visitedMeters = state.visitedMeters ?? state.lastAlongMeters ?? 0;
  let laterPasses = state.laterPasses ?? [];
  if (measuredOnRoute) {
    const left = restarted && laterPasses.find((pass) => pass.alongMeters > snap.alongMeters);
    if (left) {
      ({ visitedMeters } = left);
      laterPasses = laterPasses.slice(0, laterPasses.indexOf(left));
    } else if (jumpMeters !== undefined && jumpMeters > 0) {
      laterPasses = [...laterPasses, { alongMeters: snap.alongMeters, visitedMeters }];
    }
    const ahead = Math.max(0, opts.arrivalThresholdMeters - snap.deviationMeters);
    visitedMeters = Math.max(visitedMeters, snap.alongMeters + ahead);
  }

  // Grow the back-off on each reroute, reset it once back on route (or to allow
  // a prompt wrong-direction reroute), otherwise hold it.
  let nextBackoff: number;
  if (needsReroute) {
    nextBackoff = Math.min(currentBackoff * 1.5, opts.reroute.backoffMaxMs);
  } else if (!offRoute || wrongDirection) {
    nextBackoff = opts.reroute.backoffBaseMs;
  } else {
    nextBackoff = currentBackoff;
  }

  const onRoute = measuredOnRoute
    ? { alongMeters: snap.alongMeters, timestampMs: fix.timestampMs }
    : state.onRoute;

  return {
    progress: {
      ...prog,
      snapped: snap.snapped,
      alongMeters: snap.alongMeters,
      onRouteMeters: onRoute?.alongMeters ?? null,
      visitedMeters,
      laterPasses,
      onFerry,
      deviationMeters: snap.deviationMeters,
      ...(beside && { strayed: { coords: fix.coords, heading } }),
      segmentIndex: snap.segmentIndex,
      etaEpochMs: eta(prog.durationRemaining, fix.timestampMs),
      bearing: routeBearing,
      speedMps,
      atStart,
    },
    accuracyRejected: false,
    weakGps,
    offRoute,
    needsReroute,
    arrived,
    ...(setOff && { setOff }),
    voiceCue: cue,
    restarted,
    nextState: {
      offRouteScore: needsReroute ? 0 : score,
      lastRerouteAtMs: needsReroute ? fix.timestampMs : state.lastRerouteAtMs,
      rerouteBackoffMs: nextBackoff,
      spokenCues,
      restarts: restarted ? (state.restarts ?? 0) + 1 : state.restarts,
      lastAlongMeters: snap.alongMeters,
      onRoute,
      visitedMeters,
      laterPasses,
      otherPass,
      approachMeters:
        !measuredOnRoute || weakGps
          ? undefined
          : state.approachMeters !== undefined &&
              state.approachMeters - snap.alongMeters <= opts.stepGateEntryMeters
            ? Math.max(state.approachMeters, snap.alongMeters)
            : snap.alongMeters,
      lastFixMs: fix.timestampMs,
      atStart,
      speedEstimate,
      // The way from an estimate to the next real position is no direction of travel.
      lastRaw: fix.coasted ? undefined : fix.coords,
      lastDeviation: snap.deviationMeters,
      uTurnSinceMs: needsReroute ? null : uTurnSinceMs,
      committedStepIndex: measuredOnRoute ? gate.committedStepIndex : state.committedStepIndex,
      reachedStepEnd: measuredOnRoute ? gate.reachedStepEnd : state.reachedStepEnd,
    },
  };
}
