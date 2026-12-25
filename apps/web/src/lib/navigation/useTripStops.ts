"use client";

import {
  computeProgress,
  journeyWithoutStop,
  type LngLat,
  prepareRouteMatcher,
  routeStopWaypointPositions,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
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
  durationSeconds: number;
}

/** The stops ahead on the trip under way, the destination last, and how to leave one out. */
export function useTripStops(changeStops: (change: TripStopsChange) => Promise<boolean>) {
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
  const alongMeters = useNavigationStore((s) => s.progress?.alongMeters ?? 0);
  const avoidClosures = useSettingsStore((s) => s.avoidIncidents);
  const { journey, route } = trip;

  const positions = useMemo(() => {
    const plan = groundTripPlan(trip, avoidClosures);
    if (!plan || !trip.route) return [];
    return routeStopWaypointPositions(prepareRouteMatcher(trip.route.geometry), plan.waypoints);
  }, [trip, avoidClosures]);

  const ahead = positions.filter((stop) => stop.final || stop.alongMeters > alongMeters);
  const passed = (journey?.waypoints.length ?? 0) - ahead.length;
  const here = route && computeProgress(route, alongMeters);
  const stops: TripStopAhead[] = ahead.map(({ coordinates, alongMeters: at }, i) => {
    const there = route && computeProgress(route, at);
    return {
      index: passed + i,
      coordinates,
      label: journey?.waypoints[passed + i]?.label ?? "",
      distanceMeters: here && there ? here.distanceRemaining - there.distanceRemaining : 0,
      durationSeconds: here && there ? here.durationRemaining - there.durationRemaining : 0,
    };
  });

  /** Drives on without the stop, and resolves to whether the trip does. */
  const removeStop = async (index: number): Promise<boolean> => {
    const rest = stops.filter((stop) => stop.index !== index);
    const from = useNavigationStore.getState().progress?.snapped ?? route?.geometry[0];
    if (!journey || !from || rest.length === 0 || rest.length === stops.length) return false;
    return changeStops({
      waypoints: [from, ...rest.map((stop) => stop.coordinates)],
      journey: journeyWithoutStop(journey, index),
    });
  };

  return { stops, removeStop } as const;
}
