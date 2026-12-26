import type { LngLat } from "../types/geometry";
import type { Route } from "../types/routing";
import { cumulativeDistances, distanceAtVertex, positionAt } from "./deadReckon";
import { type PreparedRouteMatcher, prepareRouteMatcher, snapPreparedRoute } from "./routeMatcher";

export interface FasterRouteOptions {
  /** Minimum absolute saving, seconds. */
  minSavedSeconds: number;
  /** Minimum saving as a fraction of the remaining trip. */
  minSavedRatio: number;
  /** Minimum seconds of driving between the driver and the divergence point. */
  minLeadSeconds: number;
  /** Current ground speed, m/s, converting lead time into lead distance. */
  speedMps: number;
  /** Metres driven since the candidates were asked for. */
  travelledMeters: number;
}

/** A candidate that leaves the current route. */
export interface DivergentRoute {
  route: Route;
  /** Distance along the candidate at which it leaves the current route. */
  divergenceMeters: number;
}

export interface FasterRouteCandidate extends DivergentRoute {
  savedSeconds: number;
}

export interface RouteAheadComparison {
  /** The candidate on the road ahead to the destination, or null. */
  refreshed: Route | null;
  divergent: DivergentRoute[];
}

export const FASTER_ROUTE_DEFAULTS: Omit<FasterRouteOptions, "speedMps" | "travelledMeters"> = {
  minSavedSeconds: 300,
  minSavedRatio: 0.15,
  minLeadSeconds: 60,
};

/** Lateral metres a candidate may stray before it counts as leaving the corridor. */
const CORRIDOR_TOLERANCE_METERS = 60;

/**
 * Lateral metres within which a candidate runs on the same road. A service road
 * beside it stays in the corridor, but its time is not that of the road driven.
 */
const SAME_ROAD_TOLERANCE_METERS = 20;

/** A stopped driver still needs enough room to reach a possible divergence. */
const MIN_LEAD_METERS = 200;

/**
 * Return the current route's remaining corridor with the driver's exact
 * interpolated position as its first point.
 */
function remainingGeometry(geometry: LngLat[], alongMeters: number): LngLat[] {
  if (geometry.length < 2) return geometry;
  const cum = cumulativeDistances(geometry);
  const here = positionAt(geometry, cum, alongMeters).point;
  const tail = geometry.filter((_, i) => distanceAtVertex(cum, i) > alongMeters);
  const last = geometry.at(-1);
  return tail.length > 0 || !last ? [here, ...tail] : [here, last];
}

/**
 * Corridor progress a candidate may gain over its own travelled distance before
 * it counts as skipping part of the route rather than following it. Comfortably
 * above the metre-scale noise of two independently sampled shapes, far below any
 * detour worth switching for.
 */
const SKIP_TOLERANCE_METERS = 250;

/**
 * How far a candidate strays from the current corridor, and where it leaves it:
 * at its last vertex on it, because the branch lies between that one and the
 * next. The distance is measured along the candidate, which starts at the
 * driver's position.
 *
 * Two ways to leave it. The obvious one is lateral: the vertex is simply
 * somewhere else. The subtle one is a shortcut that stays close — where the
 * route doubles back, or loops onto a service road running beside the one it
 * left — whose vertices all project onto the corridor while skipping a chunk of
 * it. That shows up as corridor progress outrunning the candidate's own
 * distance. Without it such a candidate reads as "same corridor", and
 * its duration is silently adopted as the baseline every other candidate is
 * judged against — suppressing the very offer it should have been.
 */
