"use client";

import {
  FASTER_ROUTE_DEFAULTS,
  fetchDirections,
  insertRouteStop,
  type LngLat,
  MAX_DIRECTIONS_WAYPOINTS,
  prepareRouteMatcher,
  type Route,
  remainingWaypoints,
  useNavigationStore,
  useSettingsStore,
  visitedRouteMeters,
} from "@openmapx/core";
import {
  compareWithRouteAhead,
  pointAheadAwayFrom,
  selectFasterRoute,
} from "@openmapx/core/navigation";
import { useLocale } from "next-intl";
import { useEffect } from "react";
import { groundTripPlan } from "./groundTripPlan";
import { useNavRecordingStore } from "./navRecordingStore";

/** How often to ask whether a better route exists. */
const CHECK_INTERVAL_MS = 300_000;

/** Only a router that knows current speeds adds the duration without them. */
const hasTraffic = (route: Route) => route.baselineDuration !== undefined;

/** The installed app guides on behind a hidden page, where nobody sees an offer. */
function offerUnseen(): boolean {
  return useNavigationStore.getState().navigationAuthority === "native" && document.hidden;
}

/**
 * Periodically re-plans from the driver's current position, keeps the arrival
 * time current where the router knows the traffic, and offers a materially
 * faster route.
 */
