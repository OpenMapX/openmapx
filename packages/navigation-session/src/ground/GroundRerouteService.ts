import {
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  type LngLat,
  navOptionsForMode,
  REROUTE_REQUEST_TIMEOUT_MS,
  remainingWaypoints,
  rerouteCandidate,
  visitedRouteMeters,
} from "@openmapx/core/navigation";
import { type ApiClient, fetchDirections } from "@openmapx/core/navigation/api";
import { RemoteRequests, type RequestFailure } from "../remoteRequests";
import { tripDirections, tripOnRoute } from "./groundDirections";

/**
 * Asking the server for a new route, from outside the coordinator's queue.
 *
 * Running the request inside the serialised queue would stall every location
 * fix behind it, so it happens here and its *result* re-enters as an ordinary
 * mutation bound to the request the session waits for. A result for a session
 * that has since stopped, or a request that a newer one took the place of, is
 * discarded rather than applied.
 *
 * It carries no credentials: rerouting needs a road network, not an identity.
 */

export type RerouteFailureCode =
  Exclude<RequestFailure, "aborted"> | "invalid-response" | "no-route";

export type RerouteOutcome = { requestId: string } & (
  | { route: GroundNavigationStartPackage; code?: undefined }
  | { route?: undefined; code: RerouteFailureCode }
);

export interface RerouteRequest {
  requestId: string;
  session: GroundMobileSession;
  /** The raw accepted fix — never the position snapped to the obsolete route. */
  origin: [number, number];
}

/**
 * Builds the waypoint list for a reroute.
 *
 * The origin is the raw fix. Snapping it to the route being abandoned would ask
 * the server to route from a road the user has left — which is exactly how a
 * reroute sends someone back to the turn they just missed. The progress
 * is used only to decide which intermediate stops are already visited; the
 * destination is always kept.
 */
export function rerouteWaypoints({ session, origin }: Omit<RerouteRequest, "requestId">): LngLat[] {
  const { startPackage, progress } = session.payload;
  // `remainingWaypoints` re-anchors the list at `origin` itself, so the raw fix
  // becomes the start and only genuinely-passed intermediate stops are pruned.
  return remainingWaypoints(
    startPackage.route.geometry as LngLat[],
    startPackage.destinationWaypoints as LngLat[],
    origin,
    visitedRouteMeters(progress as Parameters<typeof visitedRouteMeters>[0]),
  );
}

/**
 * The direction of travel, which on a road driven the wrong way is not the
 * route's. Someone standing still can set off in either.
 */
function travelHeading({ lastAcceptedFix, payload }: GroundMobileSession) {
  const { minMovingSpeedMps } = navOptionsForMode(payload.startPackage.mode);
  return (lastAcceptedFix?.speed ?? 0) > minMovingSpeedMps ? lastAcceptedFix?.heading : null;
}

export class GroundRerouteService {
  private readonly requests = new RemoteRequests(REROUTE_REQUEST_TIMEOUT_MS);

  constructor(private readonly deps: { client: ApiClient; inPage: boolean }) {}

  abortAll(): void {
    this.requests.abortAll();
  }

  async request({ requestId, session, origin }: RerouteRequest): Promise<RerouteOutcome | null> {
    const { client, inPage } = this.deps;
    const waypoints = rerouteWaypoints({ session, origin });
    const answer = await this.requests.run((signal) =>
      fetchDirections(tripDirections(session, waypoints, travelHeading(session)), client, {
        signal,
      }),
    );
    if (answer === "aborted") return null;
    if (typeof answer === "string") return { requestId, code: answer };
    const candidate = rerouteCandidate(answer);
    if (!candidate) return { requestId, code: "no-route" };

    // Validated through exactly the schema a captured package uses. A server
    // response is not more trustworthy than the page, and a malformed route
    // must leave the old one in place rather than half-replace it.
    const route = tripOnRoute(session, answer, candidate, waypoints, inPage);
    return route ? { requestId, route } : { requestId, code: "invalid-response" };
  }
}
