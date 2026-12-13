import {
  type ControlInstallation,
  controlRegisteredServiceIds,
  type LeaseStore,
  leaseRules,
  type StoredLeaseRecord,
  TargetBusyError,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  type OpsOperation,
  type OpsResultFor,
  type OpsRole,
  RELEASE_ROOT_KINDS,
} from "@openmapx/core/ops";
import { childPhaseKinds } from "../../../packages/core/src/build-artifacts/lease-store";
import { leaseRecordSchema } from "../../../packages/core/src/ops/lease-records";

type LeaseOperation = Extract<
  OpsOperation,
  { kind: "lease.acquire" | "lease.read" | "lease.update" }
>;

/**
 * Data-manager's lease results stay strict. It can read a release lease: the
 * maintenance root it inspects in release mode, or a busy holder on acquire.
 * Every lease this release writes passes the strict schema, so only fields or
 * values a later release adds make such a read fail, and it fails closed.
 */
const sent = (lease: StoredLeaseRecord) => leaseRecordSchema.parse(lease);

/**
 * Leases data-manager holds through the agent. It changes only leases its own
 * executions own, and sees those and any lease on data-manager itself. The
 * same rules apply as to the agent's
 * leases: one admission path, children recorded before they start, release
 * only once everything has a known outcome.
 */
export async function runLeaseOperation(
  installation: ControlInstallation,
  store: LeaseStore,
  role: OpsRole,
  operation: LeaseOperation,
): Promise<OpsResultFor<LeaseOperation["kind"]>> {
  if (role !== "data-manager") throw new LeaseRefused();
  const owned = (lease: StoredLeaseRecord | undefined) =>
    lease && lease.owner.executor === role ? lease : undefined;
  const now = Date.now();
  if (operation.kind === "lease.acquire") {
    const registered = new Set(controlRegisteredServiceIds(installation));
    if (
      operation.owner.executor !== role ||
      operation.ownerKind === "release.apply" ||
      (RELEASE_ROOT_KINDS as readonly string[]).includes(operation.ownerKind) ||
      operation.targets.some((target) => !registered.has(target))
    )
      throw new LeaseRefused();
    try {
      const lease = await store.update((leases) => leaseRules.acquire(leases, operation, now));
      return { outcome: "acquired", lease: sent(lease) };
    } catch (error) {
      if (!(error instanceof TargetBusyError)) throw error;
      const { leaseId, owner, ownerKind, state } = error.holder;
      const holder = leaseRecordSchema
        .pick({ leaseId: true, owner: true, ownerKind: true, state: true })
        .safeParse({ leaseId, owner, ownerKind, state });
      // A newer or unreadable holder still fences the target. Refuse the
      // request as busy without inventing fields for the strict result.
      if (!holder.success) throw error;
      return {
        outcome: "busy",
        target: error.target,
        holder: holder.data,
      };
    }
  }
  if (operation.kind === "lease.read") {
    // Another holder's lease on data-manager is shown, never changed, so
    // data-manager can check the lease a hardlink plan's sender names.
    const lease = store.get(operation.leaseId);
    const shown = owned(lease) ?? (lease?.targets.includes("data-manager") ? lease : undefined);
    return { lease: shown ? sent(shown) : null };
  }
  const lease = await store.update((leases) => {
    const current = owned(leases.find((value) => value.leaseId === operation.leaseId));
    if (!current) {
      if (operation.action.action === "release" || operation.action.action === "cancel")
        return undefined;
      throw new LeaseRefused();
    }
    const action = operation.action;
    switch (action.action) {
      case "delegate": {
        // The store's rules check the edge itself; data-manager issues only
        // the agent's own operations, directly under its own execution.
        const child = action.child;
        if (
          child.parentKey !== null ||
          child.recipient !== "ops-agent" ||
          canonicalJson(child.parent) !== canonicalJson(current.owner) ||
          !(childPhaseKinds as Record<string, readonly string[]>)[child.phase]?.includes(
            child.kind,
          ) ||
          child.execution.deadlineAt > current.owner.deadlineAt
        )
          throw new LeaseRefused();
        return leaseRules.delegate(leases, { leaseId: current.leaseId, child }, now);
      }
      case "settle": {
        // Data-manager's children are the agent's own operations, which settle themselves.
        if (action.key !== null) throw new LeaseRefused();
        return leaseRules.settle(leases, { leaseId: current.leaseId, ...action });
      }
      case "cancel":
        return leaseRules.cancel(leases, { leaseId: current.leaseId, key: action.key });
      case "release":
        leaseRules.release(leases, { leaseId: current.leaseId });
        return undefined;
    }
  });
  return { lease: lease ? sent(lease) : null };
}

export class LeaseRefused extends Error {
  constructor() {
    super("Lease operation is not permitted");
  }
}
