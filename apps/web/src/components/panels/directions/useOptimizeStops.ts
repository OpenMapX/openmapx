"use client";

import {
  bicycleOptions,
  CALLER_SHOWS_ERRORS,
  honoursRoadAvoidance,
  useCapabilities,
  useDirectionsStore,
  useOptimizeRoute,
  useSettingsStore,
  type Waypoint,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { shallow } from "zustand/shallow";
import { routeTarget } from "@/lib/directions/routeTarget";
import {
  drivingWallClocks,
  placedCoordinates,
  tripComplete,
  tripWallClocks,
} from "./directionsRequests";
import { planErrorText } from "./RouteResultStates";

/** Whether two itineraries hold the same stops, at the same places, in the same order. */
function sameStops(a: readonly Waypoint[], b: readonly Waypoint[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (wp, i) =>
        wp.id === b[i]?.id &&
        wp.coords?.[0] === b[i]?.coords?.[0] &&
        wp.coords?.[1] === b[i]?.coords?.[1] &&
        shallow(routeTarget(wp), routeTarget(b[i])),
    )
  );
}

function optimizationOptions(s: ReturnType<typeof useDirectionsStore.getState>) {
  const roads = honoursRoadAvoidance(s.mode);
  // A visit duration keeps optimization available, but the scheduled planner
  // uses the trip clock for every mode, even walking and cycling.
  const scheduled = s.waypoints.some((wp) => wp.schedule !== undefined);
  return {
    mode: s.mode,
    provider: s.routingProvider ?? undefined,
    avoidHighways: roads && s.avoidHighways,
    avoidTolls: roads && s.avoidTolls,
    avoidFerries: s.avoidFerries,
    avoidClosures: useSettingsStore.getState().avoidIncidents,
    ...bicycleOptions(s.mode, s),
    ...(scheduled
      ? tripWallClocks(s.timeMode, s.tripTime)
      : drivingWallClocks(s.mode, s.timeMode, s.tripTime)),
  };
}

/**
 * Asks for the shortest order of a trip's stops and applies it. The caller must
 * stay mounted while details views replace the main view, so an answer that
 * lands while the user reads a route's details still applies.
 */
export function useOptimizeStops(onNotify: (message: string) => void) {
  const t = useTranslations("directions");
  const units = useSettingsStore((s) => s.units);
  const optimizeMutation = useOptimizeRoute(CALLER_SHOWS_ERRORS);
  const provider = useDirectionsStore((s) => s.routingProvider);
  const mode = useDirectionsStore((s) => s.mode);
  const { services } = useCapabilities();
  // Keep the user's choice of engine. Older servers may not advertise this yet.
  const engines = provider
    ? [services[provider]]
    : Object.values(services).filter((engine) => engine.available && engine.modes?.includes(mode));
  const allowed =
    engines.length === 0 ||
    engines.some((engine) => engine?.optimizationModes?.includes(mode) ?? true);

  const optimize = () => {
    if (!allowed) return;
    const requested = useDirectionsStore.getState();
    if (requested.waypoints.length < 3 || !tripComplete(requested.waypoints)) return;
    const routeWaypoints = placedCoordinates(requested.waypoints);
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

  return { optimize, allowed, isPending: optimizeMutation.isPending };
}
