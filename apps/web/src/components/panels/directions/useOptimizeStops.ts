"use client";

import type { LngLat, Waypoint } from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  useDirectionsStore,
  useOptimizeRoute,
  useSettingsStore,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { shallow } from "zustand/shallow";
import { planErrorText } from "./RouteResultStates";

/** Whether two itineraries hold the same stops, at the same places, in the same order. */
function sameStops(a: readonly Waypoint[], b: readonly Waypoint[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (wp, i) =>
        wp.id === b[i]?.id &&
        wp.coords?.[0] === b[i]?.coords?.[0] &&
        wp.coords?.[1] === b[i]?.coords?.[1],
    )
  );
}

function optimizationOptions(s: ReturnType<typeof useDirectionsStore.getState>) {
  return {
    mode: s.mode,
    avoidHighways: s.avoidHighways,
    avoidTolls: s.avoidTolls,
    avoidFerries: s.avoidFerries,
    bikeProfile: s.bikeProfile,
    bikeHillPreference: s.bikeHillPreference,
    bikePreferQuietRoads: s.bikePreferQuietRoads,
    bikePreferSmoothSurfaces: s.bikePreferSmoothSurfaces,
    bikeSpeedKmh: s.bikeSpeedKmh,
  };
}

/**
 * Asks for the shortest order of a trip's stops and applies it. The caller must
 * stay mounted while details views replace the main view, so an answer that
 * lands while the user reads a route's details still applies.
 */
export function useOptimizeStops(routeWaypoints: LngLat[], onNotify: (message: string) => void) {
  const t = useTranslations("directions");
  const units = useSettingsStore((s) => s.units);
  const optimizeMutation = useOptimizeRoute(CALLER_SHOWS_ERRORS);

  const optimize = () => {
    if (routeWaypoints.length < 3) return;
    const requested = useDirectionsStore.getState();
    const routeOptions = optimizationOptions(requested);
    const isCurrent = () => {
      const current = useDirectionsStore.getState();
      return (
        sameStops(requested.waypoints, current.waypoints) &&
        shallow(routeOptions, optimizationOptions(current))
      );
    };
    optimizeMutation.mutate(
      { waypoints: routeWaypoints, ...routeOptions, units },
      {
        onSuccess: (result) => {
          if (!isCurrent()) return;
          const current = useDirectionsStore.getState();
          if (current.hasScheduleConstraints()) {
            onNotify(t("scheduleOptimizeBlocked"));
          } else if (result.optimizedOrder && current.applyWaypointOrder(result.optimizedOrder)) {
            onNotify(t("routeOptimized"));
          } else {
            onNotify(t("routeRequestFailed"));
          }
        },
        onError: (error) => {
          if (isCurrent()) onNotify(t(planErrorText(error)));
        },
      },
    );
  };

  return { optimize, isPending: optimizeMutation.isPending };
}
