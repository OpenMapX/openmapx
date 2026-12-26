import { type LngLat, timeZoneAt, viewerTimeZone, zonedWallClockToInstant } from "@openmapx/core";

export type RouteArrivalContext =
  | { kind: "now"; destinationTimeZone?: string | null }
  | {
      kind: "departAt";
      wallClock: string;
      originTimeZone?: string | null;
      destinationTimeZone?: string | null;
    }
  | {
      kind: "arriveBy";
      wallClock: string;
      originTimeZone?: string | null;
      destinationTimeZone?: string | null;
    }
  | { kind: "scheduled"; arrival: string; destinationTimeZone?: string | null };

/**
 * How a route card states its arrival: from now, from a departure or as a
 * deadline, each in the zones of the trip's ends.
 */
export function buildArrivalContext(input: {
  timeMode: "now" | "depart" | "arrive";
  departAt?: string;
  arriveBy?: string;
  origin: LngLat | null;
  destination: LngLat | null;
}): RouteArrivalContext | undefined {
  const destinationTimeZone = input.destination
    ? timeZoneAt(input.destination[1], input.destination[0])
    : null;
  if (input.timeMode === "now") return { kind: "now", destinationTimeZone };
  const zones = {
    originTimeZone: input.origin ? timeZoneAt(input.origin[1], input.origin[0]) : null,
    destinationTimeZone,
  };
  if (input.departAt) return { kind: "departAt", wallClock: input.departAt, ...zones };
  if (input.arriveBy) return { kind: "arriveBy", wallClock: input.arriveBy, ...zones };
  return undefined;
}

/** When the trip arrives; for a deadline, the deadline itself. */
export function resolveRouteArrival(
  context: RouteArrivalContext,
  durationSeconds: number,
  nowMs: number,
): Date | null {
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

  return at && Number.isFinite(at.getTime()) ? at : null;
}
