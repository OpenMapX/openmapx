import {
  readCapturedContributors,
  readCapturedFieldContributors,
} from "@openmapx/mobility-core/contributors";
import { parseGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import type { JourneyIntent } from "../routing/journeyIntent";
import type { LngLat } from "../types/geometry";
import type { RoadConditionRouteImpact, Route, TravelMode } from "../types/routing";
import type { GroundNavigationSettings } from "./groundSettings";
import { type GroundNavigationStartPackage, groundStartPackageSchema } from "./mobileProtocol";

/**
 * Everything the shell needs to guide a ground trip, and nothing else.
 *
 * The package crosses a trust boundary, so it is built by projecting named
 * fields rather than by handing over whatever the page happened to be holding.
 * A route object in the browser has been through a router client, a store, and
 * several components; anything incidental still attached to it — a query-cache
 * handle, an auth header, an incident resource — would ride along into a durable
 * native record if this spread the object instead of naming its parts.
 *
 * Bounds are checked here rather than at the far end. A package that is too
 * large to send is a local fact the page can explain, whereas the same rejection
 * arriving from the shell is an error the driver sees after tapping Start.
 */

export type GroundPackageError =
  "invalid-package" | "no-destination" | "route-too-large" | "no-geometry";

export interface BuildGroundPackageInput {
  journey?: JourneyIntent;
  parkingLeg?: boolean;
  followsTrack?: boolean;
  route: Route;
  /** The other routes offered, so a mid-trip switch needs no network. */
  alternatives?: readonly Route[];
  mode: TravelMode;
  destinationWaypoints: readonly LngLat[];
  routeProvider?: string;
  routeSelectionIntent: "automatic" | "userSelected";
  routeOptions?: Record<string, unknown>;
  /** What the server said about road conditions on this route, if anything. */
  roadConditionImpact?: RoadConditionRouteImpact;
  locale: "en" | "de";
  units: "metric" | "imperial";
  settings: GroundNavigationSettings;
  /** The trip runs in this page, so no message has to carry the package. */
  inPage?: boolean;
}

export type BuildGroundPackageResult =
  | { ok: true; startPackage: GroundNavigationStartPackage }
  | { ok: false; code: GroundPackageError };

/** The schema caps alternatives at eight; more is a page bug, not a rejection. */
const MAX_ALTERNATIVES = 8;

/**
 * How much route one message may carry.
 *
 * Well under the protocol's 8 MB envelope cap, because the route is only part of
 * the package and the failure this prevents is a driver tapping Start and being
 * told, seconds later, that the trip they planned cannot be sent.
 */
const MAX_ROUTE_POINTS = 60_000;
const MAX_ROUTE_STEPS = 4_000;
const MAX_ROUTE_BYTES = 6 * 1024 * 1024;

interface RouteExtent {
  geometry: readonly unknown[];
  steps?: readonly unknown[];
}

const sizes = new WeakMap<RouteExtent, number>();

/** The size of a route in a message. It is asked for again with every snapshot. */
function bytesOf(route: RouteExtent): number {
  const known = sizes.get(route);
  if (known !== undefined) return known;
  const bytes = new TextEncoder().encode(JSON.stringify(route)).byteLength;
  sizes.set(route, bytes);
  return bytes;
}

function fitsMessage(routes: readonly RouteExtent[]): boolean {
  const total = (count: (route: RouteExtent) => number) =>
    routes.reduce((sum, r) => sum + count(r), 0);
  return (
    total(({ geometry }) => geometry.length) <= MAX_ROUTE_POINTS &&
    total(({ steps }) => steps?.length ?? 0) <= MAX_ROUTE_STEPS &&
    total(bytesOf) <= MAX_ROUTE_BYTES
  );
}

/**
 * The first alternatives that one message can carry beside the route. A trip
 * that runs `inPage` sends none, so there every one fits.
 */
export function fittingAlternatives<R extends RouteExtent>(
  route: R,
  alternatives: readonly R[],
  inPage = false,
): R[] {
  if (inPage) return [...alternatives];
  const fitting: R[] = [];
  for (const alternative of alternatives) {
    if (!fitsMessage([route, ...fitting, alternative])) break;
    fitting.push(alternative);
  }
  return fitting;
}

/** Every optional field of a route, so that a new one has to be placed here. */
const OPTIONAL_ROUTE_FIELDS = Object.keys({
  baselineDuration: true,
  trafficCoverage: true,
  trafficProof: true,
  usesLocalAccessRoad: true,
  segmentSpeedLimits: true,
  summary: true,
  sourceIds: true,
  hasTolls: true,
  elevation: true,
  elevationInterval: true,
  co2Grams: true,
} satisfies Record<Exclude<OptionalKey<Route>, ContributorKey>, true>) as (keyof Route)[];

type OptionalKey<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
type ContributorKey = "contributors" | "fieldContributors" | "geometryContributors";

/**
 * Copies only the fields a route has.
 *
 * `navigationRouteSchema` passes unknown keys through, which is right for forwards
 * compatibility with the router but wrong for a durable record: a route that
 * has been through a query client and several components may still be holding
 * references nobody meant to persist.
 */
function projectRoute(route: Route): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    distance: route.distance,
    duration: route.duration,
    geometry: route.geometry,
    steps: route.steps,
    legs: route.legs,
    mode: route.mode,
  };
  for (const key of OPTIONAL_ROUTE_FIELDS) {
    if (route[key] !== undefined) projected[key] = route[key];
  }
  if (route.contributors !== undefined)
    projected.contributors = readCapturedContributors(route.contributors) ?? [];
  if (route.fieldContributors !== undefined)
    projected.fieldContributors = readCapturedFieldContributors(route.fieldContributors) ?? {};
  if (route.geometryContributors !== undefined)
    projected.geometryContributors =
      parseGeometryContributors(route.geometryContributors, route.geometry.length) ?? [];
  return projected;
}

