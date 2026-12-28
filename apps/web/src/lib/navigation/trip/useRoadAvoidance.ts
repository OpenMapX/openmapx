"use client";

import {
  honoursRoadAvoidance,
  remainingRouteStopWaypoints,
  routeStopWaypointPositions,
  travellerPosition,
  useDirectionsStore,
  useNavigationStore,
  useSettingsStore,
  visitedRouteMeters,
} from "@openmapx/core";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { groundTripPlan } from "./groundTripPlan";
import { type TripStopsChange, useTripStopsChange } from "./useTripStopsChange";

type Avoidance = "avoidHighways" | "avoidTolls" | "avoidFerries";

const SAVE = {
  avoidHighways: "setAvoidHighways",
  avoidTolls: "setAvoidTolls",
  avoidFerries: "setAvoidFerries",
} as const;

/** The rest of the trip under way with another choice of what it avoids. */
function tripAvoiding(option: Avoidance, avoid: boolean): TripStopsChange | null {
  const trip = useNavigationStore.getState();
  const { journey, progress, route } = trip;
  const plan = groundTripPlan(trip, useSettingsStore.getState().avoidIncidents);
  const from = progress ? travellerPosition(progress) : plan?.waypoints[0];
  if (!journey || !route || !plan || !from) return null;
  return {
    waypoints: remainingRouteStopWaypoints(
      routeStopWaypointPositions(route.geometry, plan.waypoints),
      from,
      visitedRouteMeters(progress),
    ),
    journey: { ...journey, [option]: avoid },
    routeSelectionIntent: trip.routeSelectionIntent,
  };
}

/**
 * What routes avoid, as saved for every new route. A trip under way that can use
 * such a road has its own choice: that one is shown, and changing it plans the
 * rest of the trip anew. It is saved once the trip follows the new route.
 */
export function useRoadAvoidance() {
  const saved = useDirectionsStore(
    useShallow((s) => {
      const { avoidHighways, avoidTolls, avoidFerries } = s.linkedRouteDefaults ?? s;
      return { avoidHighways, avoidTolls, avoidFerries };
    }),
  );
  const journey = useNavigationStore((s) =>
    s.kind === "ground" && (s.status === "navigating" || s.status === "rerouting")
      ? s.journey
      : null,
  );
  const guiding = useNavigationStore((s) => s.status === "navigating");
  const motorised = useNavigationStore((s) => honoursRoadAvoidance(s.mode));
  const { changeStops } = useTripStopsChange();
  const [changing, setChanging] = useState<{ option: Avoidance; avoid: boolean } | null>(null);
  const [failed, setFailed] = useState(false);

  return {
    /** The trip under way kept its route, though it was asked to change. */
    failed,
    dismissFailure: () => setFailed(false),
    choice(option: Avoidance) {
      const trip = option === "avoidFerries" || motorised ? journey : null;
      const wanted = changing?.option === option ? changing : null;
      const save = (avoid: boolean) => useDirectionsStore.getState()[SAVE[option]](avoid);
      return {
        avoided: wanted?.avoid ?? !!(trip ?? saved)[option],
        changing: wanted !== null,
        disabled: trip !== null && (!guiding || changing !== null),
        change: async (avoid: boolean) => {
          if (!trip) return save(avoid);
          setFailed(false);
          setChanging({ option, avoid });
          const change = tripAvoiding(option, avoid);
          const changed = change !== null && (await changeStops(change));
          setChanging(null);
          if (changed) save(avoid);
          else setFailed(true);
        },
      };
    },
  };
}
