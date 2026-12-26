import {
  buildGroundNavigationPackage,
  fittingAlternatives,
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  type LngLat,
  type NavProgress,
  navOptionsForMode,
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

/** The request that keeps everything the traveller chose for the trip. */
export function tripDirections(
  { locale, units, lastAcceptedFix, payload }: GroundMobileSession,
  waypoints: LngLat[],
): FetchDirectionsParams {
  const { mode, routeOptions, settings } = payload.startPackage;
  if (!validBikeRoutingOptions(routeOptions)) throw new Error("Invalid bicycle preferences");
  const heading = payload.offRoute
    ? // Someone standing still can set off in either direction.
      (lastAcceptedFix?.speed ?? 0) > navOptionsForMode(mode).minMovingSpeedMps
      ? (lastAcceptedFix?.heading ?? -1)
      : -1
    : ((payload.progress as unknown as NavProgress | null)?.bearing ?? -1);
  return {
    waypoints,
    mode,
    ...(heading >= 0 && { heading }),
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
 * hazards are positions on it.
 */
export function tripOnRoute(
  { locale, units, payload }: GroundMobileSession,
  answer: Awaited<ReturnType<typeof fetchDirections>>,
  route: Route,
  waypoints: LngLat[],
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
    // A route the trip needs is never too large to follow.
    inPage: true,
  });
  return built.ok ? built.startPackage : null;
}
