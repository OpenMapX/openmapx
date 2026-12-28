import type { JourneyIntent } from "../routing/journeyIntent";
import {
  type ResolvedStopConstraint,
  resolveScheduleConstraints,
} from "../routing/scheduleConstraints";
import { departureAfter } from "../routing/tripSchedule";
import type { LngLat } from "../types/geometry";
import type { Route } from "../types/routing";
import { computeProgress } from "./progress";
import { visitedRouteMeters } from "./reroute";
import { prepareRouteMatcher } from "./routeMatcher";
import { type RouteTiming, timedDurationRemaining } from "./routeTiming";
import type { NavProgress } from "./types";
import { resolveWaypointOccurrences, type WaypointOccurrence } from "./waypointOccurrences";

/** What stays the same about the stops of a trip while it follows one route. */
interface PlannedTripStops {
  route: Route;
  /** Every stop of the route, with the drive left from there. */
  stops: (WaypointOccurrence & Pick<NavProgress, "distanceRemaining" | "durationRemaining">)[];
  /** How many points the journey has, the passed ones included. */
  journeyPoints: number;
  /** The planned stay or departure at each of them; empty without any. */
  constraints: ResolvedStopConstraint[];
}

/** `waypoints` are where the route starts and the stops it visits: the last ones of the journey. */
export function planTripStops(
  route: Route,
  waypoints: LngLat[],
  journey: Pick<JourneyIntent, "waypoints" | "schedules"> | null | undefined,
  timing: RouteTiming | null | undefined,
): PlannedTripStops {
  const stops = resolveWaypointOccurrences(prepareRouteMatcher(route.geometry), waypoints).map(
    (stop) => {
      if (stop.final) return { ...stop, distanceRemaining: 0, durationRemaining: 0 };
      const { distanceRemaining, durationRemaining } = computeProgress(route, stop.alongMeters);
      const timed = timing && timedDurationRemaining(route, timing, stop.alongMeters);
      return { ...stop, distanceRemaining, durationRemaining: timed ?? durationRemaining };
    },
  );
  const constraints = journey?.schedules
    ? resolveScheduleConstraints({
        waypoints: journey.waypoints.map(({ lng, lat }, i) => ({
          coords: [lng, lat],
          schedule: journey.schedules?.[i] ?? undefined,
        })),
        anchor: { kind: "now" },
      }).stops
    : [];
  return { route, stops, journeyPoints: journey?.waypoints.length ?? 0, constraints };
}

/** A stop that is still to come. */
export interface TripStopArrival {
  /** Its place among the points of the journey. */
  index: number;
  coordinates: LngLat;
  distanceMeters: number;
  /** When the trip gets there, planned stays and departure times on the way included. */
  arrivalMs: number;
}

/** The stops still to come, the destination last. */
export function tripStopsAhead(
  { route, stops, journeyPoints, constraints }: PlannedTripStops,
  progress: NavProgress | null,
): TripStopArrival[] {
  const visitedMeters = visitedRouteMeters(progress);
  const ahead = stops.filter((stop) => stop.final || stop.alongMeters > visitedMeters);
  const passed = journeyPoints - ahead.length;
  const distanceLeft = progress?.distanceRemaining ?? route.distance;
  const durationLeft = progress?.durationRemaining ?? route.duration;
  const driveEndsMs = progress?.etaEpochMs ?? Date.now() + route.duration * 1000;
  // Nearby stops can be reached in one fix. Their stays follow one another,
  // even when a batch arrived late or a new route no longer lists those stops.
  const fixMs = driveEndsMs - durationLeft * 1000;
  let departureMs = 0;
  for (const { index, arrivedAtMs } of progress?.stays ?? []) {
    const current = constraints[index];
    if (current && index < passed) {
      departureMs = departureAfter(current, Math.max(departureMs, arrivedAtMs));
    }
  }
  let stayMs = Math.max(0, departureMs - fixMs);
  return ahead.map((stop, i) => {
    const index = passed + i;
    // A stop the driver went around is still to come, though the position is past it.
    const secondsAfter = Math.min(stop.durationRemaining, durationLeft);
    const arrivalMs = driveEndsMs - secondsAfter * 1000 + stayMs;
    const constraint = constraints[index];
    if (constraint) stayMs += departureAfter(constraint, arrivalMs) - arrivalMs;
    return {
      index,
      coordinates: stop.coordinates,
      distanceMeters: Math.max(0, distanceLeft - stop.distanceRemaining),
      arrivalMs,
    };
  });
}
