"use client";

import {
  computeProgress,
  departureAfter,
  journeyWithoutStop,
  type LngLat,
  prepareRouteMatcher,
  resolveScheduleConstraints,
  routeStopWaypointPositions,
  useNavigationStore,
  useSettingsStore,
  visitedRouteMeters,
} from "@openmapx/core";
import { timedDurationRemaining } from "@openmapx/core/navigation";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { groundTripPlan } from "./groundTripPlan";
import type { TripStopsChange } from "./useTripStopsChange";

/** A stop of the trip under way that is still ahead. */
export interface TripStopAhead {
  /** Its place among the points of the journey. */
  index: number;
  coordinates: LngLat;
  label: string;
  distanceMeters: number;
  /** When the trip gets there, planned stays and departure times on the way included. */
  arrivalMs: number;
}

/** The stops ahead on the trip under way, the destination last. */
export function useTripStops(): TripStopAhead[] {
  const trip = useNavigationStore(
    useShallow((s) => ({
      navigationAuthority: s.navigationAuthority,
      destinationWaypoints: s.destinationWaypoints,
      routeOptions: s.routeOptions,
      journey: s.journey,
      parkingLeg: s.parkingLeg,
      route: s.route,
      mode: s.mode,
    })),
  );
  const progress = useNavigationStore((s) => s.progress);
  const routeTiming = useNavigationStore((s) => s.routeTiming);
  const avoidClosures = useSettingsStore((s) => s.avoidIncidents);
  const { journey, route } = trip;

  /** Every stop of the route, with the drive left from there. */
  const routeStops = useMemo(() => {
    const plan = groundTripPlan(trip, avoidClosures);
    const { route } = trip;
    if (!plan || !route) return [];
    return routeStopWaypointPositions(prepareRouteMatcher(route.geometry), plan.waypoints).map(
      (stop) => {
        if (stop.final) return { ...stop, left: { distanceRemaining: 0, durationRemaining: 0 } };
        const { distanceRemaining, durationRemaining } = computeProgress(route, stop.alongMeters);
        const timed = routeTiming && timedDurationRemaining(route, routeTiming, stop.alongMeters);
        return {
          ...stop,
          left: { distanceRemaining, durationRemaining: timed ?? durationRemaining },
        };
      },
    );
  }, [trip, avoidClosures, routeTiming]);
  const constraints = useMemo(() => {
    if (!journey?.schedules) return null;
    const waypoints = journey.waypoints.map(({ lng, lat }, i) => ({
      coords: [lng, lat] as LngLat,
      schedule: journey.schedules?.[i] ?? undefined,
    }));
    return resolveScheduleConstraints({ waypoints, anchor: { kind: "now" } }).stops;
  }, [journey]);

  if (!route) return [];
  const visitedMeters = visitedRouteMeters(progress);
  const ahead = routeStops.filter((stop) => stop.final || stop.alongMeters > visitedMeters);
  const passed = (journey?.waypoints.length ?? 0) - ahead.length;
  const distanceLeft = progress?.distanceRemaining ?? route.distance;
  const durationLeft = progress?.durationRemaining ?? route.duration;
  const driveEndsMs = progress?.etaEpochMs ?? Date.now() + route.duration * 1000;
  let stayMs = 0;
  return ahead.map((stop, i) => {
    const index = passed + i;
    // A stop the driver went around is still to come, though the position is past it.
    const secondsAfter = Math.min(stop.left.durationRemaining, durationLeft);
    const arrivalMs = driveEndsMs - secondsAfter * 1000 + stayMs;
    const constraint = constraints?.[index];
    if (constraint) stayMs += departureAfter(constraint, arrivalMs) - arrivalMs;
    return {
      index,
      coordinates: stop.coordinates,
      label: journey?.waypoints[index]?.label ?? "",
      distanceMeters: Math.max(0, distanceLeft - stop.left.distanceRemaining),
      arrivalMs,
    };
  });
}

/** The trip under way from its current position without one of the stops ahead. */
export function tripWithoutStop(
  stops: readonly TripStopAhead[],
  index: number,
): TripStopsChange | null {
  const { journey, progress, route } = useNavigationStore.getState();
  const rest = stops.filter((stop) => stop.index !== index);
  const from = progress?.snapped ?? route?.geometry[0];
  if (!journey || !from || rest.length === 0 || rest.length === stops.length) return null;
  return {
    waypoints: [from, ...rest.map((stop) => stop.coordinates)],
    journey: journeyWithoutStop(journey, index),
  };
}
