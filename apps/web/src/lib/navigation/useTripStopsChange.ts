"use client";

import {
  fetchDirections,
  type JourneyIntent,
  type LngLat,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback, useEffect, useRef } from "react";
import { useGroundRouteChange } from "@/lib/mobile/useGroundRouteChange";
import { groundTripPlan } from "./groundTripPlan";

export interface TripStopsChange {
  /** The current position, then the stops to visit from now on. */
  waypoints: LngLat[];
  /** The journey with the same change. */
  journey: JourneyIntent | null;
  /** The routing source to ask when the trip has none of its own. */
  provider?: string;
  /** Whether the change is still asked for. */
  wanted?: () => boolean;
}

/** Plans the trip under way anew with other stops, under whichever authority owns it. */
export function useTripStopsChange() {
  const { replaceNativeRoute } = useGroundRouteChange();
  const locale = useLocale();
  const pending = useRef<{
    controller: AbortController;
    release: () => void;
    wanted: () => boolean;
  } | null>(null);

  const cancel = useCallback(() => {
    const current = pending.current;
    if (!current) return;
    current.controller.abort();
    pending.current = null;
    current.release();
  }, []);
  /** Drops a change that is no longer asked for. */
  const cancelUnwanted = useCallback(() => {
    if (pending.current && !pending.current.wanted()) cancel();
  }, [cancel]);
  useEffect(() => cancel, [cancel]);

  /** Resolves to whether the trip follows the changed stops. */
  const changeStops = useCallback(
    async (change: TripStopsChange): Promise<boolean> => {
      cancel();
      const wanted = change.wanted ?? (() => true);
      const store = useNavigationStore.getState();
      const { units, avoidIncidents } = useSettingsStore.getState();
      const trip = groundTripPlan(store, avoidIncidents);
      const { route } = store;
      if (!route || !trip || store.status !== "navigating" || !wanted()) return false;
      const requestedProvider = store.routeProvider ?? change.provider;
      const controller = new AbortController();

      // The installed app keeps guiding, and says itself when the trip changes.
      const native = store.navigationAuthority === "native";
      if (!native) store.beginReroute();
      const ownsRoute = () => {
        const current = useNavigationStore.getState();
        if (native)
          return (
            current.nativeSessionId === store.nativeSessionId &&
            current.nativeRouteFingerprint === store.nativeRouteFingerprint
          );
        return (
          current.route === route &&
          current.routeOptions === store.routeOptions &&
          current.routeProvider === store.routeProvider &&
          current.destinationWaypoints === store.destinationWaypoints &&
          current.navigationStartedAtMs === store.navigationStartedAtMs &&
          current.navigationAuthority === "browser" &&
          current.status === "rerouting"
        );
      };
      const release = () => {
        if (!native && ownsRoute()) useNavigationStore.setState({ status: "navigating" });
      };
      const fail = () => {
        if (native) return;
        release();
        useNavigationStore.getState().signalRerouteFailed();
      };
      const own = { controller, release, wanted };
      pending.current = own;
      const stillNavigating = () =>
        !controller.signal.aborted && pending.current === own && ownsRoute() && wanted();
      const unsubscribe = useNavigationStore.subscribe(() => {
        if (!stillNavigating()) controller.abort();
      });
      try {
        const res = await fetchDirections(
          {
            waypoints: change.waypoints,
            mode: store.mode,
            heading: store.progress?.bearing,
            provider: requestedProvider,
            ...trip.options,
            units,
            lang: locale,
          },
          undefined,
          { signal: controller.signal, timeoutMs: 15_000 },
        );
        if (!stillNavigating()) return false;
        const next = res.routes?.[res.activeRouteIndex ?? 0];
        if (!next || (requestedProvider && res.provider !== requestedProvider)) {
          fail();
          return false;
        }
        if (native)
          return await replaceNativeRoute({
            route: next,
            alternatives: [],
            waypoints: change.waypoints,
            options: trip.options,
            provider: res.provider ?? store.routeProvider,
            journey: change.journey,
            intent: "userSelected",
            wanted: stillNavigating,
          });
        useNavigationStore
          .getState()
          .changeStops(next, change.waypoints, res.provider, change.journey);
        return true;
      } catch {
        if (stillNavigating()) fail();
        return false;
      } finally {
        unsubscribe();
        if (pending.current === own) {
          release();
          pending.current = null;
        }
      }
    },
    [cancel, locale, replaceNativeRoute],
  );

  return { changeStops, cancel, cancelUnwanted } as const;
}
