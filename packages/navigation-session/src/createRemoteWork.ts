import type { GroundMobileSession } from "@openmapx/core/navigation";
import type { DiagnosticSink, RemoteWorkPort } from "./effects";
import type { HazardOutcome } from "./ground/GroundHazardService";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome, RerouteRequest } from "./ground/GroundRerouteService";
import type { RouteCheckOutcome, RouteCheckRequest } from "./ground/GroundRouteCheckService";
import { wantsOffers } from "./ground/groundRouteCheck";
import type { NavigationSessionStore } from "./sessionStore";
import type { ShareRefusal, TripShareService } from "./TripShareService";
import type { RefreshOutcome, TransitRefreshService } from "./transit/TransitRefreshService";
import { sharedProgress } from "./tripSharing";

/**
 * Runs the network requests a session asks for, off the coordinator's queue.
 *
 * An effect only starts the request. Its answer re-enters through the
 * coordinator as a queued mutation bound to the request or route it answers, so
 * a slow response never holds up location fixes and a stale one is discarded there.
 */

/** Runs one kind of request; only the latest matters, so the earlier ones can be given up. */
export interface RemoteClient<Request, Outcome> {
  /** Null when there is nothing to apply. */
  request(request: Request): Promise<Outcome | null>;
  abortAll(): void;
}

export interface RemoteWorkDeps {
  repository: Pick<NavigationSessionStore, "loadActive">;
  reroute: RemoteClient<RerouteRequest, RerouteOutcome>;
  applyReroute(outcome: RerouteOutcome): Promise<void>;
  transitRefresh: Pick<TransitRefreshService, "request">;
  applyTransitRefresh(outcome: RefreshOutcome): Promise<void>;
  /** What the map knows about the roads of the followed route. */
  references: RemoteClient<GroundMobileSession, ReferenceOutcome>;
  applyReferences(outcome: ReferenceOutcome): Promise<void>;
  /** What lies on the road ahead. */
  hazards: RemoteClient<GroundMobileSession, HazardOutcome>;
  applyHazards(outcome: HazardOutcome): Promise<void>;
  /** What the router would plan now. */
  routeCheck: RemoteClient<RouteCheckRequest, RouteCheckOutcome>;
  applyRouteCheck(outcome: RouteCheckOutcome): Promise<void>;
  /** Where a shared trip is. */
  share: Pick<TripShareService, "request" | "end" | "abortAll">;
  applyShareRefusal(refusal: ShareRefusal): Promise<void>;
  /** Whether the server is known to be out of reach. */
  offline(): boolean;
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
  track(work: Promise<void>): void;
}

export interface RemoteWork {
  port: RemoteWorkPort;
  /**
   * Gives up the requests about a route, when the trip has ended or its host is
   * torn down. A transit refresh is left to finish: the server may already have
   * spent the one-time token, and only the answer carries its replacement, so
   * abandoning it would cost one of the token's replay attempts. The answer
   * re-enters through the shared queue. What the people who follow a shared trip
   * are told is left to finish too, above all that the trip has ended.
   */
  abortRouteWork(): void;
}

export function createRemoteWork(deps: RemoteWorkDeps): RemoteWork {
  /** The route whose references are being fetched, and whether they were asked for again. */
  let pendingReferences: { routeId: string; askedAgain: boolean } | null = null;

  /** The trip, if it still follows this route: an effect left over from a replaced one asks for nothing. */
  const following = async (routeId: string): Promise<GroundMobileSession | null> => {
    const session = await deps.repository.loadActive(deps.now());
    return session?.kind === "ground" &&
      session.status === "active" &&
      session.payload.startPackage.routeId === routeId
      ? session
      : null;
  };

  /** Starts a request whose answer goes to `apply`, and leaves a trace of a failure in doing so. */
  const start = <Outcome>(
    answer: Promise<Outcome | null>,
    apply: (outcome: Outcome) => Promise<void>,
    scope: string,
  ): Promise<void> => {
    const work = answer
      .then((outcome) => (outcome === null ? undefined : apply(outcome)))
      .catch(() => deps.diagnostics.record("typed.error", { scope }));
    deps.track(work);
    return work;
  };

  /** Gives up the last request of its kind and starts this one. */
  const latest = <Request, Outcome>(
    client: RemoteClient<Request, Outcome>,
    request: Request,
    apply: (outcome: Outcome) => Promise<void>,
    scope: string,
  ) => {
    client.abortAll();
    void start(client.request(request), apply, scope);
  };

  const port: RemoteWorkPort = {
    hazards: async (routeId) => {
      const session = await following(routeId);
      if (session) latest(deps.hazards, session, (o) => deps.applyHazards(o), "hazard-request");
    },
    routeCheck: async (routeId) => {
      const session = deps.plansRoutes() ? await following(routeId) : null;
      if (!session) return;
      const offers = wantsOffers(session.payload) && deps.visible();
      latest(
        deps.routeCheck,
        { session, offers },
        (outcome) => deps.applyRouteCheck(outcome),
        "route-check-request",
      );
    },
    references: async (routeId) => {
      const session = await following(routeId);
      // They are asked for again when the connection is back.
      if (!session || deps.offline()) return;
      if (pendingReferences?.routeId === routeId) {
        pendingReferences.askedAgain = true;
        return;
      }
      const pending = { routeId, askedAgain: false };
      pendingReferences = pending;
      let missing = false;
      deps.references.abortAll();
      void start(
        deps.references.request(session),
        (outcome) => {
          missing = !outcome.signalSpans;
          return deps.applyReferences(outcome);
        },
        "reference-request",
      ).then(async () => {
        if (pendingReferences !== pending) return;
        pendingReferences = null;
        // Typically the connection came back while this request was failing.
        if (missing && pending.askedAgain) await port.references(routeId);
      });
    },
    reroute: async (requestId) => {
      if (!deps.plansRoutes()) return;
      const session = await deps.repository.loadActive(deps.now());
      if (session?.kind !== "ground" || session.status !== "active") return;
      if (session.payload.reroute.requestId !== requestId) return;
      // The raw fix, not the position snapped to the route being abandoned.
      const origin = session.lastAcceptedFix?.coords;
      if (!origin) return;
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
      const { generation } = session.payload.refresh;
      void start(
        deps.transitRefresh.request({ session, requestId, generation }),
        (outcome) => deps.applyTransitRefresh(outcome),
        "transit-refresh",
      );
    },
    shareUpdate: async () => {
      const session = await deps.repository.loadActive(deps.now());
      if (!session?.sharing) return;
      const { publishKey } = session.sharing;
      const progress = sharedProgress(session);
      if (!progress) return;
      latest(
        deps.share,
        { publishKey, revision: session.revision, progress },
        (refusal) => deps.applyShareRefusal(refusal),
        "share-update",
      );
    },
    endShare: async (publishKey) => {
      void start(deps.share.end(publishKey), async () => {}, "share-end");
    },
  };

  return {
    port,
    abortRouteWork: () => {
      deps.reroute.abortAll();
      deps.references.abortAll();
      deps.hazards.abortAll();
      deps.routeCheck.abortAll();
    },
  };
}
