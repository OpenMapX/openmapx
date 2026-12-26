import {
  type FixInput,
  isMobileSessionExpired,
  type MobileNavigationSession,
} from "@openmapx/core/navigation";
import { type RawLocation, sanitiseFixes } from "../location/sanitiseFixes";
import { type CoastOrigin, canCoast } from "./ground/GroundCoastingScheduler";
import { referenceRequestEffects } from "./ground/groundReferences";
import type { CoordinatorDeps, CoordinatorSessionOps } from "./navigationCoordinatorTypes";
import type { ProcessorMutation } from "./processor";
import { profileForSession } from "./sessionProfile";

export async function processLocationBatch(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  batch: { locations: readonly RawLocation[]; errorCode?: string },
  mayRetry: boolean,
): Promise<void> {
  const { repository, processors, clock, diagnostics } = deps;
  const now = clock();
  const session = await repository.loadActive(now);
  if (!session) {
    if (!(await repository.ownsDeviceWork())) return;
    // A stream still delivering with no session has no owner: its trip ended
    // without the stop reaching the driver, or its record was lost. A start
    // commits its session before starting the stream, on this same queue, so
    // no start can be waiting for this stream.
    await deps.effects.run([{ kind: "stop-location" }, { kind: "reconcile-surface" }]);
    return;
  }

  if (isMobileSessionExpired(session, now)) {
    await ops.endSession(session, "expired", now, "native");
    return;
  }
  if (session.status !== "active") {
    await ops.recoverArrival(session, now);
    return;
  }

  if (!processors.supports(session.kind)) return;
  // A batch is the one input a backgrounded Android app still receives, so it
  // also carries a connectivity change no timer could deliver.
  const current = await applyConfirmedConnectivity(deps, ops, session, now);
  if (!current) {
    if (mayRetry) await processLocationBatch(deps, ops, batch, false);
    return;
  }

  const { accepted, rejectedCount } = sanitiseFixes(
    batch.locations ?? [],
    now,
    // OS batches can outlive a trip. Recompute the floor on every retry,
    // including after a route replacement has reset the last fix.
    Math.max(current.startedAtMs - 1, current.lastAcceptedFix?.timestampMs ?? 0),
  );
  diagnostics.record("location.batch", {
    accepted: accepted.length,
    rejected: rejectedCount,
    ...(batch.errorCode ? { failed: true } : {}),
  });
  // A wake-up that carried no usable position is not always nothing to do. A
  // transit rider underground produces no fix for twenty minutes, and the
  // engine still has to update freshness without inferring movement. Ground has no such tick, so
  // an empty batch there really is nothing.
  const mutation = processors.withProcessor(current, (processor, active) =>
    accepted.length === 0 && !processor.needsScheduleTicks
      ? null
      : processor.processFixes(active, accepted, now),
  );
  if (!mutation) return;
  const committed = await ops.commit(current, mutation, now);
  if (committed.ok) {
    await deps.effects.run(committed.effects);
    return;
  }
  if (committed.code === "revision-conflict" && mayRetry) {
    await processLocationBatch(deps, ops, batch, false);
  }
}

export async function processCoastedFix(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  fix: FixInput,
  origin: CoastOrigin,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (session?.kind !== "ground" || session.sessionId !== origin.sessionId) return;
  if (isMobileSessionExpired(session, now)) return;
  if (session.payload.coastingAnchor?.acceptedAtMs !== origin.anchorAtMs) return;
  if (!canCoast(session, "active")) return;
  const processor = deps.processors.get("ground");
  if (!processor) return;
  const committed = await ops.commit(session, processor.processFixes(session, [fix], now), now);
  if (committed.ok) await deps.effects.run(committed.effects);
}

export async function handleConnectivityChange(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (session) await applyConfirmedConnectivity(deps, ops, session, now);
}

/**
 * Commits a confirmed connectivity change and returns the session to continue
 * from, or null when the commit lost a race and the caller should reload.
 *
 * Offline holds back reroutes and itinerary refreshes, so a rider underground
 * does not spend the refresh token on requests that cannot arrive. Coming back
 * online lets the processor retry what the outage held back. An `unknown`
 * reading is no evidence either way and leaves the committed state alone.
 */
async function applyConfirmedConnectivity(
  deps: CoordinatorDeps,
  ops: CoordinatorSessionOps,
  session: MobileNavigationSession,
  now: number,
): Promise<MobileNavigationSession | null> {
  const confirmed = deps.connectivity?.confirmed();
  if (
    !confirmed ||
    confirmed === "unknown" ||
    confirmed === session.connectivity ||
    session.status !== "active"
  )
    return session;
  const { processors } = deps;
  if (!processors.supports(session.kind)) return session;
  deps.diagnostics.record("network.transition", {
    from: session.connectivity,
    to: confirmed,
    confirmed: true,
  });
  const marked: MobileNavigationSession = { ...session, connectivity: confirmed };
  const restored =
    confirmed === "online"
      ? await processors.withProcessor(marked, (processor, restoring) =>
          processor.onConnectivityRestored(restoring, now),
        )
      : null;
  const mutation: ProcessorMutation = restored ?? {
    session: { ...marked, revision: session.revision + 1, updatedAtMs: now },
  };
  const committed = await ops.commit(
    session,
    {
      ...mutation,
      effects: [
        ...(mutation.effects ?? []),
        ...(confirmed === "online" ? referenceRequestEffects(mutation.session) : []),
        // Rare, and shown on the page, so the page hears it at once.
        { kind: "publish-snapshot", immediate: true },
      ],
    },
    now,
  );
  if (!committed.ok) return null;
  await deps.effects.run(committed.effects);
  return committed.session;
}

export async function refreshActiveLocationProfile(deps: CoordinatorDeps): Promise<void> {
  const now = deps.clock();
  const session = await deps.repository.loadActive(now);
  if (session?.status !== "active") return;
  if (!(await deps.driver.isRunning())) return;
  await deps.effects.run([
    { kind: "update-location-profile", profile: profileForSession(session, now) },
  ]);
}
