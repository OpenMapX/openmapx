import {
  type GroundMobileSession,
  type GuidedRoute,
  type NavProgress,
  planTripStops,
  type Route,
  tripStopsAhead,
} from "@openmapx/core/navigation";

// Each location update reuses the start package. A new route or timing gets a new one.
const plans = new WeakMap<GuidedRoute, ReturnType<typeof planTripStops>>();

/** Arrival including stays still ahead, when the trip has a schedule. */
export function scheduledArrivalMs({ startPackage, progress }: GroundMobileSession["payload"]) {
  const { journey, destinationWaypoints, timing } = startPackage;
  if (!journey?.schedules) return undefined;
  let plan = plans.get(startPackage);
  if (!plan) {
    const route = startPackage.route as unknown as Route;
    plan = planTripStops(route, destinationWaypoints, journey, timing);
    plans.set(startPackage, plan);
  }
  return tripStopsAhead(plan, progress as unknown as NavProgress | null).at(-1)?.arrivalMs;
}
