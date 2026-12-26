import { type BikeRoutingOptions, bicycleQueryParameters } from "../routing/bicycleOptions";
import type { LngLat } from "../types/geometry";
import type {
  DirectionsResult,
  EvDirectionsRequest,
  EvDirectionsResult,
  ScheduleDirectionsRequest,
  ScheduledDirectionsResult,
  TravelMode,
} from "../types/routing";
import { honoursRoadAvoidance } from "../utils/roadAvoidance";
import { type ApiClient, type ApiRequestOptions, apiClient } from "./client";
import { API_ENDPOINTS } from "./endpoints";

/**
 * Success ceiling for every reply that carries routes. The server reads at most
 * 64 MiB of route data for one plan: BRouter answers a primary and an
 * alternative read of 32 MiB each, and a Valhalla or OSRM reply is one read
 * under the host's 8 MiB JSON ceiling whose encoded shape decodes to a few
 * times its size. Multi-leg EV and scheduled trips split one trip into legs
 * without alternatives, so they stay within the same ceiling.
 */
export const MAX_ROUTE_REPLY_BYTES = 64 * 1024 * 1024;

export interface FetchDirectionsParams extends BikeRoutingOptions {
  waypoints: LngLat[];
  /** Pin an enabled routing integration; failure must not change graphs. */
  provider?: string;
  mode?: TravelMode;
  avoidHighways?: boolean;
  avoidTolls?: boolean;
  avoidFerries?: boolean;
  /** When true, the server will inject active road closures as Valhalla exclusions. */
  avoidClosures?: boolean;
  units?: "metric" | "imperial";
  lang?: string;
  /**
   * Direction of travel at the first waypoint, so the route goes on that way
   * instead of asking for a U-turn. Left out on foot and by bike, where people
   * can turn on the spot.
   */
  heading?: number;
  departAt?: string;
  arriveBy?: string;
}

/**
 * Plain (hook-free) directions fetch, shared by useDirections, the browser
 * reroute path and the mobile background reroute.
 *
 * The client is injectable so the native caller can pass one bound to the
 * compiled API origin with `credentials: "omit"`; existing callers keep the
 * browser singleton by default.
 */
export function fetchDirections(
  {
    waypoints,
    provider,
    mode = "driving",
    avoidHighways = false,
    avoidTolls = false,
    avoidFerries = false,
    avoidClosures = false,
    bikeProfile,
    bikeHillPreference,
    bikePreferQuietRoads,
    bikePreferSmoothSurfaces,
    bikeSpeedKmh,
    units = "metric",
    lang,
    heading,
    departAt,
    arriveBy,
  }: FetchDirectionsParams,
  client: ApiClient = apiClient,
  options: ApiRequestOptions = {},
): Promise<DirectionsResult> {
  const waypointsStr = waypoints.map(([lng, lat]) => `${lng},${lat}`).join(";");
  return client.get<DirectionsResult>(
    API_ENDPOINTS.directions,
    {
      waypoints: waypointsStr,
      ...(provider && { provider }),
      mode,
      ...bicycleQueryParameters(mode, {
        bikeProfile,
        bikeHillPreference,
        bikePreferQuietRoads,
        bikePreferSmoothSurfaces,
        bikeSpeedKmh,
      }),
      avoidHighways: String(avoidHighways),
      avoidTolls: String(avoidTolls),
      avoidFerries: String(avoidFerries),
      ...(avoidClosures && { avoidClosures: "1" }),
      units,
      ...(lang && { lang }),
      ...(heading !== undefined &&
        honoursRoadAvoidance(mode) && { heading: String(Math.round(heading) % 360) }),
      ...(departAt && { departAt }),
      ...(arriveBy && { arriveBy }),
    },
    { maxBytes: MAX_ROUTE_REPLY_BYTES, ...options },
  );
}

/** Plan an EV route with charge stops inserted, via `POST /directions/ev`. */
export function postEvDirections(
  req: EvDirectionsRequest,
  client: ApiClient = apiClient,
  options: ApiRequestOptions = {},
): Promise<EvDirectionsResult> {
  return client.post<EvDirectionsResult>(API_ENDPOINTS.directionsEv, req, {
    maxBytes: MAX_ROUTE_REPLY_BYTES,
    ...options,
  });
}

/** Plan a trip with per-waypoint time constraints, via `POST /directions/schedule`. */
export function postScheduledDirections(
  req: ScheduleDirectionsRequest,
  client: ApiClient = apiClient,
  options: ApiRequestOptions = {},
): Promise<ScheduledDirectionsResult> {
  return client.post<ScheduledDirectionsResult>(API_ENDPOINTS.directionsSchedule, req, {
    maxBytes: MAX_ROUTE_REPLY_BYTES,
    ...options,
  });
}
