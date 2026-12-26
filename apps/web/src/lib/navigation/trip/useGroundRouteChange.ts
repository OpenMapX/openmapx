"use client";

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { type GroundTripInput, groundPackage } from "./groundPackage";
import { groundTripPlan } from "./groundTripPlan";

/** A route for the trip under way, with what changes along with it. */
export interface GroundRouteReplacement
  extends Omit<GroundTripInput, "mode" | "parkingLeg" | "locale" | "units"> {
  /** Whether the change is still asked for when its turn to be sent comes. */
  wanted?: () => boolean;
}

/** Changing the route of the ground trip under way. */
export function useGroundRouteChange() {
  const { commands } = useMobileRuntimeContext();
  const locale = useLocale() === "de" ? "de" : "en";

  /**
   * Has the trip follow another route instead of the one it follows now, and
   * says whether it does. The session's snapshot brings the new route to the page.
   */
  const replaceRoute = useCallback(
    async ({ wanted = () => true, ...next }: GroundRouteReplacement): Promise<boolean> => {
      const { mode, parkingLeg, tripSessionId, tripFingerprint } = useNavigationStore.getState();
      const { units } = useSettingsStore.getState();
      const built = groundPackage({ ...next, mode, parkingLeg, locale, units });
      if (!commands || !built.ok) return false;
      const stillWanted = () => {
        const current = useNavigationStore.getState();
        return (
          current.tripSessionId === tripSessionId &&
          current.tripFingerprint === tripFingerprint &&
          wanted()
        );
      };
      return commands.replaceRoute(built.startPackage, stillWanted).then(
        () => true,
        () => false,
      );
    },
    [commands, locale],
  );

  /** Follows one of the routes offered for the trip under way; the first is the one followed. */
  const selectRoute = useCallback(
    async (index: number) => {
      const store = useNavigationStore.getState();
      const route = store.routes[index];
      const plan = groundTripPlan(store, useSettingsStore.getState().avoidIncidents);
      if (!route || !plan || index === 0) return;
      await replaceRoute({
        route,
        alternatives: store.routes.filter((_, i) => i !== index),
        destinationWaypoints: plan.waypoints,
        routeOptions: plan.options,
        routeProvider: store.routeProvider ?? undefined,
        // The routes on offer were planned and assessed together.
        roadConditionImpact: store.roadConditionImpact ?? undefined,
        journey: store.journey ?? undefined,
        routeSelectionIntent: "userSelected",
      });
    },
    [replaceRoute],
  );

  return { selectRoute, replaceRoute } as const;
}
