import { controlOriginSchema } from "../ops/control-root-key";
import type { ExecutionRef, VerifiedParentExecution } from "../ops/execution-identity";
import { executionRefSchema } from "../ops/execution-ref";
import { leaseChildSchema } from "../ops/lease-records";
import { verifiedParentOrigins, verifiedParents } from "../ops/verified-parent-internal";
import type { DataManagerTransport } from "../services/data-manager/transport";
import { type InstallationState, targetSchema } from "./control-records";
import { verifyDataUpdatePrerequisites } from "./data-update";
import {
  assertControlExecutionForward,
  attestParentExecution,
  type ChildSettlement,
  type ExecutionHandle,
  inspectControlChildPublication,
  type LeaseChildRef,
  lookupControlChildPhase,
  retainedControlParent,
  verifyControlEffectSettlement,
} from "./execution-record";
import {
  admitRootLease,
  type ControlChildPhase,
  descendantsOf,
  knownSettlement,
  type LeaseBackend,
  leaseChildrenOf,
  leaseNodeForward,
  localLeases,
  requireLocalLeases,
  rootLeaseId,
  type StoredLeaseRecord,
  sameExecution,
  settledKnown,
} from "./lease-store";
import { installationState } from "./private-records";

export type ArtifactTargetLease = {
  readonly leaseId: string;
  readonly owner: ExecutionRef;
  readonly serviceIds: readonly string[];
  readonly mode: "owner";
};
export type BorrowedArtifactTargetLease = {
  readonly leaseId: string;
  readonly owner: ExecutionRef;
  readonly execution: ExecutionRef;
  readonly serviceIds: readonly string[];
  readonly mode: "borrowed";
};
export type TargetLeaseAuthority = ArtifactTargetLease | BorrowedArtifactTargetLease;

interface State {
  backend: LeaseBackend;
  installation: InstallationState;
  leaseId: string;
  node: string | null;
  owner: ExecutionRef;
  execution: ExecutionRef;
  serviceIds: readonly string[];
  authority?: ExecutionHandle;
  settlementOnly?: boolean;
  /** A remote lease is only read when asked; this remembers what was last seen. */
  seen?: StoredLeaseRecord;
  canceled?: boolean;
}
const handles = new WeakMap<object, State>();
/** Operation keys with an open root handle from `acquireArtifactTargetLease` in this process. */
const openRoots = new Set<string>();
function stateOf(lease: TargetLeaseAuthority): State {
  const state = handles.get(lease);
  if (!state || (lease.mode === "owner") !== (state.node === null))
    throw Error("Unverified or mixed target lease authority");
  return state;
}
function handleFor(state: State): TargetLeaseAuthority {
  const lease =
    state.node === null
      ? Object.freeze({
          leaseId: state.leaseId,
          owner: state.owner,
          serviceIds: Object.freeze([...state.serviceIds]),
          mode: "owner" as const,
        })
      : Object.freeze({
          leaseId: state.leaseId,
          owner: state.owner,
          execution: state.execution,
          serviceIds: Object.freeze([...state.serviceIds]),
          mode: "borrowed" as const,
        });
  handles.set(lease, state);
  return lease;
}
/** The current record of a lease the role can read without waiting, else the last one seen. */
function current(s: State): StoredLeaseRecord | undefined {
  const local = localLeases(s.backend);
  if (local) {
    const record = local.readSync(s.leaseId);
    s.seen = record;
    return record;
  }
  return s.seen;
}
async function fresh(s: State): Promise<StoredLeaseRecord | undefined> {
  s.seen = await s.backend.read(s.leaseId);
  return s.seen;
}