function followCorridor(
  candidate: LngLat[],
  corridor: PreparedRouteMatcher,
): { leavesAtMeters: number | null; strayMeters: number } {
  let strayMeters = 0;
  if (candidate.length < 2 || corridor.geometry.length < 2)
    return { leavesAtMeters: null, strayMeters };
  const cum = cumulativeDistances(candidate);
  // Consecutive candidate vertices land on neighbouring corridor edges, so the
  // previous projection is a good place to start the next one.
  let previousSegment: number | undefined;
  for (const [i, vertex] of candidate.entries()) {
    const snap = snapPreparedRoute(corridor, vertex, previousSegment);
    previousSegment = snap.segmentIndex;
    const { deviationMeters, alongMeters } = snap;
    strayMeters = Math.max(strayMeters, deviationMeters);
    const candidateAlong = distanceAtVertex(cum, i);
    // Both start at the driver's position, so nothing can be skipped yet. On a road
    // driven twice, rounding alone could put the start on the way back.
    const skips = i > 0 && alongMeters - candidateAlong > SKIP_TOLERANCE_METERS;
    if (deviationMeters > CORRIDOR_TOLERANCE_METERS || skips)
      return { leavesAtMeters: i > 0 ? distanceAtVertex(cum, i - 1) : 0, strayMeters };
  }
  return { leavesAtMeters: null, strayMeters };
}

function lengthMeters(geometry: LngLat[]): number {
  return distanceAtVertex(cumulativeDistances(geometry), geometry.length - 1);
}

/**
 * Sort freshly planned candidates into those that follow the road ahead of the
 * driver and those that leave it. One that is shorter or longer, because it ends
 * early or repeats a stretch, or that runs beside the road is neither.
 */
export function compareWithRouteAhead(
  current: Route,
  alongMeters: number,
  candidates: Route[],
): RouteAheadComparison {
  // The corridor is freshly sliced for this comparison, so index it once here
  // and let every candidate's every vertex query the same index.
  const ahead = remainingGeometry(current.geometry, alongMeters);
  const corridor = prepareRouteMatcher(ahead);
  const aheadMeters = lengthMeters(ahead);

  let refreshed: Route | null = null;
  let nearest = SAME_ROAD_TOLERANCE_METERS;
  const divergent: DivergentRoute[] = [];
  for (const route of candidates) {
    const { leavesAtMeters, strayMeters } = followCorridor(route.geometry, corridor);
    if (leavesAtMeters !== null) {
      divergent.push({ route, divergenceMeters: leavesAtMeters });
      continue;
    }
    const sameLength =
      Math.abs(lengthMeters(route.geometry) - aheadMeters) <= SKIP_TOLERANCE_METERS;
    if (!sameLength) continue;
    // A bypass can have all its points on the road ahead, but not the other way round.
    const back = followCorridor(ahead, prepareRouteMatcher(route.geometry));
    const apart = Math.max(strayMeters, back.strayMeters);
    if (back.leavesAtMeters === null && (refreshed ? apart < nearest : apart <= nearest)) {
      refreshed = route;
      nearest = apart;
    }
  }
  return { refreshed, divergent };
}

/**
 * The best route worth switching to, or null. The candidates are compared with
 * the time left on the route the driver is following.
 */
export function selectFasterRoute(
  divergent: DivergentRoute[],
  remainingSeconds: number,
  opts: FasterRouteOptions,
): FasterRouteCandidate | null {
  const leadMeters =
    opts.travelledMeters + Math.max(MIN_LEAD_METERS, opts.speedMps * opts.minLeadSeconds);

  let best: FasterRouteCandidate | null = null;
  for (const candidate of divergent) {
    if (candidate.divergenceMeters < leadMeters) continue;
    const savedSeconds = remainingSeconds - candidate.route.duration;
    if (savedSeconds < opts.minSavedSeconds) continue;
    if (remainingSeconds <= 0 || savedSeconds / remainingSeconds < opts.minSavedRatio) continue;
    if (best === null || candidate.route.duration < best.route.duration) {
      best = { ...candidate, savedSeconds };
    }
  }
  return best;
}

/**
 * The vertex of the road ahead that lies furthest from `other`, or null when the
 * two run together. Routing through it asks for the road being driven where the
 * router prefers another one.
 */
export function pointAheadAwayFrom(
  current: Route,
  alongMeters: number,
  other: Route,
): LngLat | null {
  const matcher = prepareRouteMatcher(other.geometry);
  let point: LngLat | null = null;
  let distance = CORRIDOR_TOLERANCE_METERS;
  for (const vertex of remainingGeometry(current.geometry, alongMeters)) {
    const { deviationMeters } = snapPreparedRoute(matcher, vertex);
    if (deviationMeters <= distance) continue;
    point = vertex;
    distance = deviationMeters;
  }
  return point;
}
