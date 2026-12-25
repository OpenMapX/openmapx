"use client";

import {
  type BoundingBox,
  fetchRoadConditionsWithStatus,
  isLiveNavigationStatus,
  type LngLat,
  PROGRESS_BUCKET_METERS,
  type PreparedRouteMatcher,
  paddedRouteAheadBounds,
  prepareRouteMatcher,
  progressBucket,
  progressBucketStartMeters,
  projectEventsToRoute,
  type RoadConditionEvent,
  type Route,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import type { NavIncidentResource, NavIncidentStatus } from "@openmapx/integration-framework/react";
import { useEffect, useMemo, useRef, useState } from "react";

/** Refetch this often so new closures/incidents appear mid-drive. */
const REFRESH_MS = 120_000;
/** Incidents beyond this are dropped from what consumers see — matches the old cap. */
const LOOKAHEAD_M = 25_000;
/**
 * The fetch window always reaches at least one bucket past the current one, so
 * the live position — anywhere inside its bucket — still retains a full 25 km
 * ahead horizon even right after crossing a bucket boundary.
 */
const WINDOW_LOOKAHEAD_M = PROGRESS_BUCKET_METERS + 25_000;

interface InternalState {
  /** The route this state belongs to; `null` once inactive/offline/disabled. */
  routeIdentity: Route | null;
  /** Events observed on this route, including warnings added by incomplete refreshes. */
  events: RoadConditionEvent[];
  status: NavIncidentStatus;
  successfulRevision: number;
}

const INACTIVE_STATE = (status: NavIncidentStatus): InternalState => ({
  routeIdentity: null,
  events: [],
  status,
  successfulRevision: 0,
});

/**
 * A dateline crossing produces two boxes. Either can supply warnings, but
 * both must answer completely before absence can clear a previous warning.
 */
async function fetchWindow(
  boxes: BoundingBox[],
  signal: AbortSignal,
): Promise<{ complete: boolean; noSource: boolean; events: RoadConditionEvent[] }> {
  const results = await Promise.all(
    boxes.map((box) =>
      fetchRoadConditionsWithStatus([box.west, box.south, box.east, box.north], { signal }),
    ),
  );
  return {
    complete: results.every((r) => r.ok && !r.partial && !r.truncated),
    noSource: results.every((r) => r.noSource),
    events: results.flatMap((r) => (r.ok ? r.events : [])),
  };
}

/**
 * The followed route. The shell sends its route anew with every full snapshot,
 * for example when the voice is switched off. The same road stays the same
 * route here, so its warnings do not disappear until the next answer.
 */
function useFollowedRoute(): Route | null {
  const route = useNavigationStore((s) => s.route);
  const road = useNavigationStore((s) => s.nativeRouteFingerprint);
  const [held, setHeld] = useState({ route, road });
  if (held.route === route || (road !== null && held.road === road)) return held.route;
  setHeld({ route, road });
  return route;
}

/**
 * The single owner of ground-navigation road-condition data. Fetches the
 * route-ahead window from the `road-conditions` capability, keyed on route
 * identity + 5 km progress bucket (not on every fix), projects each response
 * onto the route once, and exposes a truthful freshness status so a
 * baseline-arming consumer can tell "no data yet" from "fetch failed" from
 * "fetched, genuinely empty". Mount exactly once — in the nav-incident
 * provider — and share the result via context; every other consumer reads
 * that context instead of calling this hook again.
 */
export function useNavIncidents(): NavIncidentResource {
  const route = useFollowedRoute();
  const kind = useNavigationStore((s) => s.kind);
  const navStatus = useNavigationStore((s) => s.status);
  const along = useNavigationStore((s) => s.progress?.alongMeters ?? 0);
  const incidentAlerts = useSettingsStore((s) => s.incidentAlerts);
  const avoidIncidents = useSettingsStore((s) => s.avoidIncidents);
  const connectivity = useNavigationStore((s) => s.connectivity);
  const setLiveDataUnavailable = useNavigationStore((s) => s.setLiveDataUnavailable);
  const reportLiveDataSource = useNavigationStore((s) => s.reportLiveDataSource);
  // In the installed app the page warns of incidents, but a new closure does
  // not change the route the shell guides on, so it is no reason to ask there.
  const browserAuthority = useNavigationStore((s) => s.navigationAuthority) === "browser";
  const fetchEnabled = incidentAlerts || (browserAuthority && avoidIncidents);
  // Transit and post-arrival sessions keep `route` populated for other UI, but
  // road conditions are a driving/cycling/walking concern — never fetch for them.
  const active = kind === "ground" && isLiveNavigationStatus(navStatus);

  const bucket = progressBucket(along);

  const [heldState, setState] = useState<InternalState>(() => INACTIVE_STATE("disabled"));
  // Child effects run before the fetch effect clears the old route. Never
  // let its fresh revision arm the replacement route's closure baseline.
  const state =
    heldState.routeIdentity && heldState.routeIdentity !== route
      ? INACTIVE_STATE("loading")
      : heldState;

  // The route the LATEST effect run belongs to — updated synchronously, before
  // any fetch starts. A response whose owner no longer matches this ref came
  // from an effect run that a route change has since superseded, and must be
  // discarded even if it resolves after the newer run's own response (the
  // AbortController on the same request already covers the ordinary case; this
  // also covers a straggler that resolved just before its abort took effect).
  const ownerRouteRef = useRef<Route | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (connectivity === "offline") {
      abortRef.current?.abort();
      ownerRouteRef.current = null;
      setState(INACTIVE_STATE("offline"));
      setLiveDataUnavailable(true);
      return;
    }
    if (!active || !fetchEnabled || !route || route.geometry.length < 2) {
      abortRef.current?.abort();
      ownerRouteRef.current = route;
      setState(INACTIVE_STATE("disabled"));
      // A source that is not asked has not failed: an earlier failure must not
      // keep live data reading as unavailable for the rest of the trip.
      reportLiveDataSource("incidents", true);
      return;
    }

    const boxes = paddedRouteAheadBounds(
      route.geometry,
      progressBucketStartMeters(bucket),
      WINDOW_LOOKAHEAD_M,
    );
    if (!boxes) {
      ownerRouteRef.current = route;
      setState(INACTIVE_STATE("loading"));
      reportLiveDataSource("incidents", true);
      return;
    }

    // A route change clears any previous route's data immediately — before this
    // run's own fetch even starts — rather than leaving it on screen,
    // misprojected onto the new geometry, until the new route's first response
    // lands. A bucket-only change (same route) keeps showing held data while
    // the window refreshes underneath it, exactly like a periodic refresh.
    const isNewRoute = ownerRouteRef.current !== route;
    ownerRouteRef.current = route;
    if (isNewRoute) {
      setState(INACTIVE_STATE("loading"));
    }

    const load = () => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      void fetchWindow(boxes, controller.signal).then((result) => {
        if (controller.signal.aborted || ownerRouteRef.current !== route) return;
        // An instance without a source has none that failed.
        reportLiveDataSource("incidents", result.complete || result.noSource);
        setState((prev) => {
          if (!result.complete && result.events.length === 0) {
            return { ...prev, status: prev.routeIdentity === route ? "stale" : "loading" };
          }
          // An incomplete window can add or update a warning, but cannot
          // withdraw an omitted one or establish a rerouting baseline.
          const byId = new Map<string, RoadConditionEvent>();
          if (!result.complete && prev.routeIdentity === route) {
            for (const event of prev.events) byId.set(event.id, event);
          }
          for (const event of result.events) byId.set(event.id, event);
          return {
            routeIdentity: route,
            events: [...byId.values()],
            status: result.complete ? "fresh" : "stale",
            successfulRevision: prev.successfulRevision + (result.complete ? 1 : 0),
          };
        });
      });
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [
    route,
    bucket,
    fetchEnabled,
    connectivity,
    active,
    setLiveDataUnavailable,
    reportLiveDataSource,
  ]);

  // The active route's snap index, rebuilt only when the route identity
  // changes (mirrors `useNavigationEngine`'s `matcherRef`/`matcherFor`).
  const matcherRef = useRef<{ geometry: LngLat[]; matcher: PreparedRouteMatcher } | null>(null);

  // Route-matching (corridor/direction/road-name checks) is independent of the
  // live GPS position, so it runs only when the held events or the route
  // change — once per successful/settled revision — never per fix. Every
  // event on the route is projected here (no along-cutoff); the cheap
  // ahead-window filter below narrows that per fix.
  const projected = useMemo(() => {
    if (!state.routeIdentity) return [];
    const geometry = state.routeIdentity.geometry;
    const held = matcherRef.current;
    const matcher = held?.geometry === geometry ? held.matcher : prepareRouteMatcher(geometry);
    matcherRef.current = { geometry, matcher };
    return projectEventsToRoute(state.events, geometry, 0, {
      routeSteps: state.routeIdentity.steps,
      routeMatcher: matcher,
      lookaheadMeters: Number.POSITIVE_INFINITY,
    });
  }, [state.events, state.routeIdentity]);

  const incidents = useMemo(() => {
    if (state.status === "disabled" || state.status === "offline") return [];
    return projected.filter((incident) => {
      const ahead = incident.alongMeters - along;
      return ahead > 0 && ahead <= LOOKAHEAD_M;
    });
  }, [projected, along, state.status]);

  return useMemo(
    () => ({
      incidents,
      status: state.status,
      routeIdentity: state.routeIdentity,
      successfulRevision: state.successfulRevision,
    }),
    [incidents, state.status, state.routeIdentity, state.successfulRevision],
  );
}
