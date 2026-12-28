"use client";

import {
  type AlongRoutePoi,
  type BoundingBox,
  type BrandSummary,
  brandToFilter,
  type CategoryId,
  type CategoryPlace,
  categoryPlaceToPlace,
  cumulativeDistances,
  evaluateRouteStopDetours,
  fetchDirections,
  filterRoutePois,
  journeyWithStop,
  type LngLat,
  MAX_DIRECTIONS_WAYPOINTS,
  type NavProgress,
  type OverpassFilter,
  paddedRouteAheadBounds,
  positionAt,
  prepareRouteMatcher,
  projectRoutePois,
  ROUTE_STOP_CACHE_MS,
  ROUTE_STOP_LIMIT,
  ROUTE_STOP_PROGRESS_METERS,
  type RouteStopCandidate,
  type RouteStopDetour,
  remainingRouteStopWaypoints,
  routeSearchReach,
  routeStopInsertIndex,
  routeStopWaypointPositions,
  travellerPosition,
  useCategorySearch,
  useFilterSearch,
  useNavigationStore,
  useSettingsStore,
  visitedRouteMeters,
  waypointPlace,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { ROUTE_FUEL_CATEGORY } from "@/lib/fuel/fuelGrades";
import { groundTripPlan } from "./trip/groundTripPlan";
import { useTripStopsChange } from "./trip/useTripStopsChange";
import { type RouteFuelPrices, useRouteFuelPrices } from "./useRouteFuelPrices";

/** How far ahead along the route to search for POIs. */
const LOOKAHEAD_M = 25_000;
/**
 * Quantize the along-distance that drives the query bounding box. The box only
 * needs to move every few km, so snapping to this step keeps the corridor query
 * cache key stable across the ~1 Hz position fixes — otherwise every fix would
 * issue a fresh Overpass request and hit rate limits.
 */
const BBOX_STEP_M = 5_000;
const NO_WAYPOINTS: LngLat[] = [];

/**
 * What the "search along route" control lets the user pick: a category (or
 * `preset:<id>` string) or a specific chain.
 */
export type RouteSearchInput = { category: string } | { brand: BrandSummary };

/**
 * What {@link useRouteSearch} actually queries with. Exactly one of the two is
 * ever set — a category is forwarded as-is (resolved server-side); a brand has
 * already been compiled to the `OverpassFilter` that identifies it. Both
 * optional (rather than a discriminated union) so a caller can read
 * `query.filter` straight off the result without narrowing first.
 */
export type RouteSearchQuery = { category?: string; filter?: OverpassFilter };

/**
 * Turns a route-search selection into the query {@link useRouteSearch} consumes.
 * Pure, so this is testable without rendering the map. A brand compiles to the
 * same {@link OverpassFilter} `brandToFilter` produces for the search bar, so a
 * route search and an Explore search for the same chain never disagree; a
 * category passes through unchanged.
 */
export function routeSearchQueryFor(input: RouteSearchInput): RouteSearchQuery {
  if ("brand" in input) return { filter: brandToFilter(input.brand) };
  return { category: input.category };
}

export interface UseRouteSearch {
  results: AlongRoutePoi<CategoryPlace>[];
  isLoading: boolean;
  isError: boolean;
  /** Fuel prices by result id while fuel is searched and a fuel source is offered, else null. */
  fuelPrices: RouteFuelPrices | null;
  /** Re-plan the active route through the selected candidate as a new stop. Resolves to success. */
  addStop: (candidate: RouteStopCandidate) => Promise<boolean>;
  cancelAddStop: () => void;
}

function useSearchBox(
  query: RouteSearchQuery | null,
  box: BoundingBox | undefined,
  locale: string,
) {
  // Keep the hooks stable and disable each unused search with a null box.
  // The endpoint also accepts preset:* keys in place of a category ID.
  const category = useCategorySearch(
    (query?.category as CategoryId | undefined) ?? null,
    query?.category ? (box ?? null) : null,
    locale,
  );
  const filter = useFilterSearch(
    query?.filter ?? null,
    query?.filter ? (box ?? null) : null,
    locale,
  );
  if (!box || !query) return null;
  return query.filter ? filter : category;
}

/**
 * POIs matching a chosen category or brand along the route ahead, plus an
 * `addStop` that re-plans the trip through a selected POI. A category (or
 * `preset:<id>` string, e.g. `preset:amenity/fuel`) is resolved server-side via
 * the Explore category search (`useCategorySearch`); a brand is resolved via
 * the filter search (`useFilterSearch`) the Explore panel already uses for
 * brand results. Both run over the same look-ahead corridor bounding box and
 * share the reroute primitives below.
 */
export function useRouteSearch(query: RouteSearchQuery | null): UseRouteSearch {
  const locale = useLocale();
  const route = useNavigationStore((s) => s.route);
  // Nothing depends on the position before something is searched.
  const progressOf = (s: { progress: NavProgress | null }) => (query ? s.progress : null);
  const alongMeters = useNavigationStore((s) => progressOf(s)?.alongMeters ?? 0);
  const visitedMeters = useNavigationStore((s) => visitedRouteMeters(progressOf(s)));
  const speedMps = useNavigationStore((s) => progressOf(s)?.speedMps ?? 0);
  const mode = useNavigationStore((s) => s.mode);
  const reach = routeSearchReach(mode);
  const { corridorMeters } = reach;
  const provider = useNavigationStore((s) => s.routeProvider);
  const journey = useNavigationStore((s) => s.journey);
  const parkingLeg = useNavigationStore((s) => s.parkingLeg);
  const stopCount = useNavigationStore((s) => s.stopCount);
  const tripSessionId = useNavigationStore((s) => s.tripSessionId);
  const avoidClosures = useSettingsStore((s) => s.avoidIncidents);
  const units = useSettingsStore((s) => s.units);
  const status = useNavigationStore((s) => s.status);
  const live = status === "navigating";
  const plan = useMemo(
    () => groundTripPlan({ journey, parkingLeg, route, mode, stopCount }, avoidClosures),
    [journey, parkingLeg, route, mode, stopCount, avoidClosures],
  );
  const waypoints = plan?.waypoints ?? NO_WAYPOINTS;
  const options = plan?.options;

  // One snap index for the active route, so a results refresh projects the whole
  // POI set — and prunes the waypoints for an added stop — against the same
  // index. A position fix alone never rebuilds it, and without a search there is none.
  const geometry = query ? route?.geometry : undefined;
  const matcher = useMemo(() => (geometry ? prepareRouteMatcher(geometry) : null), [geometry]);
  const cumulative = useMemo(() => (geometry ? cumulativeDistances(geometry) : []), [geometry]);
  const intermediate = useMemo(
    () => (matcher ? routeStopWaypointPositions(matcher, waypoints) : []),
    [matcher, waypoints],
  );
  // Crossing a user stop changes the remaining itinerary even within a bucket.
  const remainingKey = intermediate
    .map((wp) => (wp.final || wp.alongMeters > visitedMeters ? "1" : "0"))
    .join("");

  // Quantize so the query box (and its cache key) only changes every few km,
  // not on every position fix. Results are still filtered against the live
  // position below, so they stay accurate between box refreshes. Shared by
  // both search paths below, so a brand search issues corridor requests at the
  // same cadence a category search does.
  const bboxAlong = Math.floor(alongMeters / BBOX_STEP_M) * BBOX_STEP_M;
  const [firstBox, secondBox] = useMemo(
    () =>
      (geometry &&
        paddedRouteAheadBounds(geometry, bboxAlong, LOOKAHEAD_M + BBOX_STEP_M, corridorMeters)) ??
      [],
    [geometry, bboxAlong, corridorMeters],
  );

  const categoryKey = query?.category ?? null;
  const filter = query?.filter ?? null;

  // A corridor crossing the date line has two boxes. Keep either answer
  // usable on its own and count places on their shared edge only once.
  const first = useSearchBox(query, firstBox, locale);
  const second = useSearchBox(query, secondBox, locale);
  // Wait once per search, even if a previous search cached an error.
  // An automatic retry must not discard verified stops from the other box.
  const isLoading = !!(
    (first?.isLoading && !first.isFetchedAfterMount) ||
    (second?.isLoading && !second.isFetchedAfterMount)
  );
  const firstPlaces = first?.data?.results;
  const secondPlaces = second?.data?.results;
  const places = useMemo(() => {
    if (!firstPlaces || !secondPlaces) return firstPlaces ?? secondPlaces;
    const seen = new Set(firstPlaces.map((place) => place.id));
    return [...firstPlaces, ...secondPlaces.filter((place) => !seen.has(place.id))];
  }, [firstPlaces, secondPlaces]);
  const projections = useMemo(
    () => (matcher && places ? projectRoutePois(places, matcher) : []),
    [matcher, places],
  );
  const geometric = useMemo(
    () =>
      filterRoutePois(projections, alongMeters, {
        lookaheadMeters: LOOKAHEAD_M,
        corridorMeters,
        speedMps: speedMps > 0 ? speedMps : reach.speedMps,
      }),
    [projections, alongMeters, speedMps, corridorMeters, reach.speedMps],
  );
  const aheadPlaces = useMemo(() => geometric.map((poi) => poi.place), [geometric]);
  const fuelPrices = useRouteFuelPrices(
    aheadPlaces,
    filter === null && categoryKey === ROUTE_FUEL_CATEGORY,
  );

  const serial = useRef(0);
  const owner = useMemo(
    () => ({
      id: ++serial.current,
      route,
      options,
      provider,
      waypoints,
      tripSessionId,
      mode,
    }),
    [route, options, provider, waypoints, tripSessionId, mode],
  );
  const bucket = Math.floor(alongMeters / ROUTE_STOP_PROGRESS_METERS);
  const scope = categoryKey ?? JSON.stringify(filter);
  const enabled = query !== null;
  const evaluation = useMemo(() => {
    // Rank the candidates from both boxes before spending the detour request budget.
    if (!matcher || !route || !enabled || !options || !live || isLoading) return null;
    const reference = bucket * ROUTE_STOP_PROGRESS_METERS;
    const from = positionAt(route.geometry, cumulative, reference);
    const tail = [
      from.point,
      ...intermediate.filter((_, i) => remainingKey[i] === "1").map((wp) => wp.coordinates),
    ];
    const candidates = filterRoutePois(projections, reference, {
      lookaheadMeters: LOOKAHEAD_M,
      corridorMeters,
    })
      .slice(0, ROUTE_STOP_LIMIT)
      .map((poi) => poi.place);
    const context = JSON.stringify([owner.id, scope, locale, bucket, tail]);
    const key = JSON.stringify([
      context,
      candidates.map((p) => [p.id, p.coordinates, p.routingEntrance]),
    ]);
    return { key, context, candidates, tail, heading: from.bearing, owner };
  }, [
    matcher,
    route,
    options,
    live,
    isLoading,
    bucket,
    projections,
    owner,
    scope,
    locale,
    enabled,
    cumulative,
    intermediate,
    remainingKey,
    corridorMeters,
  ]);
  const cache = useRef(new Map<string, { results: RouteStopDetour[]; expiresAt: number }>());
  const targets = useMemo(
    () =>
      new Map(
        (places ?? []).map((p) => [p.id, JSON.stringify([p.coordinates, p.routingEntrance])]),
      ),
    [places],
  );
  const selectionScope = useRef({ scope, enabled, locale, targets });
  selectionScope.current = { scope, enabled, locale, targets };
  const [verified, setVerified] = useState<{
    context: string;
    targets: typeof targets;
    results: RouteStopDetour[];
    expiresAt: number;
  } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  useEffect(() => {
    if (!evaluation || !matcher || evaluation.candidates.length === 0) {
      cache.current.clear();
      setVerified(null);
      setChecking(null);
      return;
    }
    const controller = new AbortController();
    const publish = (entry: { results: RouteStopDetour[]; expiresAt: number }) => {
      if (controller.signal.aborted) return;
      setVerified({ context: evaluation.context, targets, ...entry });
      setChecking(null);
    };
    const cached = cache.current.get(evaluation.key);
    if (cached && cached.expiresAt > Date.now()) publish(cached);
    else {
      setChecking(evaluation.key);
      void evaluateRouteStopDetours({
        route: matcher,
        alongMeters: bucket * ROUTE_STOP_PROGRESS_METERS,
        waypoints: evaluation.tail,
        candidates: evaluation.candidates,
        provider: provider ?? undefined,
        signal: controller.signal,
        requestRoute: ({ waypoints, provider, signal }) =>
          fetchDirections(
            {
              waypoints,
              provider,
              mode,
              heading: evaluation.heading,
              ...options,
              units,
              lang: locale,
            },
            undefined,
            { signal, timeoutMs: 15_000 },
          ),
      })
        .then((results) => {
          if (controller.signal.aborted) return;
          const entry = { results, expiresAt: Date.now() + ROUTE_STOP_CACHE_MS };
          cache.current.delete(evaluation.key);
          cache.current.set(evaluation.key, entry);
          while (cache.current.size > 64) {
            const oldest = cache.current.keys().next().value;
            if (oldest === undefined) break;
            cache.current.delete(oldest);
          }
          publish(entry);
        })
        .catch(() => {
          if (!controller.signal.aborted) setChecking(null);
        });
    }
    return () => controller.abort();
  }, [evaluation, matcher, provider, mode, options, units, locale, bucket, targets]);
  useEffect(() => {
    if (!verified) return;
    const expiry = setTimeout(
      () => setVerified((current) => (current === verified ? null : current)),
      Math.max(0, verified.expiresAt - Date.now()),
    );
    return () => clearTimeout(expiry);
  }, [verified]);
  const results = useMemo(() => {
    // A late area can change the shortlist. Keep unexpired detours only for
    // the same trip segment and unchanged routing targets during the recheck.
    const current =
      verified && verified.context === evaluation?.context && verified.expiresAt > Date.now()
        ? verified.results.filter((r) => verified.targets.get(r.id) === targets.get(r.id))
        : [];
    const estimates = new Map(current.map((detour) => [detour.id, detour]));
    return geometric.map((poi) => {
      const detour = estimates.get(poi.place.id);
      return {
        ...poi,
        ...(detour ? { detour } : {}),
        ...(!detour &&
        checking === evaluation?.key &&
        evaluation?.candidates.some((p) => p.id === poi.place.id)
          ? { detourPending: true }
          : {}),
        ...(detour?.kind === "network"
          ? { detourSeconds: detour.seconds, detourMeters: detour.meters }
          : {}),
      };
    });
  }, [geometric, verified, evaluation, checking, targets]);
  const { changeStops, cancel: cancelAddStop, cancelUnwanted } = useTripStopsChange();
  useEffect(() => {
    void scope;
    void enabled;
    void locale;
    void targets;
    cancelUnwanted();
  }, [scope, enabled, locale, targets, cancelUnwanted]);
  useEffect(() => () => cache.current.clear(), []);

  const addStop = async (selection: RouteStopCandidate): Promise<boolean> => {
    cancelAddStop();
    const store = useNavigationStore.getState();
    const { route: r, progress } = store;
    const trip = groundTripPlan(store, avoidClosures);
    if (!r || !trip || !store.journey) return false;
    const matches = results.filter((poi) => poi.place.id === selection.id);
    const candidate = matches[0];
    if (!candidate || matches.length !== 1) return false;
    if (candidate.detour?.kind === "unreachable") return false;
    const captured = selectionScope.current;
    const selectedTarget = JSON.stringify([
      candidate.place.coordinates,
      candidate.place.routingEntrance,
    ]);
    const selectionCurrent = () => {
      const current = selectionScope.current;
      return (
        current.scope === captured.scope &&
        current.enabled === captured.enabled &&
        current.locale === captured.locale &&
        current.targets.get(candidate.place.id) === selectedTarget
      );
    };
    if (!selectionCurrent()) return false;
    const target = candidate.place.routingEntrance ?? candidate.place.coordinates;
    const from = progress
      ? travellerPosition(progress)
      : (trip.waypoints[0] ?? selection.coordinates);
    // The store's route wins if a reroute landed since the last render, in which
    // case the memoized index no longer describes it and the geometry is used.
    const positions =
      r === route && store.journey === journey
        ? intermediate
        : routeStopWaypointPositions(r.geometry, trip.waypoints);
    const tail = remainingRouteStopWaypoints(positions, from, visitedRouteMeters(progress));
    if (store.journey.waypoints.length >= MAX_DIRECTIONS_WAYPOINTS) return false;
    const index = routeStopInsertIndex(
      matcher?.geometry === r.geometry ? matcher : r.geometry,
      tail,
      target,
      progress?.alongMeters ?? 0,
    );
    if (index < 1) return false;
    const nextWaypoints = [...tail.slice(0, index), target, ...tail.slice(index)];

    const insertion = {
      index,
      waypoint: {
        lng: candidate.place.coordinates[0],
        lat: candidate.place.coordinates[1],
        label: candidate.place.name.slice(0, 200),
        place: waypointPlace(categoryPlaceToPlace(candidate.place)),
      },
    };
    return changeStops({
      waypoints: nextWaypoints,
      journey: journeyWithStop(store.journey, nextWaypoints, insertion),
      provider: candidate.detour?.kind === "network" ? candidate.detour.provider : undefined,
      wanted: selectionCurrent,
    });
  };

  return {
    results,
    isLoading: isLoading || (!results.length && !!(first?.isLoading || second?.isLoading)),
    isError: !!(first?.isError || second?.isError),
    fuelPrices,
    addStop,
    cancelAddStop,
  };
}
