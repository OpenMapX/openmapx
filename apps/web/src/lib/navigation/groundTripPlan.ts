import {
  bicycleOptions,
  decodeJourneyIntent,
  honoursRoadAvoidance,
  type JourneyIntent,
  type LngLat,
  type NavigationRouteOptions,
  type TravelMode,
  type useNavigationStore,
} from "@openmapx/core";
import { routeTarget } from "@/lib/directions/routeTarget";

/** The options a ground trip is routed with. */
export function groundRouteOptions(
  mode: TravelMode,
  journey: JourneyIntent,
  avoidClosures: boolean,
): NavigationRouteOptions {
  const motorised = honoursRoadAvoidance(mode);
  return {
    avoidHighways: motorised && !!journey.avoidHighways,
    avoidTolls: motorised && !!journey.avoidTolls,
    avoidFerries: !!journey.avoidFerries,
    ...bicycleOptions(mode, journey),
    avoidClosures,
  };
}

export interface GroundTripPlan {
  /** Where the route starts, then the stops it visits. */
  waypoints: LngLat[];
  options: NavigationRouteOptions;
}

type Trip = Pick<
  ReturnType<typeof useNavigationStore.getState>,
  | "navigationAuthority"
  | "destinationWaypoints"
  | "routeOptions"
  | "journey"
  | "parkingLeg"
  | "route"
  | "mode"
>;

/**
 * What a new route for the trip under way has to keep. The installed app holds
 * the trip itself and returns only the journey to the page: the options are
 * read from it, and the stops still ahead are its last ones, one for each leg
 * of the route.
 */
export function groundTripPlan(trip: Trip, avoidClosures: boolean): GroundTripPlan | null {
  if (trip.navigationAuthority === "browser")
    return { waypoints: trip.destinationWaypoints, options: trip.routeOptions };
  const { journey, route, mode } = trip;
  const start = route?.geometry[0];
  const end = route?.geometry.at(-1);
  if (!journey || !start || !end) return null;
  const stops = decodeJourneyIntent(journey)
    .waypoints.slice(1)
    .map(routeTarget)
    .filter((stop) => stop !== null)
    .slice(-(route.legs?.length ?? 0));
  // A trip led to a car park ends there, not at the journey's destination.
  if (trip.parkingLeg) stops.splice(-1, 1, end);
  return {
    waypoints: [start, ...stops],
    options: groundRouteOptions(mode, journey, avoidClosures),
  };
}