export async function acquireArtifactTargetLease(options: {
  serviceIds: readonly string[];
  owner: ExecutionHandle;
  signal?: AbortSignal;
  /** Where a Full Update reads its data children's terminals. */
  dataManager?: DataManagerTransport;
}): Promise<ArtifactTargetLease> {
  const authority = options.owner;
  if (authority.installation.fixedChildId)
    throw Error("Fixed children must borrow and cannot acquire a root");
  const serviceIds = targetSchema.parse(options.serviceIds);
  if (
    serviceIds.some((id) => !authority.serviceIds.includes(id)) ||
    Date.now() >= authority.execution.deadlineAt
  )
    throw Error("Target closure or execution deadline mismatch");
  if (authority.kind === "data.update")
    await verifyDataUpdatePrerequisites(options.owner, options.dataManager, options.signal);
  await assertControlExecutionForward(options.owner);
  options.signal?.throwIfAborted();
  // The store returns an existing lease to a repeated acquisition, so a lost
  // reply can be retried; a second root handle in this process is refused.
  const key = authority.execution.operationKey;
  if (openRoots.has(key))
    throw Error("Execution already acquired a root lease; reconcile its original identity");
  const record = await admitRootLease(
    authority.installation.leases,
    { owner: authority.execution, ownerKind: authority.kind, targets: serviceIds },
    options.signal,
  );
  openRoots.add(key);
  return handleFor({
    backend: authority.installation.leases,
    installation: authority.installation,
    leaseId: record.leaseId,
    node: null,
    owner: authority.execution,
    execution: authority.execution,
    serviceIds,
    authority: options.owner,
    seen: record,
  }) as ArtifactTargetLease;
}

/** The store row of a child, for a receiver that reads the store. No adoption or effect authority. */
export function inspectArtifactDelegation(options: {
  leaseChild: LeaseChildRef;
  installation: import("./control-records").ControlInstallation;
}) {
  const local = installationState(options.installation);
  const lease = requireLocalLeases(local.leases).readSync(options.leaseChild.leaseId),
    stored = lease?.children.find((child) => child.key === options.leaseChild.childKey);
  if (!lease || !stored) throw Error("Unanchored delegation");
  // A grant is acted on only in a shape this release writes.
  const grant = leaseChildSchema.parse(stored);
  return Object.freeze({
    leaseId: lease.leaseId,
    owner: executionRefSchema.parse(lease.owner),
    parent: grant.parent,
    execution: grant.execution,
    kind: grant.kind,
    serviceIds: Object.freeze([...grant.targets]),
    recipient: grant.recipient,
    phase: grant.phase,
    childKey: grant.key,
    origin: grant.origin,
    retained: grant.adopted,
  });
}

/** The parent that issued a delegation, for a recipient that reads the store. */
export function verifiedParentForArtifactDelegation(
  installation: import("./control-records").ControlInstallation,
  leaseChild: LeaseChildRef,
  execution: ExecutionRef,
): VerifiedParentExecution {
  const inspected = inspectArtifactDelegation({ leaseChild, installation });
  if (!sameExecution(inspected.execution, execution)) throw Error("Wrong delegated execution");
  const parent = Object.freeze(retainedControlParent(inspected.parent)) as VerifiedParentExecution;
  verifiedParents.add(parent);
  verifiedParentOrigins.set(parent, controlOriginSchema.parse(inspected.origin));
  return parent;
}
/** A fixed receiver supplies its own durable execution authority only after adoption. */
export function bindBorrowedControlExecution(
  lease: BorrowedArtifactTargetLease,
  authority: ExecutionHandle,
): void {
  const s = stateOf(lease);
  if (!sameExecution(authority.execution, lease.execution))
    throw Error("Borrower execution authority mismatch");
  s.authority = authority;
}

export async function settleArtifactTargetLeaseChild(
  lease: TargetLeaseAuthority,
  settlement: ChildSettlement,
): Promise<void> {
  const s = stateOf(lease);
  if (!sameExecution(settlement.identity, s.execution)) throw Error("Foreign settlement identity");
  s.seen = await s.backend.settle({ leaseId: s.leaseId, key: s.node, settlement });
}

/** Whether the lease is still in the store; releasing it removes it. */
export async function artifactTargetLeaseHeld(lease: TargetLeaseAuthority): Promise<boolean> {
  const s = stateOf(lease);
  return (await s.backend.read(s.leaseId)) !== undefined;
}
export async function releaseArtifactTargetLease(lease: ArtifactTargetLease): Promise<void> {
  const s = stateOf(lease);
  if (s.node !== null) throw Error("Borrower cannot release root");
  await s.backend.release({ leaseId: s.leaseId });
  s.seen = undefined;
}