export function useFasterRoute(): void {
  const locale = useLocale();
  const route = useNavigationStore((s) => s.route);
  const connectivity = useNavigationStore((s) => s.connectivity);
  const enabled = useSettingsStore((s) => s.fasterRoutes);

  useEffect(() => {
    if (!enabled && useNavigationStore.getState().fasterRoute) {
      // Turning offers off also withdraws an offer already on screen, but it
      // does not mark the trip as dismissed: re-enabling the setting should
      // resume normal polling.
      useNavigationStore.getState().clearFasterRoute();
    }
  }, [enabled]);

  // A position change invalidates an offer computed from the old route.
  const offRoute = useNavigationStore((s) => s.offRoute);
  useEffect(() => {
    if ((offRoute || connectivity === "offline") && useNavigationStore.getState().fasterRoute) {
      useNavigationStore.getState().clearFasterRoute();
    }
  }, [offRoute, connectivity]);

  // Otherwise an offer could be taken automatically without having been seen.
  useEffect(() => {
    const withdraw = () => {
      if (offerUnseen()) useNavigationStore.getState().clearFasterRoute();
    };
    document.addEventListener("visibilitychange", withdraw);
    return () => document.removeEventListener("visibilitychange", withdraw);
  }, []);

  useEffect(() => {
    if (!route || route.geometry.length < 2) return;

    // One index for the route this polling cycle belongs to. The effect is keyed
    // on the route, so a reroute tears the cycle down and the next one indexes
    // the new geometry — nothing is built inside `check`.
    const matcher = prepareRouteMatcher(route.geometry);

    let cancelled = false;
    // A slow response must not overlap the next tick's own request. Scoped to
    // this effect run, so a route change (which tears the effect down)
    // implicitly clears it — the next run starts with a fresh `false`.
    let inFlight = false;

    // A plan for chosen times has no duration without traffic, even from a router
    // that knows it. Then the router's first answer for now tells.
    const { journey } = useNavigationStore.getState();
    const forChosenTime = !!(journey?.timeMode || journey?.schedules);
    let mayKnowTraffic = hasTraffic(route) || forChosenTime;

    const mayOffer = () =>
      useSettingsStore.getState().fasterRoutes &&
      !useNavigationStore.getState().fasterRouteSuppressed;

    // The installed app works out the arrival itself, from the route it was given.
    const keepsArrival = () =>
      mayKnowTraffic && useNavigationStore.getState().navigationAuthority === "browser";

    // The answers belong to the route used to request them.
    const isCurrent = () => {
      const s = useNavigationStore.getState();
      return (
        !cancelled &&
        s.route === route &&
        s.status === "navigating" &&
        s.mode === "driving" &&
        !s.offRoute &&
        !s.coasting &&
        !s.weakGps &&
        s.connectivity !== "offline" &&
        !offerUnseen() &&
        (keepsArrival() || mayOffer())
      );
    };

    const check = async () => {
      const s = useNavigationStore.getState();
      const { progress } = s;
      if (inFlight || !isCurrent() || s.kind !== "ground" || !progress) return;
      if (useNavRecordingStore.getState().replaying) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const trip = groundTripPlan(s, useSettingsStore.getState().avoidIncidents);
      if (!trip) return;

      const { alongMeters } = progress;
      const remainingSeconds = (progress.etaEpochMs - Date.now()) / 1000;
      // No non-negative candidate can save enough of a trip this short to clear
      // the acceptance floor, so only a newer time for the trip is worth asking.
      if (!keepsArrival() && remainingSeconds <= FASTER_ROUTE_DEFAULTS.minSavedSeconds) {
        s.clearFasterRoute();
        return;
      }

      const request = async (waypoints: LngLat[]) => {
        const { routes, provider } = await fetchDirections({
          waypoints,
          mode: "driving",
          heading: progress.bearing,
          // Another router's times are no measure for this route.
          provider: s.routeProvider ?? undefined,
          units: useSettingsStore.getState().units,
          lang: locale,
          ...trip.options,
        });
        return { routes: routes ?? [], provider };
      };

      inFlight = true;
      try {
        const waypoints = remainingWaypoints(
          matcher,
          trip.waypoints,
          progress.snapped,
          visitedRouteMeters(progress),
        );
        const { routes: candidates, provider } = await request(waypoints);
        const [preferred] = candidates;
        if (!isCurrent() || !preferred) return;
        mayKnowTraffic = hasTraffic(route) || hasTraffic(preferred);
        const { divergent, ...ahead } = compareWithRouteAhead(route, alongMeters, candidates);
        let { refreshed } = ahead;

        // Where the router prefers other roads, ask it for these ones.
        const via =
          !refreshed && hasTraffic(preferred) && waypoints.length < MAX_DIRECTIONS_WAYPOINTS
            ? pointAheadAwayFrom(route, alongMeters, preferred)
            : null;
        if (via) {
          const held = await request(insertRouteStop(matcher, waypoints, via, alongMeters)).catch(
            () => null,
          );
          if (!isCurrent()) return;
          ({ refreshed } = compareWithRouteAhead(route, alongMeters, held?.routes ?? []));
        }
        const timed = refreshed && hasTraffic(refreshed) ? refreshed : null;
        const now = useNavigationStore.getState();
        if (timed && keepsArrival()) now.setRouteTiming({ route: timed, fromMeters: alongMeters });
        if (!mayOffer()) return;

        const latest = now.progress ?? progress;
        const faster = selectFasterRoute(divergent, timed?.duration ?? remainingSeconds, {
          ...FASTER_ROUTE_DEFAULTS,
          speedMps: latest.speedMps,
          travelledMeters: latest.alongMeters - alongMeters,
        });
        if (!faster) {
          // An earlier offer nobody answered no longer holds.
          now.clearFasterRoute();
          return;
        }
        now.proposeFasterRoute({
          route: faster.route,
          destinationWaypoints: waypoints,
          alternatives: candidates.filter((r) => r !== faster.route),
          provider,
          savedSeconds: faster.savedSeconds,
          // Keeps an updated offer from being announced again.
          proposedAtMs: now.fasterRoute?.proposedAtMs ?? Date.now(),
        });
      } catch {
        // Offline, timeout, HTTP error, or malformed data: skip this cycle.
        // Building the request must not be able to break navigation either.
      } finally {
        inFlight = false;
      }
    };

    // Only a trip resumed after a reload has its place on the route by now. The
    // newer time is not kept with it.
    if (keepsArrival() && useNavigationStore.getState().progress) void check();
    const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [route, locale]);
}
