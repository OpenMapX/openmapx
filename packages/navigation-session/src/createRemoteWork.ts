import { routeFingerprint } from "@openmapx/core/navigation";
import type { DiagnosticSink, RemoteWorkPort } from "./effects";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import type { NavigationSessionStore } from "./sessionStore";
import type { RefreshOutcome, TransitRefreshService } from "./transit/TransitRefreshService";

/**
 * Runs the network requests a session asks for, off the coordinator's queue.
 *
 * An effect only starts the request. Its answer re-enters through the
 * coordinator as a queued mutation bound to the request it answers, so a slow
 * response never holds up location fixes and a stale one is discarded there.
 */

export interface RerouteClient {
  request(request: {
    requestId: string;
    session: Extract<
      NonNullable<Awaited<ReturnType<NavigationSessionStore["loadActive"]>>>,
      { kind: "ground" }
    >;
    origin: [number, number];
  }): Promise<RerouteOutcome>;
  abortAll(): void;
}

export interface ReferenceClient {
  request(request: {
    requestId: string;
    session: Parameters<RerouteClient["request"]>[0]["session"];
  }): Promise<ReferenceOutcome>;
  abortAll(): void;
}

export interface RemoteWorkDeps {
  repository: Pick<NavigationSessionStore, "loadActive">;
  reroute: RerouteClient;
  applyReroute(outcome: RerouteOutcome): Promise<void>;
  transitRefresh?: Pick<TransitRefreshService, "request">;
  applyTransitRefresh?(outcome: RefreshOutcome): Promise<void>;
  /** Voice references (traffic lights, landmarks) for the followed route. */
  references?: ReferenceClient;
  applyReferences?(outcome: ReferenceOutcome): Promise<void>;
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
   * Abandons reroutes in flight, e.g. when the composition is torn down; an
   * abandoned answer is dropped. A transit refresh is left to finish: the
   * server may already have spent the one-time token, and only the answer
   * carries its replacement, so abandoning it would cost one of the token's
   * replay attempts. The answer re-enters through the shared queue.
   */
  abortReroutes(): void;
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

  const port: RemoteWorkPort = {
    // The request id is the fingerprint of the route the references are for, so
    // an effect left over from a replaced route asks for nothing.
    references: async (requestId) => {
      const { references, applyReferences } = deps;
      if (!references || !applyReferences) return;
      const session = await deps.repository.loadActive(deps.now());
      if (session?.kind !== "ground" || session.status !== "active") return;
      if (routeFingerprint(session.payload.startPackage.route.geometry) !== requestId) return;
      const key = `${session.sessionId}:${requestId}`;
      if (pendingReferences?.key === key) {
        pendingReferences.askedAgain = true;
        return;
      }
      // Only the latest route's references matter.
      references.abortAll();
      const pending = { key, askedAgain: false };
      pendingReferences = pending;
      let missing = false;
      track(
        references
          .request({ requestId, session })
          .then((outcome) => {
            missing = outcome.ok ? !outcome.signalSpans : outcome.code !== "aborted";
            return applyReferences(outcome);
          })
          .catch(() => {
            deps.diagnostics.record("typed.error", { scope: "reference-request" });
          })
          .finally(async () => {
            if (pendingReferences !== pending) return;
            pendingReferences = null;
            // Typically the connection came back while this request was failing.
            if (missing && pending.askedAgain) await port.references?.(requestId);
          }),
      );
    },
    reroute: async (requestId) => {
      const session = await deps.repository.loadActive(deps.now());
      if (session?.kind !== "ground" || session.status !== "active") return;
      if (session.payload.reroute.requestId !== requestId) return;
      // The raw fix, not the position snapped to the route being abandoned.
      const origin = session.lastAcceptedFix?.coords;
      if (!origin) return;

      // One reroute at a time: a newer request supersedes the one in flight,
      // whose answer would be dropped anyway.
      deps.reroute.abortAll();
      track(
        deps.reroute
          .request({ requestId, session, origin: [origin[0], origin[1]] })
          .then((outcome) => deps.applyReroute(outcome))
          .catch(() => {
            deps.diagnostics.record("typed.error", { scope: "reroute-request" });
          }),
      );
    },
    // Live updates preserve the captured journey until their guarded result commits.
    transitRefresh: async (requestId) => {
      const session = await deps.repository.loadActive(deps.now());
      if (
        session?.kind !== "transit" ||
        session.status !== "active" ||
        session.payload.refresh.requestId !== requestId ||
        !deps.transitRefresh
      )
        return;
      track(
        deps.transitRefresh
          .request({ session, requestId, generation: session.payload.refresh.generation })
          .then((outcome) => deps.applyTransitRefresh?.(outcome))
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
    abortReroutes: () => {
      deps.reroute.abortAll();
      deps.references?.abortAll();
    },
  };
}