export async function cancelArtifactTargetLease(
  lease: TargetLeaseAuthority,
): Promise<readonly ExecutionRef[]> {
  const s = stateOf(lease);
  s.canceled = true;
  const record = await s.backend.cancel({ leaseId: s.leaseId, key: s.node });
  s.seen = record;
  // These immutable attempted identities are the adapter's cancellation outbox.
  return Object.freeze(
    (record ? descendantsOf(record, s.node) : []).map((child) =>
      Object.freeze(executionRefSchema.parse(child.execution)),
    ),
  );
}

/** Observation/adoption of an old identity is not permission to start another forward effect. */
export async function assertArtifactTargetLeaseForward(lease: TargetLeaseAuthority): Promise<void> {
  const s = stateOf(lease);
  if (s.settlementOnly || s.canceled) throw Error("Recovered lease permits settlement only");
  if (s.authority) await assertControlExecutionForward(s.authority);
  const record = current(s);
  if (
    !record ||
    !leaseNodeForward(record, s.node, Date.now()) ||
    Date.now() >= s.execution.deadlineAt
  )
    throw Error("Target lease permits observation/settlement only");
}
export async function assertArtifactTargetLeaseExecution(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
): Promise<void> {
  if (!sameExecution(stateOf(lease).execution, execution))
    throw Error("Lifecycle lease execution mismatch");
  await assertArtifactTargetLeaseForward(lease);
}
/** Receipt-only evidence: the exact owner may record containment after cancellation. */
export function assertArtifactTargetLeaseReceiptOwner(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
): void {
  const s = stateOf(lease);
  if (!sameExecution(s.execution, execution)) throw Error("Receipt lease execution mismatch");
  const record = current(s);
  const node = record && (s.node === null ? record : record.children.find((c) => c.key === s.node));
  if (!node || node.state === "settled") throw Error("Receipt owner is already settled");
}
/** The owner that ran the effects; a lease restored for settlement never records them. */
export function assertArtifactTargetLeaseContainmentOwner(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
): void {
  assertArtifactTargetLeaseReceiptOwner(lease, execution);
  if (stateOf(lease).settlementOnly) throw Error("Recovered lease permits settlement only");
}
/** Drops the in-process handle. The lease, its children and every unknown fence remain. */
export function closeArtifactTargetLeaseHandle(lease: TargetLeaseAuthority): void {
  const s = handles.get(lease);
  if (!s || !handles.delete(lease)) throw Error("Unverified target lease handle");
  if (s.node === null && !s.settlementOnly) openRoots.delete(s.execution.operationKey);
}

function executionLeaseId(authority: ExecutionHandle): string {
  return rootLeaseId(authority.execution);
}
/** Reopen the original owned lease for cancellation and settlement only. */
export function restoreArtifactTargetLeaseForSettlement(
  authority: ExecutionHandle,
): ArtifactTargetLease {
  const a = authority;
  return handleFor({
    backend: a.installation.leases,
    installation: a.installation,
    leaseId: executionLeaseId(authority),
    node: null,
    owner: a.execution,
    execution: a.execution,
    serviceIds: a.serviceIds,
    authority,
    settlementOnly: true,
  }) as ArtifactTargetLease;
}
/** Settles the owner from recovery evidence and releases it when every child is known. */
export async function reconcileArtifactTargetLease(options: {
  leaseId: string;
  authority: ExecutionHandle;
}): Promise<"released" | "fenced"> {
  const owner = options.authority;
  const backend = owner.installation.leases;
  const lease = await backend.read(options.leaseId);
  if (!lease) return "released";
  if (!sameExecution(lease.owner, owner.execution)) throw Error("Foreign recovery execution");
  const evidence = await verifyControlEffectSettlement(
    owner.installation.installation,
    owner.execution,
  );
  if (!knownSettlement(evidence) || lease.children.some((child) => !settledKnown(child)))
    return "fenced";
  if (lease.state !== "settled")
    await backend.settle({ leaseId: lease.leaseId, key: null, settlement: evidence });
  await backend.release({ leaseId: lease.leaseId });
  return "released";
}
/** Image pulls hold no lease, but never run while their target is held. */
function childSettlementOf(
  record: StoredLeaseRecord | undefined,
  node: string | null,
  execution: ExecutionRef,
): ChildSettlement | null {
  if (!record) throw Error("Target lease is not held");
  const entries = leaseChildrenOf(record, node).filter((child) =>
    sameExecution(child.execution, execution),
  );
  const [child] = entries;
  if (entries.length !== 1 || !child) throw Error("Exact retained child grant required");
  return settledKnown(child) ? (child.settlement as ChildSettlement) : null;
}
/** The settlement of the exact child `execution` issued by this lease node, if it is known. */
export async function inspectArtifactTargetLeaseChildSettlement(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
): Promise<ChildSettlement | null> {
  const s = stateOf(lease);
  return childSettlementOf(await fresh(s), s.node, execution);
}
/** The same, for a role that reads the store itself. */
export function inspectLocalLeaseChildSettlement(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
): ChildSettlement | null {
  const s = stateOf(lease);
  requireLocalLeases(s.backend);
  return childSettlementOf(current(s), s.node, execution);
}
/**
 * Settles the child `execution` this lease node issued, from the answer its
 * recipient gave to this role over an authenticated route. A recorded
 * settlement never changes.
 */
