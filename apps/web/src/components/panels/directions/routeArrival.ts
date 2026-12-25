import {
  type LngLat,
  type TravelMode,
  timeZoneAt,
  viewerTimeZone,
  zonedWallClockToInstant,
} from "@openmapx/core";
import { isTimedGroundMode } from "./directionsRequests";

export type RouteArrivalContext =
  | { kind: "now"; destinationTimeZone?: string | null }
  | {
      kind: "departAt";
      wallClock: string;
      originTimeZone?: string | null;
      destinationTimeZone?: string | null;
    }
  | { kind: "arriveBy"; wallClock: string; destinationTimeZone?: string | null }
  | { kind: "scheduled"; arrival: string; destinationTimeZone?: string | null };

/**
 * How a route card states its arrival: from now, from a departure or as a
 * deadline, each in the zones of the trip's ends. Untimed modes state none.
 */
export function buildArrivalContext(input: {
  mode: TravelMode;
  timeMode: "now" | "depart" | "arrive";
  departAt?: string;
  arriveBy?: string;
  origin: LngLat | null;
  destination: LngLat | null;
}): RouteArrivalContext | undefined {
  if (!isTimedGroundMode(input.mode)) return undefined;
  const destinationTimeZone = input.destination
    ? timeZoneAt(input.destination[1], input.destination[0])
    : null;
  if (input.timeMode === "now") return { kind: "now", destinationTimeZone };
  if (input.departAt)
    return {
      kind: "departAt",
      wallClock: input.departAt,
      originTimeZone: input.origin ? timeZoneAt(input.origin[1], input.origin[0]) : null,
      destinationTimeZone,
    };
  if (input.arriveBy) return { kind: "arriveBy", wallClock: input.arriveBy, destinationTimeZone };
  return undefined;
}

/** A deadline is a constraint, not an engine-reported arrival instant. */
export function resolveRouteArrival(
  context: RouteArrivalContext,
  durationSeconds: number,
  nowMs: number,
): { at: Date; isDeadline: boolean } | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return null;

  let at: Date | null;
  switch (context.kind) {
    case "now":
      at = new Date(nowMs + durationSeconds * 1000);
      break;
    case "departAt": {
      const departure = zonedWallClockToInstant(
        context.originTimeZone ?? viewerTimeZone(),
        context.wallClock,
      );
      at = departure ? new Date(departure.getTime() + durationSeconds * 1000) : null;
      break;
    }
    case "arriveBy":
      // Valhalla's arrival-time request is local to the destination. It does
      // not report an exact arrival, only a deadline.
      at = zonedWallClockToInstant(
        context.destinationTimeZone ?? viewerTimeZone(),
        context.wallClock,
      );
      break;
    case "scheduled":
      at = new Date(context.arrival);
      break;
  }

  return at && Number.isFinite(at.getTime())
    ? { at, isDeadline: context.kind === "arriveBy" }
    : null;
}
