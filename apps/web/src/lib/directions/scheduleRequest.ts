"use client";

import {
  type BikeRoutingOptions,
  bicycleOptions,
  honoursRoadAvoidance,
  type ScheduleDirectionsRequest,
  type TravelMode,
  type Waypoint,
} from "@openmapx/core";
import { toDateTimeLocalString } from "@/components/panels/directions/TimeModePicker";

export interface ScheduleRequestInput extends BikeRoutingOptions {
  waypoints: Waypoint[];
  mode: TravelMode;
  timeMode: "now" | "depart" | "arrive";
  tripTime: Date | null;
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  avoidClosures: boolean;
  units: "metric" | "imperial";
  lang: string;
}

/**
 * The one place a scheduled request is assembled. Returns `null` when the trip
 * is incomplete or carries no constraints at all, in which case the caller keeps
 * using the plain `/directions` query and nothing about an ordinary trip changes.
 */
export function buildScheduleRequest(
  input: ScheduleRequestInput,
): ScheduleDirectionsRequest | null {
  const coords = input.waypoints.map((wp) => wp.coords);
  if (coords.length < 2 || coords.some((entry) => entry === null)) return null;
  if (input.waypoints.every((wp) => wp.schedule === undefined)) return null;

  const motorised = honoursRoadAvoidance(input.mode);
  const wallClock =
    input.timeMode !== "now" && input.tripTime ? toDateTimeLocalString(input.tripTime) : undefined;

  return {
    waypoints: coords as [number, number][],
    schedules: input.waypoints.map((wp) => wp.schedule ?? null),
    mode: input.mode,
    ...bicycleOptions(input.mode, input),
    ...(wallClock && input.timeMode === "depart" ? { departAt: wallClock } : {}),
    ...(wallClock && input.timeMode === "arrive" ? { arriveBy: wallClock } : {}),
    // Highways and tolls only apply to motorised modes, as in `useDirections`.
    avoidHighways: motorised && input.avoidHighways,
    avoidTolls: motorised && input.avoidTolls,
    avoidFerries: input.avoidFerries,
    avoidClosures: input.avoidClosures,
    units: input.units,
    lang: input.lang,
  };
}
