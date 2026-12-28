import type { LngLat } from "../types/geometry";
import type { Route } from "../types/routing";
import { haversineDistance } from "../utils/coordinates";
import { prepareManeuverPositions } from "./maneuverPosition";
import { type PreparedRouteMatcher, routePointAt, snapWithinStretch } from "./routeMatcher";
import type { NavTickState, SnapResult } from "./types";

/** How far beside the mapped line a ship may be, as a share of the way to the nearer harbour. */
const COURSE_SHARE = 0.5;
/** A harbour and a car deck can hide the satellites, so the last position may be this far ashore. */
const HARBOUR_METERS = 1_000;
/** What the steps' and the matcher's distances along a very long route may differ by. */
const METRIC_SLACK_METERS = 5;

/** A ferry crossing from harbour to harbour, in metres along the route. */
interface Crossing {
  from: number;
  to: number;
}

const prepared = new WeakMap<Route, Crossing[]>();

/** The crossings of a route in order; immutable route objects share the preparation. */
function crossingsOf(route: Route): Crossing[] {
  let crossings = prepared.get(route);
  if (!crossings) {
    crossings = [];
    for (const [i, step] of route.steps.entries()) {
      if (step.ferry !== true) continue;
      const { starts, ends, total } = prepareManeuverPositions(route);
      const to = ends[i] ?? total;
      const before = crossings.at(-1);
      if (before && route.steps[i - 1]?.ferry === true) before.to = to;
      else crossings.push({ from: starts[i] ?? total, to });
    }
    prepared.set(route, crossings);
  }
  return crossings;
}

/** Whether the route goes by ferry at `alongMeters`. */
export function isOnFerry(route: Route, alongMeters: number): boolean {
  return crossingsOf(route).some(
    ({ from, to }) => (from === 0 || alongMeters > from) && alongMeters <= to,
  );
}

/**
 * The point of the crossing that a traveller beside the route sails along, or null for whoever
 * is not aboard. Ships keep to their own course between two harbours, which maps draw roughly,
 * and nobody aboard can follow another route.
 *
 * Aboard is who was last on the route on the crossing or just before it, and was not found to
 * have left the route since. Close to a harbour a ship is close to the line, so a driver who
 * turns away at the pier is not aboard. A route that begins with the ferry may have been planned
 * at sea, `startOffsetMeters` beside the line.
 */
export function snapAboard(
  route: Route,
  matcher: PreparedRouteMatcher,
  coords: LngLat,
  { onRoute, lastRerouteAtMs }: Pick<NavTickState, "onRoute" | "lastRerouteAtMs">,
  corridorMeters: number,
  startOffsetMeters: number,
): SnapResult | null {
  if ((lastRerouteAtMs ?? 0) > (onRoute?.timestampMs ?? Infinity)) return null;
  for (const { from, to } of crossingsOf(route)) {
    const boarded = onRoute
      ? onRoute.alongMeters >= from - HARBOUR_METERS && onRoute.alongMeters <= to
      : from === 0;
    if (!boarded) continue;
    const snap = snapWithinStretch(
      matcher,
      coords,
      from - METRIC_SLACK_METERS,
      to + METRIC_SLACK_METERS,
    );
    if (!snap) continue;
    const metersTo = (harbour: number) => haversineDistance(routePointAt(matcher, harbour), coords);
    const departure = metersTo(from) + (from === 0 ? startOffsetMeters / COURSE_SHARE : 0);
    const leeway = COURSE_SHARE * Math.min(departure, metersTo(to));
    if (snap.deviationMeters <= corridorMeters + leeway) return snap;
  }
  return null;
}
