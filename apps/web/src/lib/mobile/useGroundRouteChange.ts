"use client";

import {
  type JourneyIntent,
  type LngLat,
  type NavigationRouteOptions,
  type Route,
  type RouteSelectionIntent,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback } from "react";
import { groundTripPlan } from "../navigation/groundTripPlan";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";
import { nativeGroundPackage } from "./nativeGroundPackage";

/** A route for the trip under way, with the trip it belongs to. */
export interface GroundRouteReplacement {
  route: Route;
  alternatives: readonly Route[];
  waypoints: readonly LngLat[];
  options: NavigationRouteOptions;
  provider: string | null;
  journey: JourneyIntent | null;
  intent: RouteSelectionIntent;
  /** Whether the change is still asked for when its turn to be sent comes. */
  wanted?: () => boolean;
}

/** Changing the route of the ground trip under way, under whichever authority owns it. */
export function useGroundRouteChange() {
  const { browserAuthority, commands } = useMobileRuntimeContext();
  const locale = useLocale() === "de" ? "de" : "en";

  /**
   * Has the native session follow another route instead of the one it follows
   * now, and says whether it does. Its snapshot then brings the new route to
   * the page.
   */
  const replaceNativeRoute = useCallback(
    async (next: GroundRouteReplacement): Promise<boolean> => {
      const { mode, parkingLeg, nativeSessionId, nativeRouteFingerprint } =
        useNavigationStore.getState();
      const built = nativeGroundPackage({
        journey: next.journey ?? undefined,
        parkingLeg,
        route: next.route,
        alternatives: next.alternatives,
        mode,
        destinationWaypoints: next.waypoints,
        routeProvider: next.provider ?? undefined,
        routeSelectionIntent: next.intent,
        routeOptions: next.options,
        locale,
        units: useSettingsStore.getState().units,
      });
      if (!commands || !built.ok) return false;
      const wanted = () => {
        const current = useNavigationStore.getState();
        return (
          current.nativeSessionId === nativeSessionId &&
          current.nativeRouteFingerprint === nativeRouteFingerprint &&
          (next.wanted?.() ?? true)
        );
      };
      return commands.replaceRoute(built.startPackage, wanted).then(
        () => true,
        () => false,
      );
    },
    [commands, locale],
  );

  /** Follows one of the routes offered for the trip under way. */
  const selectRoute = useCallback(
    async (index: number) => {
      const store = useNavigationStore.getState();
      if (browserAuthority) {
        store.selectRoute(index);
        return;
      }
      const route = store.routes[index];
      const plan = groundTripPlan(store, useSettingsStore.getState().avoidIncidents);
      if (!route || !plan || index === store.activeRouteIndex) return;
      await replaceNativeRoute({
        ...plan,
        route,
        alternatives: store.routes.filter((_, i) => i !== index),
        provider: store.routeProvider,
        journey: store.journey,
        intent: "userSelected",
      });
    },
    [browserAuthority, replaceNativeRoute],
  );

  /** Follows the faster route on offer. */
  const acceptFasterRoute = useCallback(
    async (intent: RouteSelectionIntent) => {
      const store = useNavigationStore.getState();
      if (browserAuthority) {
        store.acceptFasterRoute(intent);
        return;
      }
      const { fasterRoute } = store;
      const plan = groundTripPlan(store, useSettingsStore.getState().avoidIncidents);
      store.clearFasterRoute();
      if (!fasterRoute || !plan) return;
      await replaceNativeRoute({
        route: fasterRoute.route,
        alternatives: fasterRoute.alternatives,
        waypoints: fasterRoute.destinationWaypoints ?? plan.waypoints,
        options: plan.options,
        provider: fasterRoute.provider ?? store.routeProvider,
        journey: store.journey,
        intent,
      });
    },
    [browserAuthority, replaceNativeRoute],
  );

  return { selectRoute, acceptFasterRoute, replaceNativeRoute } as const;
}