export async function settleIssuedLeaseChild(
  lease: TargetLeaseAuthority,
  execution: ExecutionRef,
  evidence: Omit<ChildSettlement, "identity">,
): Promise<ChildSettlement> {
  const s = stateOf(lease);
  const record = await fresh(s);
  const child = record
    ? leaseChildrenOf(record, s.node).find((value) => sameExecution(value.execution, execution))
    : undefined;
  if (!record || !child) throw Error("Exact retained child grant required");
  if (child.settlement && child.state === "settled") {
    if (
      child.settlement.outcome !== evidence.outcome ||
      child.settlement.publication !== evidence.publication
    )
      throw Error("Original child settlement changed");
    return child.settlement as ChildSettlement;
  }
  const settlement: ChildSettlement = { identity: execution, ...evidence };
  s.seen = await s.backend.settle({ leaseId: s.leaseId, key: child.key, settlement });
  return settlement;
}
/** The delegation's root lease is still held by its owner. Observation only. */
export function assertArtifactDelegationRootHeld(
  installation: import("./control-records").ControlInstallation,
  leaseChild: LeaseChildRef,
): void {
  const local = installationState(installation),
    lease = localLeases(local.leases)?.readSync(leaseChild.leaseId);
  if (!lease || lease.state === "settled") throw Error("Original owner lease is no longer held");
}
const dispatchBrand = Symbol("fresh-control-child-dispatch");
export type FreshControlChildDispatch = Readonly<{ [dispatchBrand]: true }>;
const tickets = new WeakMap<
  FreshControlChildDispatch,
  {
    used: boolean;
    authority: ExecutionHandle;
    deadlineAt: number;
  }
>();
export async function issueControlChildPhase(
  authority: ExecutionHandle,
  input: {
    phase: ControlChildPhase;
    ordinal: number;
  },
) {
  const child = await lookupControlChildPhase(authority, input);
  if (!child) throw Error("Child phase is not bound");
  const before = await inspectControlChildPublication(authority, input);
  if (before.publication.state !== "unissued") throw Error("Attempted child requires observation");
  const delegation = await attestParentExecution(authority, child);
  const saved = await inspectControlChildPublication(authority, input);
  if (saved.publication.state !== "grant_prepared")
    throw Error("Child publication was not retained");
  const dispatchTicket = Object.freeze({ [dispatchBrand]: true as const });
  tickets.set(dispatchTicket, {
    used: false,
    authority,
    deadlineAt: child.execution.deadlineAt,
  });
  return {
    delegation,
    dispatchTicket,
  };
}
export async function consumeControlChildDispatch(
  ticket: FreshControlChildDispatch,
): Promise<void> {
  const saved = tickets.get(ticket);
  if (!saved || saved.used) throw Error("Missing or consumed child dispatch ticket");
  saved.used = true;
  await assertControlExecutionForward(saved.authority);
  if (Date.now() >= saved.deadlineAt) throw Error("Child dispatch deadline elapsed");
}
