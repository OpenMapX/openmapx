"use client";

import {
  type JourneyIntent,
  type LngLat,
  type NavigationRouteOptions,
  type Route,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback } from "react";
import { groundTripPlan } from "../navigation/groundTripPlan";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";
import { nativeGroundPackage } from "./nativeGroundPackage";
import { CommandError } from "./navigationCommands";

/** How often a new route is offered to a native session that moved on meanwhile. */
const REPLACE_ATTEMPTS = 3;

/** A route for the trip under way, with the trip it belongs to. */
export interface GroundRouteReplacement {
  route: Route;
  alternatives: readonly Route[];
  waypoints: readonly LngLat[];
  options: NavigationRouteOptions;
  provider: string | null;
  journey: JourneyIntent | null;
}

/** Changing the route of the ground trip under way, under whichever authority owns it. */
export function useGroundRouteChange() {
  const { browserAuthority, commands } = useMobileRuntimeContext();
  const locale = useLocale() === "de" ? "de" : "en";

  /**
   * Has the native session follow another route, and says whether it does. Its
   * snapshot then brings the new route to the page.
   *
   * Every position moves the session's revision on, so a command sent just as
   * one arrives is refused. It is sent again while the route it replaces is
   * still the one being followed.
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
        routeSelectionIntent: "userSelected",
        routeOptions: next.options,
        locale,
        units: useSettingsStore.getState().units,
      });
      if (!commands || !built.ok) return false;
      for (let attempt = 1; ; attempt++) {
        try {
          await commands.replace(built.startPackage);
          return true;
        } catch (error) {
          await commands.requestSnapshot();
          const current = useNavigationStore.getState();
          const movedOn =
            error instanceof CommandError &&
            error.nativeCode === "revision-conflict" &&
            current.nativeSessionId === nativeSessionId &&
            current.nativeRouteFingerprint === nativeRouteFingerprint;
          if (!movedOn || attempt === REPLACE_ATTEMPTS) return false;
        }
      }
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
      });
    },
    [browserAuthority, replaceNativeRoute],
  );

  return { selectRoute, replaceNativeRoute } as const;
}
