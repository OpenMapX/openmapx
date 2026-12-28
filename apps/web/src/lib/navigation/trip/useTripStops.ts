"use client";

import {
  journeyWithoutStop,
  travellerPosition,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { planTripStops, type TripStopArrival, tripStopsAhead } from "@openmapx/core/navigation";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { groundTripPlan } from "./groundTripPlan";
import type { TripStopsChange } from "./useTripStopsChange";

/** A stop of the trip under way that is still ahead. */
export interface TripStopAhead extends TripStopArrival {
  label: string;
}

/** The stops ahead on the trip under way, the destination last. */
export function useTripStops(): TripStopAhead[] {
  const trip = useNavigationStore(
    useShallow((s) => ({
      journey: s.journey,
      parkingLeg: s.parkingLeg,
      route: s.route,
      mode: s.mode,
      stopCount: s.stopCount,
    })),
  );
  const progress = useNavigationStore((s) => s.progress);
  const routeTiming = useNavigationStore((s) => s.routeTiming);
  const avoidClosures = useSettingsStore((s) => s.avoidIncidents);

  const planned = useMemo(() => {
    const plan = groundTripPlan(trip, avoidClosures);
    return plan && trip.route
      ? planTripStops(trip.route, plan.waypoints, trip.journey, routeTiming)
      : null;
  }, [trip, avoidClosures, routeTiming]);

  if (!planned) return [];
  return tripStopsAhead(planned, progress).map((stop) => ({
    ...stop,
    label: trip.journey?.waypoints[stop.index]?.label ?? "",
  }));
}

/** The trip under way from its current position without one of the stops ahead. */
export function tripWithoutStop(
  stops: readonly TripStopAhead[],
  index: number,
): TripStopsChange | null {
  const { journey, progress, route } = useNavigationStore.getState();
  const rest = stops.filter((stop) => stop.index !== index);
  const from = progress ? travellerPosition(progress) : route?.geometry[0];
  if (!journey || !from || rest.length === 0 || rest.length === stops.length) return null;
  return {
    waypoints: [from, ...rest.map((stop) => stop.coordinates)],
    journey: journeyWithoutStop(journey, index),
  };
}
