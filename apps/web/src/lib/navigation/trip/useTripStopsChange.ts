"use client";

import {
  fetchDirections,
  type JourneyIntent,
  type LngLat,
  type NavProgress,
  routeStopWaypointPositions,
  travellerHeading,
  useNavigationStore,
  useSettingsStore,
  visitedRouteMeters,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback, useEffect, useRef } from "react";
import { groundRouteOptions, groundTripPlan } from "./groundTripPlan";
import { type GroundRouteReplacement, useGroundRouteChange } from "./useGroundRouteChange";

export interface TripStopsChange {
  /** The current position, then the stops to visit from now on. */
  waypoints: LngLat[];
  /** The journey with the same change. The new route has its options. */
  journey: JourneyIntent;
  /** Whether the new route is the traveller's own choice, which it is unless this says otherwise. */
  routeSelectionIntent?: GroundRouteReplacement["routeSelectionIntent"];
  /** The routing source to ask when the trip has none of its own. */
  provider?: string;
  /** Whether the change is still asked for. */
  wanted?: () => boolean;
}

/**
 * Plans the trip under way anew with other stops or options. It goes on guiding
 * meanwhile, and says itself when it follows the changed route.
 */
export function useTripStopsChange() {
  const { replaceRoute } = useGroundRouteChange();
  const locale = useLocale();
  const pending = useRef<{ controller: AbortController; wanted: () => boolean } | null>(null);

  const cancel = useCallback(() => {
    pending.current?.controller.abort();
    pending.current = null;
  }, []);
  /** Drops a change that is no longer asked for. */
  const cancelUnwanted = useCallback(() => {
    if (pending.current && !pending.current.wanted()) cancel();
  }, [cancel]);
  useEffect(() => cancel, [cancel]);

  /** Resolves to whether the trip follows the changed route. */
  const changeStops = useCallback(
    async (change: TripStopsChange): Promise<boolean> => {
      cancel();
      const wanted = change.wanted ?? (() => true);
      const store = useNavigationStore.getState();
      const { units, avoidIncidents } = useSettingsStore.getState();
      const trip = groundTripPlan(store, avoidIncidents);
      if (!store.route || !trip || store.status !== "navigating" || !wanted()) return false;
      const routeOptions = groundRouteOptions(store.mode, change.journey, avoidIncidents);
      const requestedProvider = store.routeProvider ?? change.provider;
      const controller = new AbortController();
      const own = { controller, wanted };
      pending.current = own;
      const stops = routeStopWaypointPositions(store.route.geometry, trip.waypoints);
      const stopsAhead = (progress: NavProgress | null) =>
        stops.filter((stop) => stop.final || stop.alongMeters > visitedRouteMeters(progress))
          .length;
      const ahead = stopsAhead(store.progress);
      const stillNavigating = () => {
        const current = useNavigationStore.getState();
        return (
          !controller.signal.aborted &&
          pending.current === own &&
          current.tripSessionId === store.tripSessionId &&
          current.tripPlanId === store.tripPlanId &&
          // A new route from a road that was left, or to a stop visited since, leads back.
          current.status === "navigating" &&
          stopsAhead(current.progress) === ahead &&
          wanted()
        );
      };
      const unsubscribe = useNavigationStore.subscribe(() => {
        if (!stillNavigating()) controller.abort();
      });
      try {
        const res = await fetchDirections(
          {
            waypoints: change.waypoints,
            mode: store.mode,
            heading: store.progress ? travellerHeading(store.progress) : undefined,
            provider: requestedProvider,
            ...routeOptions,
            units,
            lang: locale,
          },
          undefined,
          { signal: controller.signal, timeoutMs: 15_000 },
        );
        const next = res.routes?.[res.activeRouteIndex ?? 0];
        if (!next || (requestedProvider && res.provider !== requestedProvider)) return false;
        return await replaceRoute({
          trip: store,
          route: next,
          destinationWaypoints: change.waypoints,
          routeOptions,
          routeProvider: res.provider ?? requestedProvider,
          roadConditionImpact: res.roadConditionImpact,
          journey: change.journey,
          routeSelectionIntent: change.routeSelectionIntent ?? "userSelected",
          wanted: stillNavigating,
        });
      } catch {
        return false;
      } finally {
        unsubscribe();
        if (pending.current === own) pending.current = null;
      }
    },
    [cancel, locale, replaceRoute],
  );

  return { changeStops, cancel, cancelUnwanted } as const;
}
