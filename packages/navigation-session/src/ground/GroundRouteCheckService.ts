import {
  compareWithRouteAhead,
  type DivergentRoute,
  FASTER_ROUTE_DEFAULTS,
  type GroundMobileSession,
  insertRouteStop,
  type LngLat,
  MAX_DIRECTIONS_WAYPOINTS,
  type NavProgress,
  pointAheadAwayFrom,
  prepareRouteMatcher,
  type Route,
  type RouteTiming,
  remainingWaypoints,
  routeTimingFrom,
  visitedRouteMeters,
} from "@openmapx/core/navigation";
import { type ApiClient, fetchDirections } from "@openmapx/core/navigation/api";
import { RemoteRequests } from "../remoteRequests";
import { tripDirections } from "./groundDirections";
import { mayKnowTraffic } from "./groundRouteCheck";

/**
 * Plans the rest of the trip anew from where the driver is, from outside the
 * coordinator's queue, and tells apart the answers that follow the road ahead
 * from those that leave it. The first give the current time for the route, the
 * others may be worth offering.
 */

export interface RouteCheckOutcome {
  /** The route it was asked for. */
  routeId: string;
  /** Where on the route the driver was when the request was made. */
  fromMeters: number;
  /** How long the followed route took from there. */
  remainingSeconds: number;
  /** Whether the router knows how long roads take now. */
  trafficKnown: boolean;
  /** The current times for the followed route, when the router gave any. */
  timing?: RouteTiming;
  divergent: DivergentRoute[];
  answer: Awaited<ReturnType<typeof fetchDirections>>;
  waypoints: LngLat[];
}

export interface RouteCheckRequest {
  session: GroundMobileSession;
  /** Whether a faster route could be offered now. */
  offers: boolean;
}

const REQUEST_TIMEOUT_MS = 30_000;

const hasTraffic = (route: Pick<Route, "baselineDuration">) => route.baselineDuration !== undefined;

export class GroundRouteCheckService {
  private readonly requests = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(private readonly deps: { client: ApiClient }) {}

  abortAll(): void {
    this.requests.abortAll();
  }

  /** Null when there is nothing worth asking for, or no answer. The next check asks again. */
  async request({ session, offers }: RouteCheckRequest): Promise<RouteCheckOutcome | null> {
    const progress = session.payload.progress as unknown as NavProgress | null;
    if (!progress) return null;
    // No faster route can save enough of a trip this short, so only a newer
    // time for it is worth asking for.
    const worthOffering = progress.durationRemaining > FASTER_ROUTE_DEFAULTS.minSavedSeconds;
    if (!mayKnowTraffic(session.payload) && !(offers && worthOffering)) return null;

    const answer = await this.requests.run((signal) => this.compare(session, progress, signal));
    return typeof answer === "string" ? null : answer;
  }

  private async compare(
    session: GroundMobileSession,
    progress: NavProgress,
    signal: AbortSignal,
  ): Promise<RouteCheckOutcome> {
    const { startPackage } = session.payload;
    const route = startPackage.route as unknown as Route;
    const { alongMeters } = progress;
    const matcher = prepareRouteMatcher(route.geometry);
    const waypoints = remainingWaypoints(
      matcher,
      startPackage.destinationWaypoints as LngLat[],
      progress.snapped,
      visitedRouteMeters(progress),
    );
    const plan = (through: LngLat[]) =>
      fetchDirections(
        {
          ...tripDirections(session, through, progress.bearing),
          // Another router's times are no measure for this route.
          ...(startPackage.routeProvider && { provider: startPackage.routeProvider }),
        },
        this.deps.client,
        { signal },
      );

    const answer = await plan(waypoints);
    const [preferred] = answer.routes;
    if (!preferred) throw new Error("no route");
    const { divergent, ...ahead } = compareWithRouteAhead(route, alongMeters, answer.routes);
    let { refreshed } = ahead;
    // Where the router prefers other roads, ask it for these ones.
    const via =
      !refreshed && hasTraffic(preferred) && waypoints.length < MAX_DIRECTIONS_WAYPOINTS
        ? pointAheadAwayFrom(route, alongMeters, preferred)
        : null;
    if (via) {
      const held = await plan(insertRouteStop(matcher, waypoints, via, alongMeters)).catch(
        () => null,
      );
      ({ refreshed } = compareWithRouteAhead(route, alongMeters, held?.routes ?? []));
    }
    const timed = refreshed && hasTraffic(refreshed) ? refreshed : null;
    return {
      routeId: startPackage.routeId,
      fromMeters: alongMeters,
      remainingSeconds: timed?.duration ?? progress.durationRemaining,
      trafficKnown: hasTraffic(route) || hasTraffic(preferred),
      ...(timed && { timing: routeTimingFrom(timed, alongMeters) }),
      divergent,
      answer,
      waypoints,
    };
  }
}
