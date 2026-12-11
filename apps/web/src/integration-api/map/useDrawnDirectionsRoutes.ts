import {
  type EvChargeStop,
  type Route,
  selectedRouteIndex,
  type TravelMode,
  useDirectionsStore,
  useNavigationStore,
} from "@openmapx/core";
import { useGroundRouteQueries } from "@/components/panels/directions/useGroundRouteQueries";

// Stable fallbacks for the "nothing to draw yet" case. A fresh `[]` literal in
// the return statement would change identity every render, and RouteLayer's
// effects (map layer/source sync, EV pin sync) depend on `routes`/`evStops` —
// a new reference each render would re-run those effects (tearing down and
// re-adding map layers and event listeners) even when nothing changed.
const EMPTY_ROUTES: Route[] = [];
const EMPTY_EV_STOPS: EvChargeStop[] = [];

export interface DrawnDirectionsRoutes {
  routes: Route[];
  activeRouteIndex: number;
  provider?: string;
  mode: TravelMode;
  isEvMode: boolean;
  evStops: EvChargeStop[];
  /** True while turn-by-turn owns the on-map route; planning must not draw. */
  navigating: boolean;
}

/**
 * The geometry of whatever routes are currently drawn for the directions
 * planner: the plain-driving/cycling/walking route, or the EV plan (route +
 * inserted charge-stop legs) in EV mode. Shared by `RouteLayer` (the drawn
 * line + charge-stop pins) and any other consumer that needs the same
 * geometry — both hit the same TanStack query cache entry because the
 * request objects are built identically, so a second caller costs no extra
 * network request.
 *
 * `routes` is already emptied while `navigating` is true, since planning
 * must not draw once turn-by-turn owns the on-map route. A caller that needs
 * to distinguish "navigating" from "genuinely no route" should read
 * `navigating` directly rather than inferring it from an empty `routes`.
 */
export function useDrawnDirectionsRoutes(): DrawnDirectionsRoutes {
  const navigating = useNavigationStore((s) => s.status) !== "idle";
  const activeRouteIndex = useDirectionsStore((s) => s.activeRouteIndex);
  const {
    mode,
    isEvMode,
    scheduleRequest,
    directionsQuery: { data },
    scheduledQuery: { data: scheduledData },
    evQuery: { data: evData },
  } = useGroundRouteQueries(!navigating);

  // The result actually drawn on the map: the EV plan (route + inserted
  // charge-stop legs) in EV mode, the scheduled chain when any stop carries a
  // time constraint, the plain route otherwise.
  const activeResult = isEvMode ? evData : scheduleRequest ? scheduledData : data;

  const routes = navigating ? EMPTY_ROUTES : (activeResult?.routes ?? EMPTY_ROUTES);
  return {
    routes,
    // A scheduled trip is a single chained route, and a refreshed answer can
    // hold fewer alternatives, so the stored index may point past the end.
    activeRouteIndex:
      scheduleRequest && !isEvMode ? 0 : selectedRouteIndex(activeRouteIndex, routes.length),
    provider: activeResult?.provider,
    mode,
    isEvMode,
    evStops: isEvMode && evData ? evData.stops : EMPTY_EV_STOPS,
    navigating,
  };
}
