import {
  type EvDirectionsResult,
  MAX_DIRECTIONS_WAYPOINTS,
  MAX_DWELL_SECONDS,
  type Route,
  type Waypoint,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";

export interface EvPlanTrip {
  route: Route;
  /** The start, each charging stop and the destination. */
  waypoints: readonly Waypoint[];
  /** The sources of the names of the charging stops. */
  stopAttributions: Attribution[];
}

/**
 * The trip an electric plan describes, for its details and for navigation.
 * Null when there is none to follow, because the plan ends before the
 * destination or has more stops than a trip can hold.
 */
export function evPlanTrip(
  plan: EvDirectionsResult,
  waypoints: readonly Waypoint[],
): EvPlanTrip | null {
  const route = plan.routes[0];
  const origin = waypoints[0];
  const destination = waypoints.at(-1);
  if (!route || !origin || !destination) return null;
  if (plan.stops.length + 2 > MAX_DIRECTIONS_WAYPOINTS) return null;
  if (plan.warnings.some((w) => w.kind === "unreachable" || w.kind === "no-allowed-network")) {
    return null;
  }
  return {
    route,
    waypoints: [
      origin,
      ...plan.stops.map(({ station, chargeSeconds }) => ({
        id: station.id,
        coords: station.coordinates,
        label: station.name,
        type: "waypoint" as const,
        // The journey can hold a stay of up to a day. Keep longer stops
        // navigable without recording a shorter charge than the plan calls for.
        ...(chargeSeconds > 0 &&
          chargeSeconds <= MAX_DWELL_SECONDS && {
            schedule: { dwellSeconds: chargeSeconds },
          }),
      })),
      destination,
    ],
    stopAttributions: snapshotContributors(
      ...plan.stops.map((stop) =>
        stop.fieldContributors === undefined
          ? (stop.contributors ?? stop.attributions)
          : contributorsForRecordFields(stop, ["station.name"]),
      ),
    ),
  };
}
