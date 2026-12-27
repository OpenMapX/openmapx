import { useQuery } from "@tanstack/react-query";
import { isApiClientError } from "../api/client";
import { type FetchDirectionsParams, fetchDirections } from "../api/directions";
import { type BikeRoutingOptions, bicycleOptions } from "../routing/bicycleOptions";
import type { LngLat } from "../types/geometry";
import type { TravelMode } from "../types/routing";
import { honoursRoadAvoidance } from "../utils/roadAvoidance";
import { useRoadConditionLease } from "./useRoadConditionLease";

export interface DirectionsQueryParams extends BikeRoutingOptions {
  waypoints: LngLat[];
  mode?: TravelMode;
  avoidHighways?: boolean;
  avoidTolls?: boolean;
  avoidFerries?: boolean;
  /** When true, the server injects active road closures as Valhalla exclusions. */
  avoidClosures?: boolean;
  units?: "metric" | "imperial";
  /** Active UI locale, required so engine-authored maneuver text is localized. */
  lang: string;
  /** Wall-clock departure time `YYYY-MM-DDTHH:mm`. Mutually exclusive with `arriveBy`. */
  departAt?: string;
  /** Wall-clock arrival time `YYYY-MM-DDTHH:mm`. Mutually exclusive with `departAt`. */
  arriveBy?: string;
  /** Routing integration the request is pinned to, instead of the operator's order. */
  provider?: string;
}

// Highways and tolls only apply to motorised modes, so a stale flag must never
// reach a cycling or walking route.
function effectiveAvoid(mode: TravelMode, avoidHighways: boolean, avoidTolls: boolean) {
  const honoured = honoursRoadAvoidance(mode);
  return {
    avoidHighways: honoured && avoidHighways,
    avoidTolls: honoured && avoidTolls,
  };
}

/**
 * The single source of truth for the directions query key. Any component that
 * reads the directions cache (the panel's mode-chip time preview, the map
 * RouteLayer) MUST build its key with this so the keys can never drift apart —
 * a mismatch silently splits the cache and makes the map and panel disagree.
 */
export function directionsQueryKey({
  waypoints,
  mode = "driving",
  avoidHighways = false,
  avoidTolls = false,
  avoidFerries = false,
  avoidClosures = false,
  units = "metric",
  lang,
  departAt,
  arriveBy,
  bikeProfile,
  bikeHillPreference,
  bikePreferQuietRoads,
  bikePreferSmoothSurfaces,
  bikeSpeedKmh,
  provider,
}: DirectionsQueryParams): (string | number | boolean | undefined)[] {
  const waypointsStr = waypoints.map(([lng, lat]) => `${lng},${lat}`).join(";");
  const eff = effectiveAvoid(mode, avoidHighways, avoidTolls);
  return [
    "directions",
    waypointsStr,
    mode,
    eff.avoidHighways,
    eff.avoidTolls,
    avoidFerries,
    avoidClosures,
    units,
    lang,
    departAt,
    arriveBy,
    ...(mode === "cycling"
      ? Object.values(
          bicycleOptions(mode, {
            bikeProfile,
            bikeHillPreference,
            bikePreferQuietRoads,
            bikePreferSmoothSurfaces,
            bikeSpeedKmh,
          }),
        )
      : []),
    // Only a pinned request carries the integration, so unpinned keys stay as they were.
    ...(provider ? [`provider:${provider}`] : []),
  ];
}

/**
 * The exact request {@link useDirections} sends for these params. A caller
 * comparing other itineraries against a displayed route (a stop detour) uses
 * this, so both requests carry the same effective options.
 */
export function directionsRequestFor(params: DirectionsQueryParams): FetchDirectionsParams {
  const {
    waypoints,
    mode = "driving",
    avoidHighways = false,
    avoidTolls = false,
    avoidFerries = false,
    avoidClosures = false,
    units = "metric",
    lang,
    departAt,
    arriveBy,
  } = params;
  const eff = effectiveAvoid(mode, avoidHighways, avoidTolls);
  return {
    waypoints,
    mode,
    avoidHighways: eff.avoidHighways,
    avoidTolls: eff.avoidTolls,
    avoidFerries,
    avoidClosures,
    units,
    lang,
    departAt,
    arriveBy,
    ...bicycleOptions(mode, params),
    ...(params.provider && { provider: params.provider }),
  };
}

/** One more try for a request that failed, none for a trip the server refused. */
export function retryDirections(failures: number, error: unknown): boolean {
  return failures < 1 && !(isApiClientError(error) && error.status === 422);
}

export function useDirections(params: DirectionsQueryParams) {
  const { waypoints, mode = "driving", avoidClosures = false } = params;

  const query = useQuery({
    queryKey: directionsQueryKey(params),
    queryFn: ({ signal }) => fetchDirections(directionsRequestFor(params), undefined, { signal }),
    enabled: waypoints.length >= 2,
    retry: retryDirections,
    staleTime: mode === "driving" || mode === "motorcycle" || avoidClosures ? 0 : 120_000,
    gcTime: 600_000,
  });
  const data = useRoadConditionLease(query.data);
  return { ...query, data };
}
