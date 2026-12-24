import {
  type BikeRoutingOptions,
  type DirectionsQueryParams,
  honoursRoadAvoidance,
  type LngLat,
  type TravelMode,
  toDateTimeLocalString,
  type Waypoint,
} from "@openmapx/core";
import { routeTarget } from "@/lib/directions/routeTarget";

/** The ground route request without its waypoints. */
export type GroundRouteRequest = Omit<DirectionsQueryParams, "waypoints">;

/** The coordinates of every placed stop, in order. */
export function placedCoordinates(waypoints: readonly Waypoint[]): LngLat[] {
  return waypoints.map(routeTarget).filter((coords) => coords !== null);
}

/** Whether every stop of a trip of at least two is placed. */
export function tripComplete(waypoints: readonly Waypoint[]): boolean {
  return waypoints.length >= 2 && waypoints.every((wp) => wp.coords !== null);
}

/** Driving and motorcycle honour a departure or arrival time; other ground modes do not. */
export function isTimedGroundMode(mode: TravelMode): boolean {
  return mode === "driving" || mode === "motorcycle";
}

/**
 * The wall-clock departure or arrival a timed ground mode asks for: the trip
 * time as `YYYY-MM-DDTHH:mm`, under the chosen time mode.
 */
export function drivingWallClocks(
  mode: TravelMode,
  timeMode: "now" | "depart" | "arrive",
  tripTime: Date | null,
): { departAt?: string; arriveBy?: string } {
  if (!isTimedGroundMode(mode) || !(tripTime instanceof Date)) return {};
  if (timeMode === "depart") return { departAt: toDateTimeLocalString(tripTime) };
  if (timeMode === "arrive") return { arriveBy: toDateTimeLocalString(tripTime) };
  return {};
}

export interface GroundRequestInput extends BikeRoutingOptions {
  mode: TravelMode;
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  avoidClosures: boolean;
  units: "metric" | "imperial";
  lang: string;
  departAt?: string;
  arriveBy?: string;
  provider?: string;
}

/** The displayed route's request without its waypoints; a stop detour compares with exactly this. */
export function buildGroundRequest(input: GroundRequestInput): GroundRouteRequest {
  return {
    mode: input.mode,
    // As `useDirections` sends it, so a detour compares with the shown route.
    avoidHighways: honoursRoadAvoidance(input.mode) && input.avoidHighways,
    avoidTolls: honoursRoadAvoidance(input.mode) && input.avoidTolls,
    avoidFerries: input.avoidFerries,
    bikeProfile: input.bikeProfile,
    bikeHillPreference: input.bikeHillPreference,
    bikePreferQuietRoads: input.bikePreferQuietRoads,
    bikePreferSmoothSurfaces: input.bikePreferSmoothSurfaces,
    bikeSpeedKmh: input.bikeSpeedKmh,
    avoidClosures: input.avoidClosures,
    units: input.units,
    lang: input.lang,
    departAt: input.departAt,
    arriveBy: input.arriveBy,
    ...(input.provider && { provider: input.provider }),
  };
}
