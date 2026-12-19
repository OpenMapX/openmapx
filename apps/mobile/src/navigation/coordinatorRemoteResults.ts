import {
  EMPTY_REROUTE_CHURN,
  onRerouteFailed,
  onRerouteSucceeded,
  recordRerouteSuccess,
} from "@openmapx/core/navigation";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import { applyGroundReferences, referenceRequestEffects } from "./ground/groundReferences";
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
      effects: [{ kind: "publish-snapshot", immediate: false }],
    };
  }

  const committed = await ops.commit(session, mutation, now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

export async function commitReferencesOutcome(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  outcome: ReferenceOutcome,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (!session) return;
  const mutation = applyGroundReferences(session, outcome, now);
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
