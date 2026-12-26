import { type GroundMobileSession, routeFingerprint } from "@openmapx/core/navigation";
import type { DiagnosticSink, RemoteWorkPort } from "./effects";
import type { HazardOutcome, HazardRequest } from "./ground/GroundHazardService";
import type { ReferenceOutcome, ReferenceRequest } from "./ground/GroundReferenceService";
import type { RerouteOutcome, RerouteRequest } from "./ground/GroundRerouteService";
import type { RouteCheckOutcome, RouteCheckRequest } from "./ground/GroundRouteCheckService";
import { wantsOffers } from "./ground/groundRouteCheck";
import type { NavigationSessionStore } from "./sessionStore";
import type { RefreshOutcome, TransitRefreshService } from "./transit/TransitRefreshService";

/**
 * Runs the network requests a session asks for, off the coordinator's queue.
 *
 * An effect only starts the request. Its answer re-enters through the
 * coordinator as a queued mutation bound to the request it answers, so a slow
 * response never holds up location fixes and a stale one is discarded there.
 */

/** Runs one kind of request; only the latest matters, so the earlier ones can be given up. */
export interface RemoteClient<Request, Outcome> {
  request(request: Request): Promise<Outcome>;
  abortAll(): void;
}

export interface RemoteWorkDeps {
  repository: Pick<NavigationSessionStore, "loadActive">;
  reroute: RemoteClient<RerouteRequest, RerouteOutcome>;
  applyReroute(outcome: RerouteOutcome): Promise<void>;
  transitRefresh: Pick<TransitRefreshService, "request">;
  applyTransitRefresh(outcome: RefreshOutcome): Promise<void>;
  /** What the map knows about the roads of the followed route. */
  references: RemoteClient<ReferenceRequest, ReferenceOutcome>;
  applyReferences(outcome: ReferenceOutcome): Promise<void>;
  /** What lies on the road ahead. */
  hazards: RemoteClient<HazardRequest, HazardOutcome>;
  applyHazards(outcome: HazardOutcome): Promise<void>;
  /** What the router would plan now. */
  routeCheck: RemoteClient<RouteCheckRequest, RouteCheckOutcome>;
  applyRouteCheck(outcome: RouteCheckOutcome): Promise<void>;
  /** Whether a faster route could be shown now. */
  visible(): boolean;
  /** Whether new routes may be asked for. */
  plansRoutes(): boolean;
  now(): number;
  diagnostics: DiagnosticSink;
  /**
   * Told about each request started, so whoever must not finish while one is
   * in flight (the background task) can wait for it.
   */
  track?(work: Promise<void>): void;
}

export interface RemoteWork {
  port: RemoteWorkPort;
  /** Settles once every request started so far has been answered. Test seam. */
  idle(): Promise<void>;
  /**
   * Abandons the requests about a route in flight, e.g. when the composition is torn down; an
   * abandoned answer is dropped. A transit refresh is left to finish: the
   * server may already have spent the one-time token, and only the answer
   * carries its replacement, so abandoning it would cost one of the token's
   * replay attempts. The answer re-enters through the shared queue.
   */
  abortRouteWork(): void;
}

export function createRemoteWork(deps: RemoteWorkDeps): RemoteWork {
  const inFlight = new Set<Promise<void>>();
  /** The session and route whose references are being fetched, and whether they were asked for again. */
  let pendingReferences: { key: string; askedAgain: boolean } | null = null;

  const track = (work: Promise<void>) => {
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
    deps.track?.(work);
  };

  /**
   * The trip, if it still follows the route with this fingerprint, which is the
   * request id of everything asked about a route: an effect left over from a
   * replaced one asks for nothing.
   */
  const followedRoute = async (requestId: string): Promise<GroundMobileSession | null> => {
    const session = await deps.repository.loadActive(deps.now());
    if (session?.kind !== "ground" || session.status !== "active") return null;
    const { geometry } = session.payload.startPackage.route;
    return routeFingerprint(geometry) === requestId ? session : null;
  };

  /** Gives up the last request of its kind and starts this one. */
  const latest = <Request, Outcome>(
    client: RemoteClient<Request, Outcome>,
    request: Request,
    apply: (outcome: Outcome) => Promise<void>,
    scope: string,
  ) => {
    client.abortAll();
    track(
      client
        .request(request)
        .then(apply)
        .catch(() => {
          deps.diagnostics.record("typed.error", { scope });
        }),
    );
  };

  const port: RemoteWorkPort = {
    hazards: async (requestId) => {
      const session = await followedRoute(requestId);
      if (!session) return;
      const apply = (outcome: HazardOutcome) => deps.applyHazards(outcome);
      latest(deps.hazards, { requestId, session }, apply, "hazard-request");
    },
    routeCheck: async (requestId) => {
      if (!deps.plansRoutes()) return;
      const session = await followedRoute(requestId);
      if (!session) return;
      const offers = wantsOffers(session.payload) && deps.visible();
      const apply = (outcome: RouteCheckOutcome) => deps.applyRouteCheck(outcome);
      latest(deps.routeCheck, { requestId, session, offers }, apply, "route-check-request");
    },
    references: async (requestId) => {
      const session = await followedRoute(requestId);
      if (!session) return;
      const key = `${session.sessionId}:${requestId}`;
      if (pendingReferences?.key === key) {
        pendingReferences.askedAgain = true;
        return;
      }
      // Only the latest route's references matter.
      deps.references.abortAll();
      const pending = { key, askedAgain: false };
      pendingReferences = pending;
      let missing = false;
      track(
        deps.references
          .request({ requestId, session })
          .then((outcome) => {
            missing = outcome.ok ? !outcome.signalSpans : outcome.code !== "aborted";
            return deps.applyReferences(outcome);
          })
          .catch(() => {
            deps.diagnostics.record("typed.error", { scope: "reference-request" });
          })
          .finally(async () => {
            if (pendingReferences !== pending) return;
            pendingReferences = null;
            // Typically the connection came back while this request was failing.
            if (missing && pending.askedAgain) await port.references(requestId);
          }),
      );
    },
    reroute: async (requestId) => {
      if (!deps.plansRoutes()) return;
      const session = await deps.repository.loadActive(deps.now());
      if (session?.kind !== "ground" || session.status !== "active") return;
      if (session.payload.reroute.requestId !== requestId) return;
      // The raw fix, not the position snapped to the route being abandoned.
      const origin = session.lastAcceptedFix?.coords;
      if (!origin) return;

      // One reroute at a time: a newer request supersedes the one in flight,
      // whose answer would be dropped anyway.
      latest(
        deps.reroute,
        { requestId, session, origin: [origin[0], origin[1]] },
        (outcome) => deps.applyReroute(outcome),
        "reroute-request",
      );
    },
    // Live updates preserve the captured journey until their guarded result commits.
    transitRefresh: async (requestId) => {
      const session = await deps.repository.loadActive(deps.now());
      if (
        session?.kind !== "transit" ||
        session.status !== "active" ||
        session.payload.refresh.requestId !== requestId
      )
        return;
      track(
        deps.transitRefresh
          .request({ session, requestId, generation: session.payload.refresh.generation })
          .then((outcome) => deps.applyTransitRefresh(outcome))
          .catch(() => {
            deps.diagnostics.record("typed.error", { scope: "transit-refresh" });
          }),
      );
    },
  };

  return {
    port,
    idle: async () => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    abortRouteWork: () => {
      deps.reroute.abortAll();
      deps.references.abortAll();
      deps.hazards.abortAll();
      deps.routeCheck.abortAll();
    },
  };
}
