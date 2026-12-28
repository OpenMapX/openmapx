"use client";

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { type GroundTripInput, groundPackage, tripLocale } from "./groundPackage";
import { groundTripPlan } from "./groundTripPlan";
import type { FollowedPlan } from "./tripCommands";

/** A route for the trip under way, with what changes along with it. */
export interface GroundRouteReplacement
  extends Omit<GroundTripInput, "mode" | "parkingLeg" | "locale" | "units"> {
  /** The trip as it was when the change was asked for. It must follow the same route still. */
  trip: FollowedPlan & Pick<GroundTripInput, "mode" | "parkingLeg">;
  /** Whether the change is still asked for when its turn to be sent comes. */
  wanted?: () => boolean;
}

/** Changing the route of the ground trip under way. */
export function useGroundRouteChange() {
  const { commands } = useMobileRuntimeContext();
  const locale = tripLocale(useLocale());

  /**
   * Has the trip follow another route instead of the one it follows now, and
   * says whether it does. The session's snapshot brings the new route to the page.
   */
  const replaceRoute = useCallback(
    async ({ trip, wanted, ...next }: GroundRouteReplacement): Promise<boolean> => {
      const { mode, parkingLeg } = trip;
      const { units } = useSettingsStore.getState();
      const built = groundPackage({ ...next, mode, parkingLeg, locale, units });
      if (!commands || !built.ok) return false;
      return commands.replace(built.startPackage, trip, wanted).then(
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
        trip: store,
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
