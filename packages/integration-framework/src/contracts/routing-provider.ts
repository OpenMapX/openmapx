import type {
  DirectionsResult,
  IsochroneResult,
  IsochroneTravelMode,
  LngLat,
  MatchOptions,
  MatchResult,
  MatchTracePoint,
  RoutingOptions,
  TemporalCapabilities,
  TravelMode,
} from "@openmapx/core";
import type { CoveragePolygon } from "@openmapx/core/coverage";
import type { ContributingRecord } from "@openmapx/mobility-core/contributors";
import { ProviderDeclinedError } from "../provider-execution";

export type {
  DirectionsResult,
  IsochroneContour,
  IsochroneGeometry,
  IsochroneMultiPolygon,
  IsochronePolygon,
  IsochroneResult,
  IsochroneTravelMode,
  ManeuverLane,
  ManeuverSign,
  MatchEdge,
  MatchOptions,
  MatchPoint,
  MatchResult,
  MatchShapeMatch,
  MatchTracePoint,
  Route,
  RouteLeg,
  RouteStep,
  RoutingOptions,
  ScheduleDirectionsRequest,
  ScheduledDirectionsResult,
  ScheduleFidelity,
  SchedulePlanWarning,
  ScheduleViolation,
  TemporalCapabilities,
  TemporalSupport,
  TravelMode,
  TripSchedule,
  Waypoint,
  WaypointSchedule,
} from "@openmapx/core";

export interface RoutingProvider {
  /** Live regional boundaries. Undefined when the engine's extent is unknown. */
  getCoverage?(): readonly CoveragePolygon[] | undefined;
  readonly id: string;
  readonly supportedModes: TravelMode[];
  /**
   * Orders this engine among those the operator's `providerOrder` does not
   * list, which follow the listed ones; lower values come first.
   */
  readonly priority?: number;
  /**
   * Whether `getRoute` and `optimizeRoute` honour `RoutingOptions.departAt` /
   * `arriveBy`. Providers that ignore time inputs leave this `false`/unset; the
   * orchestrator filters them out when the caller pins a wall-clock so we
   * don't silently return an untimed route to a timed request.
   */
  readonly supportsTimeAware?: boolean;
  /**
   * Whether route and optimize requests honour the generic exclusion geometry
   * in `RoutingOptions.excludeLocations` / `excludePolygons`.
   */
  readonly supportsExclusions?: boolean;
  /**
   * Whether route and optimize requests honour `RoutingOptions.directedExclusions`,
   * excluding only travel in the given heading at each point. The orchestrator
   * routes a request carrying them only through providers that declare this.
   */
  readonly supportsDirectedExclusions?: boolean;
  /**
   * Per-semantic temporal support, read by the schedule planner. Providers that
   * omit it are interpreted through `supportsTimeAware` by
   * `resolveTemporalCapabilities`, so an existing provider keeps working.
   */
  readonly temporal?: TemporalCapabilities;
  /**
   * Whether driving routes can carry a `trafficProof` that the live-traffic
   * writer's snapshot confirms. Only such an engine is reported as offering
   * traffic-aware routing, and only routes it served are reconciled against
   * a snapshot that names its integration.
   */
  readonly supportsTrafficProof?: boolean;
  /**
   * The most engine calls the provider's current upstream permits, when that
   * is stricter than the deployment's routing budget (a public demo server
   * with a usage policy, for example). Host admission charges the lower of
   * the two. Called on every engine call, so it can follow an endpoint that
   * changes at runtime; undefined means no ceiling of its own.
   */
  admissionCeiling?(): { perMinute: number; perDay: number } | undefined;
  /**
   * Routes between the waypoints. When the engine answers that the trip has
   * no route (the ends are not connected, or one cannot be reached from any
   * road), resolve with `routes: []`; reject only when it could not answer.
   * The app shows "no routes found" for the first and offers a retry for the
   * second.
   */
  getRoute(
    waypoints: LngLat[],
    mode: TravelMode,
    options?: RoutingOptions,
  ): Promise<DirectionsResult>;
  optimizeRoute?(
    waypoints: LngLat[],
    mode: TravelMode,
    options?: RoutingOptions,
  ): Promise<DirectionsResult>;
  /**
   * Snap a recorded GPS trace to the road network and return per-edge attributes.
   * Optional — only providers backed by a real HMM map-matcher implement this.
   */
  getMatch?(
    trace: MatchTracePoint[],
    mode: TravelMode,
    options?: MatchOptions,
  ): Promise<MatchResult>;
  /**
   * Optional many-to-many time/distance matrix. `rows[s][t]` gives seconds + km
   * from `sources[s]` to `targets[t]`; `null` when the engine reports the pair
   * unreachable. Used by consumers such as EV charge-planning to score detours.
   */
  getMatrix?(
    sources: LngLat[],
    targets: LngLat[],
    opts?: { mode?: TravelMode },
  ): Promise<(({ seconds: number; km: number } & ContributingRecord) | null)[][]>;
  /**
   * Areas reachable from `origin` within each of `contourMinutes`, one contour
   * per value in ascending time. The first engine in the operator's order
   * that implements it serves `/isochrone`.
   */
  getIsochrone?(
    origin: [number, number],
    mode: IsochroneTravelMode,
    contourMinutes: number[],
  ): Promise<IsochroneResult>;
}

export type RoutingProviderErrorCode = "unsupported-exclusions";

/** Stable error contract for provider-side request constraints. */
export class RoutingProviderError extends Error {
  readonly status = 503;

  constructor(
    readonly code: RoutingProviderErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RoutingProviderError";
  }
}

/** The trip is longer than the engine plans for its mode; another engine may still plan it. */
export class RouteTooFarError extends ProviderDeclinedError {
  constructor() {
    super("unsupported", "The trip is too far for this mode");
    this.name = "RouteTooFarError";
  }
}