/**
 * Builds the package, or explains why it cannot.
 *
 * Every failure is a named code rather than a thrown error: the caller has to
 * decide what to show the user, and "the route is too big for the bridge" and
 * "there is no destination" call for different words.
 */
export function buildGroundNavigationPackage(
  input: BuildGroundPackageInput,
): BuildGroundPackageResult {
  const geometry = input.route?.geometry ?? [];
  if (geometry.length < 2) return { ok: false, code: "no-geometry" };
  if (input.destinationWaypoints.length < 1) return { ok: false, code: "no-destination" };

  const { route, inPage = false } = input;
  if (!inPage && !fitsMessage([route])) return { ok: false, code: "route-too-large" };
  // A trip can start without a way to switch to every alternative.
  const offered = input.alternatives ?? [];
  // The session refuses a route for another means of travel, so none gets that far.
  if ([route, ...offered].some(({ mode }) => mode !== input.mode))
    return { ok: false, code: "invalid-package" };
  const alternatives = fittingAlternatives(route, offered, inPage).slice(0, MAX_ALTERNATIVES);

  const candidate = {
    kind: "ground" as const,
    journey: input.journey,
    parkingLeg: input.parkingLeg,
    followsTrack: input.followsTrack,
    route: projectRoute(input.route),
    alternatives: alternatives.map(projectRoute) as unknown[],
    mode: input.mode,
    destinationWaypoints: input.destinationWaypoints as unknown[],
    ...(input.routeProvider ? { routeProvider: input.routeProvider } : {}),
    routeSelectionIntent: input.routeSelectionIntent,
    routeOptions: input.routeOptions ?? {},
    ...(input.roadConditionImpact ? { roadConditionImpact: input.roadConditionImpact } : {}),
    locale: input.locale,
    units: input.units,
    settings: input.settings,
  };

  // The shared boundary validates and copies receipt trees on steps, legs and
  // nested leg steps as well as route roots, for the primary and alternatives.
  // Keep engine extras intact; do not shallow-stamp child receipts before parsing.
  const parsed = groundStartPackageSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, code: "invalid-package" };
  return { ok: true, startPackage: parsed.data };
}
