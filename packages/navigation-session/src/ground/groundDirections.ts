import {
  buildGroundNavigationPackage,
  fittingAlternatives,
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  type LngLat,
  type Route,
} from "@openmapx/core/navigation";
import {
  type BikeRoutingOptions,
  bicycleOptions,
  type FetchDirectionsParams,
  type fetchDirections,
  validBikeRoutingOptions,
} from "@openmapx/core/navigation/api";

/** Planning a new route for the trip under way, and turning the answer into what the trip follows. */

/**
 * The request that keeps everything the traveller chose for the trip. `heading`
 * is the direction it sets off in; below zero, or absent, there is none to keep.
 */
export function tripDirections(
  { locale, units, payload }: GroundMobileSession,
  waypoints: LngLat[],
  heading?: number | null,
): FetchDirectionsParams {
  const { mode, routeOptions, settings } = payload.startPackage;
  if (!validBikeRoutingOptions(routeOptions)) throw new Error("Invalid bicycle preferences");
  return {
    waypoints,
    mode,
    ...(typeof heading === "number" && heading >= 0 && { heading }),
    ...bicycleOptions(mode, routeOptions as BikeRoutingOptions),
    units,
    lang: locale,
    // Every avoid flag the user captured is carried forward; dropping one
    // would silently route them onto a toll road they excluded.
    avoidHighways: routeOptions.avoidHighways === true,
    avoidTolls: routeOptions.avoidTolls === true,
    avoidFerries: routeOptions.avoidFerries === true,
    avoidClosures: settings.avoidIncidents,
  };
}

/**
 * The trip on another route of an answer, or null when the answer is unusable.
 * What was learned about the old route is left behind: signals, limits and
 * hazards are positions on it. Unless the trip runs `inPage`, one message has
 * to carry the route to the page that shows it.
 */
export function tripOnRoute(
  { locale, units, payload }: GroundMobileSession,
  answer: Awaited<ReturnType<typeof fetchDirections>>,
  route: Route,
  waypoints: LngLat[],
  inPage: boolean,
): GroundNavigationStartPackage | null {
  const { startPackage } = payload;
  if (answer.routes.some(({ mode }) => mode !== startPackage.mode)) return null;
  const routeProvider = answer.provider ?? startPackage.routeProvider;
  const built = buildGroundNavigationPackage({
    ...(startPackage.journey && { journey: startPackage.journey }),
    ...(startPackage.parkingLeg && { parkingLeg: true }),
    route,
    alternatives: fittingAlternatives(
      route,
      answer.routes.filter((other) => other !== route),
    ),
    mode: startPackage.mode,
    destinationWaypoints: waypoints,
    ...(routeProvider && { routeProvider }),
    routeSelectionIntent: "automatic",
    routeOptions: startPackage.routeOptions,
    ...(answer.roadConditionImpact && { roadConditionImpact: answer.roadConditionImpact }),
    locale,
    units,
    settings: startPackage.settings,
    inPage,
  });
  return built.ok ? built.startPackage : null;
}
