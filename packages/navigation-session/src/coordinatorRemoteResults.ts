import {
  EMPTY_REROUTE_CHURN,
  type GroundMobileSession,
  type MobileNavigationSession,
  onBackOnRoute,
  onRerouteFailed,
  onRerouteSucceeded,
  onStillOffRoute,
  recordRerouteSuccess,
} from "@openmapx/core/navigation";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import { referenceRequestEffects } from "./ground/groundReferences";
import type { CoordinatorDeps, CoordinatorSessionOps } from "./navigationCoordinatorTypes";
import type { SessionMutation } from "./sessionStore";

/**
 * Commits what an answer changes about the trip as it is now, or nothing: an
 * answer about another trip, route or request changes nothing.
 */
export async function commitAnswer(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  apply: (session: MobileNavigationSession, nowMs: number) => SessionMutation | null,
  statuses: readonly MobileNavigationSession["status"][] = ["active"],
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  const mutation = session && statuses.includes(session.status) && apply(session, now);
  if (!mutation) return;
  const committed = await ops.commit(session, mutation, now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

/** The trip on the route of a reroute answer, or its wait for the next attempt. */
export function applyReroute(
  deps: CoordinatorDeps,
  session: MobileNavigationSession,
  { requestId, route, code }: RerouteOutcome,
  nowMs: number,
): SessionMutation | null {
  if (session.kind !== "ground" || session.payload.reroute.requestId !== requestId) return null;
  const { reroute, rerouteChurn = EMPTY_REROUTE_CHURN } = session.payload;
  const replaced = route && onRoute(deps, session, route, nowMs);
  if (!replaced || "ok" in replaced) {
    const failure = code ?? "invalid-response";
    return withReroute(session, onRerouteFailed(reroute, failure, nowMs, Math.random()), nowMs);
  }
  const { payload } = replaced.session;
  return {
    ...replaced,
    session: {
      ...replaced.session,
      payload: {
        ...payload,
        reroute: onRerouteSucceeded(),
        rerouteChurn: recordRerouteSuccess(rerouteChurn, nowMs),
      },
    },
  };
}

/** The end of a reroute request whose answer is overdue, as the next fix would settle it. */
export function overdueReroute(
  session: MobileNavigationSession,
  nowMs: number,
): SessionMutation | null {
  if (session.kind !== "ground") return null;
  const { offRoute, reroute: current } = session.payload;
  const reroute = offRoute
    ? onStillOffRoute(current, nowMs, Math.random())
    : onBackOnRoute(current, nowMs);
  return reroute === current ? null : withReroute(session, reroute, nowMs);
}

function withReroute(
  session: GroundMobileSession,
  reroute: GroundMobileSession["payload"]["reroute"],
  nowMs: number,
): SessionMutation {
  return {
    session: {
      ...session,
      revision: session.revision + 1,
      // A clock set back can put this before the start, which no session allows.
      updatedAtMs: Math.max(session.updatedAtMs, nowMs),
      payload: { ...session.payload, reroute },
    },
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}

/** The trip on the offered route, or why it cannot go there. */
export function takeOffer(
  deps: CoordinatorDeps,
  session: GroundMobileSession,
  routeSelectionIntent: "automatic" | "userSelected",
  nowMs: number,
): SessionMutation | { ok: false; code: string } {
  const { offer } = session.payload.startPackage;
  if (!offer) return { ok: false, code: "invalid-state" };
  return onRoute(deps, session, { ...offer.startPackage, routeSelectionIntent }, nowMs);
}

/** The trip on another route, whose roads are then asked about. */
function onRoute(
  { processors }: CoordinatorDeps,
  session: GroundMobileSession,
  startPackage: unknown,
  nowMs: number,
): SessionMutation<GroundMobileSession> | { ok: false; code: string } {
  const replaced = processors.ground.replace(session, startPackage, nowMs);
  if ("ok" in replaced) return replaced;
  const { session: next, effects = [] } = replaced;
  return { session: next, effects: [...effects, ...referenceRequestEffects(next)] };
}
