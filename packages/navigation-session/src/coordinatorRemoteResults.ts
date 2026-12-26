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
import { endOffer, offerDue } from "./ground/groundRouteCheck";
import type { CoordinatorDeps, CoordinatorSessionOps } from "./navigationCoordinatorTypes";
import type { ProcessorMutation } from "./processor";
import type { RefreshOutcome } from "./transit/TransitRefreshService";

export async function commitRerouteOutcome(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  outcome: RerouteOutcome,
): Promise<void> {
  const { repository, processors, clock } = deps;
  const now = clock();
  const session = await repository.loadActive(now);
  if (session?.kind !== "ground" || session.status !== "active") return;
  if (session.sessionId !== outcome.sessionId) return;
  const reroute = session.payload.reroute;
  if (reroute.requestId !== outcome.requestId) return;
  // Aborted means this side gave the request up, for a newer one or a stop.
  if (!outcome.ok && outcome.code === "aborted") return;

  let mutation: ProcessorMutation | null = null;
  if (outcome.ok) {
    const processor = processors.get("ground");
    const applied = processor?.replace(session, outcome.route, now);
    if (applied && !("ok" in applied)) {
      const next = applied.session;
      mutation =
        next.kind === "ground"
          ? {
              ...applied,
              session: {
                ...next,
                payload: {
                  ...next.payload,
                  reroute: onRerouteSucceeded(),
                  rerouteChurn: recordRerouteSuccess(
                    session.payload.rerouteChurn ?? EMPTY_REROUTE_CHURN,
                    now,
                  ),
                },
              },
            }
          : applied;
      mutation = {
        ...mutation,
        effects: [...(mutation.effects ?? []), ...referenceRequestEffects(mutation.session)],
      };
    }
  }
  if (!mutation) {
    const code = outcome.ok ? "invalid-response" : outcome.code;
    mutation = {
      session: {
        ...session,
        revision: session.revision + 1,
        updatedAtMs: now,
        payload: {
          ...session.payload,
          reroute: onRerouteFailed(reroute, code, now, Math.random()),
        },
      },
      effects: [{ kind: "publish-snapshot", immediate: true }],
    };
  }

  const committed = await ops.commit(session, mutation, now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

/** Settles a reroute request whose answer is overdue, as the next fix would. */
export async function commitOverdueReroute(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (session?.kind !== "ground" || session.status !== "active") return;
  const { offRoute, reroute: current } = session.payload;
  const reroute = offRoute
    ? onStillOffRoute(current, now, Math.random())
    : onBackOnRoute(current, now);
  if (reroute === current) return;
  const committed = await ops.commit(
    session,
    {
      session: {
        ...session,
        revision: session.revision + 1,
        // A clock set back can put this before the start, which no session allows.
        updatedAtMs: Math.max(session.updatedAtMs, now),
        payload: { ...session.payload, reroute },
      },
      effects: [{ kind: "publish-snapshot", immediate: true }],
    },
    now,
  );
  if (committed.ok) await deps.effects.run(committed.effects);
}

/**
 * Commits what an answer changes about the trip as it is now, or nothing: an
 * answer for another session or route changes nothing.
 */
export async function commitRouteAnswer(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  apply: (session: MobileNavigationSession, nowMs: number) => ProcessorMutation | null,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  const mutation = session && apply(session, now);
  if (!mutation) return;
  const committed = await ops.commit(session, mutation, now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

export async function commitTransitRefreshOutcome(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  outcome: RefreshOutcome,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (
    session?.kind !== "transit" ||
    session.status !== "active" ||
    session.sessionId !== outcome.sessionId
  )
    return;
  const mutation = deps.processors.get("transit")?.applyRefresh?.(session, outcome, now);
  if (!mutation) return;
  const committed = await ops.commit(session, mutation, now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

/**
 * Switches the trip to the offered route, or answers why it could not. The
 * route stays the router's choice unless the driver chose it.
 */
export async function takeOffer(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  session: GroundMobileSession,
  routeSelectionIntent: "automatic" | "userSelected",
  now: number,
): Promise<string | null> {
  const { offer } = session.payload.startPackage;
  const mutation =
    offer &&
    deps.processors
      .get("ground")
      ?.replace(session, { ...offer.startPackage, routeSelectionIntent }, now);
  if (!mutation) return "invalid-state";
  if ("ok" in mutation) return mutation.code;
  const effects = [...(mutation.effects ?? []), ...referenceRequestEffects(mutation.session)];
  const committed = await ops.commit(session, { ...mutation, effects }, now);
  if (!committed.ok) return committed.code;
  await deps.effects.run(committed.effects);
  return null;
}

/** Takes an offer whose time is up and withdraws one that nobody can see. */
export async function settleDueOffer(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (session?.kind !== "ground" || session.status !== "active") return;
  const due = offerDue(session.payload, now, deps.permissions.isAppActive());
  if (!due) return;
  if (due === "accept" && !(await takeOffer(deps, ops, session, "automatic", now))) return;
  await commitRouteAnswer(deps, ops, (current, nowMs) =>
    current.kind === "ground" && current.payload.startPackage.offer
      ? endOffer(current, nowMs, false)
      : null,
  );
}
