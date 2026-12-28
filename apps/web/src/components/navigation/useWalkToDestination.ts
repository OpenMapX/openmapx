"use client";

import {
  fetchDirections,
  type JourneyIntent,
  type LngLat,
  type Route,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tripLocale } from "@/lib/navigation/trip/groundPackage";
import { useStartNavigation } from "@/lib/navigation/trip/useStartNavigation";

/** What a walk avoids: ferries if the trip avoided them, and closures as set now. */
export function useWalkingOptions(journey: JourneyIntent | null | undefined) {
  const avoidClosures = useSettingsStore((s) => s.avoidIncidents);
  const avoidFerries = !!journey?.avoidFerries;
  return useMemo(
    () => ({ avoidHighways: false, avoidTolls: false, avoidFerries, avoidClosures }),
    [avoidFerries, avoidClosures],
  );
}

interface PlannedWalk {
  route: Route;
  alternatives: Route[];
  provider?: string;
}

export interface UseWalkToDestinationOptions {
  /** Where the vehicle stands; null while there is no walk to plan. */
  from: LngLat | null;
  to: LngLat | null;
  /** The journey that the walk completes. */
  journey: JourneyIntent | null | undefined;
  /** Ends the arrived trip that the walk continues. Without it the walk is a trip of its own. */
  completeArrival?: () => Promise<boolean>;
}

/** Plans the walk from the vehicle to the destination and starts it when asked. */
export function useWalkToDestination({
  from,
  to,
  journey,
  completeArrival,
}: UseWalkToDestinationOptions) {
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const walkingOptions = useWalkingOptions(journey);
  const { startGround } = useStartNavigation();
  const [plan, setPlan] = useState<PlannedWalk | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    setPlan(null);
    setIsLoading(from !== null && to !== null);
    if (!from || !to) return;
    let active = true;
    void fetchDirections({
      waypoints: [from, to],
      mode: "walking",
      ...walkingOptions,
      units,
      lang: locale,
    })
      .then(({ routes: [route, ...alternatives], provider }) => {
        if (active && route) setPlan({ route, alternatives, ...(provider ? { provider } : {}) });
      })
      .catch(() => {
        // The card then offers no walk.
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [from, to, walkingOptions, units, locale]);

  /** Runs one start of a next leg at a time, and says whether it did. */
  const handOff = useCallback(async (start: () => Promise<boolean>): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setIsStarting(true);
    try {
      return await start();
    } catch {
      return false;
    } finally {
      inFlight.current = false;
      setIsStarting(false);
    }
  }, []);

  const startWalking = useCallback(
    () =>
      handOff(async () => {
        if (!plan || !from || !to) return false;
        if (completeArrival && !(await completeArrival())) return false;
        const started = await startGround({
          journey: journey ?? undefined,
          ...(completeArrival && { continuesTrip: true }),
          route: plan.route,
          alternatives: plan.alternatives,
          mode: "walking",
          destinationWaypoints: [from, to],
          routeProvider: plan.provider,
          routeSelectionIntent: "userSelected",
          routeOptions: walkingOptions,
          locale: tripLocale(locale),
          units,
        });
        return started.ok;
      }),
    [handOff, plan, from, to, journey, completeArrival, startGround, walkingOptions, locale, units],
  );

  return {
    walkingRoute: plan?.route ?? null,
    isWalkingLoading: isLoading,
    startWalking,
    handOff,
    isStarting,
  } as const;
}
