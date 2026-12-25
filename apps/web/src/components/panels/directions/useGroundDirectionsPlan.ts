"use client";

import {
  type DirectionsResult,
  directionsQueryKey,
  type EvDirectionsResult,
  formatDuration,
  isTimedGroundMode,
  type ScheduledDirectionsResult,
  type TravelMode,
} from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForField,
  contributorsForNestedRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale } from "next-intl";
import { useMemo } from "react";
import { MODES } from "@/components/panels/directions/ModeSelector";
import { routeAttributions } from "@/lib/routeAttributions";
import { evPlanTrip } from "./evPlanTrip";
import { planState } from "./RouteResultStates";
import { buildArrivalContext } from "./routeArrival";
import { useCachedQueryData } from "./useCachedQueryData";
import { useGroundRouteQueries } from "./useGroundRouteQueries";
import { useRouteImpacts } from "./useRouteImpacts";

/** A mode button's duration and the receipts that own it. */
export interface ModeDuration {
  time: string;
  contributors: Attribution[];
}

const DURATION_MODES = MODES.filter((button) => button.mode !== "transit" && !button.disabled).map(
  (button) => button.mode,
);

const hasNoRoutes = (result: { routes: readonly unknown[] }) => result.routes.length === 0;

/**
 * The ground, scheduled and EV plans of the trip in the directions store, with
 * what the panel shows around them: the displayed result's attribution, the
 * fastest route, route impacts and the durations other modes already know.
 * Only one of the three plans runs: the scheduled plan takes over once a stop
 * carries a time window, and EV mode plans charge stops instead.
 */
export type GroundDirectionsPlan = ReturnType<typeof useGroundDirectionsPlan>;

export function useGroundDirectionsPlan() {
  const locale = useLocale();
  const registry = useIntegrationRegistry();
  const {
    waypoints,
    routeMode,
    timeMode,
    tripClocks,
    origin,
    destination,
    routeWaypoints,
    allWaypointsFilled,
    settings,
    garageVehicles,
    options,
    groundRequest,
    scheduleRequest,
    evRequest,
    directionsQuery,
    scheduledQuery,
    evQuery,
  } = useGroundRouteQueries();
  const arrivalContext = buildArrivalContext({ timeMode, ...tripClocks, origin, destination });

  const displayed: DirectionsResult | ScheduledDirectionsResult | undefined = scheduleRequest
    ? scheduledQuery.data
    : directionsQuery.data;
  const multiStop = waypoints.length > 2;
  const routingAttributions = useMemo<Attribution[]>(() => {
    const routes = displayed?.routes ?? [];
    // A plain multi-stop trip shows one route with its legs.
    const legsShown = !scheduleRequest && multiStop;
    const shown = legsShown ? routes.slice(0, 1) : routes;
    return snapshotContributors(
      ...shown.map((route) =>
        snapshotContributors(
          routeAttributions(registry, displayed?.provider, route, [
            "distance",
            "duration",
            "mode",
            ...(route.summary ? ["summary"] : []),
            ...(route.usesLocalAccessRoad ? ["usesLocalAccessRoad"] : []),
            ...((route.mode === "walking" || route.mode === "cycling") && route.elevation?.length
              ? ["geometry", "elevation"]
              : []),
          ]),
          ...(legsShown && route.legs.length > 1
            ? route.legs.map((leg, index) =>
                contributorsForNestedRecordFields(
                  route,
                  [{ field: `legs.${index}`, record: leg }],
                  ["duration", "distance"],
                ),
              )
            : []),
        ),
      ),
    );
  }, [registry, displayed, scheduleRequest, multiStop]);

  const evTrip = evQuery.data ? evPlanTrip(evQuery.data, waypoints) : null;

  const impactRoutes = displayed?.routes ?? [];
  const fastestRouteIndex = useMemo(
    () =>
      impactRoutes.length === 0
        ? -1
        : impactRoutes.reduce(
            (fastest, route, index) =>
              route.duration < (impactRoutes[fastest]?.duration ?? Number.POSITIVE_INFINITY)
                ? index
                : fastest,
            0,
          ),
    [impactRoutes],
  );
  const impacts = useRouteImpacts({
    routes: impactRoutes,
    destination,
    vehicles: garageVehicles,
    homeElectricityPrice: settings.evHomePricePerKwh,
    homeElectricityCurrency: settings.evHomeCurrency,
  });

  // The plans other modes already hold for this trip, read without fetching
  // and re-read whenever the cache changes, so a mode's duration appears as
  // soon as its plan lands.
  const cachedPlanKeys = DURATION_MODES.map((candidate) =>
    directionsQueryKey({
      ...options,
      waypoints: routeWaypoints,
      mode: candidate,
      // The pin belongs to the shown mode; the other modes were planned unpinned.
      provider: candidate === routeMode ? groundRequest.provider : undefined,
      departAt: isTimedGroundMode(candidate) ? tripClocks.departAt : undefined,
      arriveBy: isTimedGroundMode(candidate) ? tripClocks.arriveBy : undefined,
    }),
  );
  const cachedPlans = useCachedQueryData<DirectionsResult>(cachedPlanKeys);
  const cachedDuration = (candidate: TravelMode): ModeDuration | undefined => {
    if (!allWaypointsFilled) return undefined;
    const index = DURATION_MODES.indexOf(candidate);
    const route = cachedPlans[index]?.routes[0];
    return route?.duration !== undefined
      ? {
          time: formatDuration(route.duration, locale),
          contributors: contributorsForField(route, "duration"),
        }
      : undefined;
  };

  return {
    routeWaypoints,
    allWaypointsFilled,
    multiStop,
    groundRequest,
    scheduleRequest,
    evRequest,
    arrivalContext,
    directionsQuery,
    directions: planState<DirectionsResult>(directionsQuery, hasNoRoutes),
    scheduled: planState<ScheduledDirectionsResult>(scheduledQuery, hasNoRoutes),
    ev: planState<EvDirectionsResult>(evQuery, hasNoRoutes),
    evTrip,
    displayed,
    routingAttributions,
    fastestRouteIndex,
    impacts,
    cachedDuration,
  };
}
