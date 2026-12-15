import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { canonicalJson } from "../ops/canonical-json";
import { opsBusyHolderMessage } from "../ops/contract";
import { type ExecutionRef, executionRefSchema } from "../ops/execution-ref";
import {
  LEASE_NODE_STATES,
  LEASE_RECIPIENTS,
  type LeaseChild,
  type LeaseRecipient,
  type LeaseRecord,
  type LeaseSettlement,
  leaseChildIntentSchema,
  leaseRecordSchema,
  leaseSettlementSchema,
  leaseStoreRecordSchema,
  leaseTargetsSchema,
  recognisedLeaseOrigin,
  type StoredExecutionRef,
  type StoredLeaseChild,
  type StoredLeaseRecord,
  type StoredLeaseSettlement,
  UNREADABLE_LEASE_STATE,
  unreadableLeaseRecordSchema,
} from "../ops/lease-records";
import { RELEASE_ROOT_KINDS } from "../ops/release-helper-records";
import { atomicWrite } from "../release-files";
import { assertOwnDirectory } from "../services/configuration-ownership";
import { type ContainerRunning, withRecoverableLock } from "../services/recoverable-lock";

/**
 * Target leases, in their own state directory, `infra/docker/state/leases`.
 * Every writer that changes containers or the data they serve claims its
 * targets here first: the host CLI, the agent and its helpers, and
 * data-manager, which mounts this directory and nothing else of the host's
 * state. Each opens the file itself; data-manager only through
 * {@link dataManagerLeaseBackend}.
 *
 * The file is replaced atomically under a recoverable lock, held only for the
 * read and write, never across a Docker effect. A lease names its owner and
 * the children recorded under it before they start. It is released only when
 * the owner and every child have a known outcome; an unknown outcome keeps it
 * until an operator resolves it with `openmapx control`.
 */
export const LEASE_STORE_FILE = "leases.json";
export const LEASE_STORE_LOCK = "leases.lock";
const MAX_LEASES = 256;

export type {
  LeaseChild,
  LeaseRecord,
  LeaseSettlement,
  StoredExecutionRef,
  StoredLeaseChild,
  StoredLeaseRecord,
  StoredLeaseSettlement,
};

/**
 * The store file; unknown fields at any level are kept when it is rewritten.
 * Each lease is read on its own (see {@link readStore}).
 */
const storeSchema = z.looseObject({
  version: z.literal(1),
  leases: z.array(z.unknown()).max(MAX_LEASES),
});

export class TargetBusyError extends Error {
  constructor(
    readonly target: string,
    readonly holder: Pick<StoredLeaseRecord, "leaseId" | "owner" | "ownerKind" | "state">,
  ) {
    super(
      opsBusyHolderMessage({
        target,
        executor: holder.owner.executor,
        operationKey: holder.owner.operationKey,
        ownerKind: holder.ownerKind,
        state: holder.state,
      }),
    );
  }
}

/** A settlement that lets its node's targets go: only these exact combinations, never a value this release does not know. */
export function knownSettlement(settlement: StoredLeaseSettlement | undefined): boolean {
  if (!settlement) return false;
  const { outcome, publication } = settlement;
  return (
    ((outcome === "committed" || outcome === "contained") &&
      (publication === "committed" || publication === "not_started")) ||
    (outcome === "failed_without_effect" && publication === "not_started")
  );
}

export function sameExecution(a: StoredExecutionRef, b: StoredExecutionRef): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export interface LeaseStore {
  readonly directory: string;
  /** Runs `change` on the current leases under the store lock and saves the result. */
  update<T>(change: (leases: StoredLeaseRecord[]) => T): Promise<T>;
  list(): StoredLeaseRecord[];
  get(leaseId: string): StoredLeaseRecord | undefined;
}

interface StoreFile {
  /** The fields of the store this release does not know, kept as read. */
  unknown: Record<string, unknown>;
  leases: StoredLeaseRecord[];
  /** The record as read, for each lease that stands in for one this release cannot read. */
  unreadable: WeakMap<StoredLeaseRecord, unknown>;
}

/**
 * A lease in a state this release does not know, standing in for a record it
 * cannot read: no rule holds, adopts, settles or releases it, and its targets
 * stay leased until the owner's deadline and beyond. Its owner never equals a
 * real execution's, so no acquire takes it for its own.
 */
function unreadableLease(raw: z.infer<typeof unreadableLeaseRecordSchema>): StoredLeaseRecord {
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0 && value.length <= 128 ? value : "unknown";
  const owner = raw.owner as Record<string, unknown>;
  return {
    leaseId: raw.leaseId,
    owner: {
      executor: text(owner.executor),
      principal: text(owner.principal),
      executionId: "",
      operationKey: text(owner.operationKey),
      operationFingerprint: "",
      fingerprint: "",
      deadlineAt: raw.owner.deadlineAt,
    },
    ownerKind: text((raw as Record<string, unknown>).ownerKind),
    targets: raw.targets,
    state: UNREADABLE_LEASE_STATE,
    children: [],
    createdAt: 0,
  } as StoredLeaseRecord;
}

/**
 * Reads the store. A lease record this release cannot read does not make the
 * store unreadable: while its id, targets and owner's deadline can be read,
 * it is kept fenced ({@link unreadableLease}) and written back as read. Only
 * a record without them fails the whole store.
 */
function readStore(path: string): StoreFile {
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > 8 * 1024 * 1024) throw new Error("Unsafe lease store file");
    text = readFileSync(fd, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { unknown: {}, leases: [], unreadable: new WeakMap() };
    if (code === "ELOOP") throw new Error("Unsafe lease store file");
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const { version: _version, leases: records, ...unknown } = storeSchema.parse(JSON.parse(text));
  const unreadable = new WeakMap<StoredLeaseRecord, unknown>();
  const leases = records.map((record) => {
    const parsed = leaseStoreRecordSchema.safeParse(record);
    if (parsed.success) return parsed.data;
    const lease = unreadableLease(unreadableLeaseRecordSchema.parse(record));
    unreadable.set(lease, record);
    return lease;
  });
  return { unknown, leases, unreadable };
}

export function openLeaseStore(options: {
  /** The lease directory, {@link leaseStoreDirectory}. */
  directory: string;
  purpose: string;
  containerRunning?: ContainerRunning;
}): LeaseStore {
  const file = join(options.directory, LEASE_STORE_FILE);
  const lock = join(options.directory, LEASE_STORE_LOCK);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    directory: options.directory,
    update<T>(change: (leases: StoredLeaseRecord[]) => T): Promise<T> {
      const run = queue.then(() => {
        mkdirSync(options.directory, { recursive: true, mode: 0o700 });
        // Another user, such as a CLI run with sudo, would leave a store the services cannot read.
        assertOwnDirectory(options.directory);
        return withRecoverableLock(
          lock,
          { purpose: options.purpose, containerRunning: options.containerRunning },
          () => {
            const { unknown, leases, unreadable } = readStore(file);
            const before = canonicalJson(leases);
            const result = change(leases);
            if (leases.length > MAX_LEASES) throw new Error("Lease store is full");
            if (canonicalJson(leases) !== before) {
              const records = leases.map((lease) =>
                unreadable.has(lease) ? unreadable.get(lease) : leaseStoreRecordSchema.parse(lease),
              );
              atomicWrite(
                file,
                `${JSON.stringify(storeSchema.parse({ ...unknown, version: 1, leases: records }), null, 2)}\n`,
              );
            }
            return result;
          },
        );
      });
      queue = run.catch(() => undefined);
      return run;
    },
    list: () => readStore(file).leases,
    get: (leaseId) => readStore(file).leases.find((lease) => lease.leaseId === leaseId),
  };
}

/** The lease directory on the host. Data-manager mounts it at {@link DATA_MANAGER_CONTAINER_LEASE_DIRECTORY}. */
export function leaseStoreDirectory(infraDir: string): string {
  return join(infraDir, "state", "leases");
}
export const DATA_MANAGER_CONTAINER_LEASE_DIRECTORY = "/var/lib/openmapx/leases";

/**
 * Latest owner deadline of any non-settled lease naming each target service. A
 * lease in a state, or with a child whose state, origin, phase or recipient,
 * this release does not recognise counts as leased even when settled, so such
 * a service is never judged.
 */
export function leasedUntilByService(leases: readonly StoredLeaseRecord[]): Map<string, string> {
  const latest = new Map<string, number>();
  const recognised = (child: StoredLeaseChild) =>
    LEASE_NODE_STATES.includes(child.state) &&
    recognisedLeaseOrigin(child) &&
    Object.hasOwn(childPhaseKinds, child.phase) &&
    (LEASE_RECIPIENTS as readonly string[]).includes(child.recipient);
  for (const lease of leases) {
    if (lease.state === "settled" && lease.children.every(recognised)) continue;
    for (const target of lease.targets) {
      const current = latest.get(target);
      if (current === undefined || lease.owner.deadlineAt > current) {
        latest.set(target, lease.owner.deadlineAt);
      }
    }
  }
  return new Map(
    [...latest.entries()].map(([target, deadlineAt]) => [
      target,
      new Date(deadlineAt).toISOString(),
    ]),
  );
}

/**
 * Drops a lease whose owner never recorded its attempt, so nothing ran under
 * it. A lease that already has children, or is in a state this release does
 * not know, is left for its owner.
 */
export async function abandonUnstartedLease(
  store: LeaseStore,
  leaseId: string,
  owner: ExecutionRef,
): Promise<void> {
  await store.update((leases) => {
    const index = leases.findIndex((lease) => lease.leaseId === leaseId);
    const lease = leases[index];
    if (
      lease &&
      LEASE_NODE_STATES.includes(lease.state) &&
      sameExecution(lease.owner, owner) &&
      lease.children.length === 0
    )
      leases.splice(index, 1);
  });
}

/** Whether the owner, or the child `key`, and every ancestor may still begin effects. */
export function leaseNodeForward(
  lease: StoredLeaseRecord,
  key: string | null,
  now: number,
): boolean {
  if (lease.state !== "held" || now >= lease.owner.deadlineAt) return false;
  while (key !== null) {
    const child = lease.children.find((entry) => entry.key === key);
    if (!child || child.state !== "held" || now >= child.execution.deadlineAt) return false;
    key = child.parentKey;
  }
  return true;
}

/** Children issued directly by the owner (`null`) or by the child `key`. */
export function leaseChildrenOf(lease: StoredLeaseRecord, key: string | null): StoredLeaseChild[] {
  return lease.children.filter((child) => child.parentKey === key);
}

/** The phases a child may run in, the kinds each admits, and the child keys they derive. */
export type ControlRecipient = LeaseRecipient;
export type ControlChildPhase =
  | "lifecycle"
  | "build"
  | "data-link"
  | "data-clean"
  | "data-workflow"
  | "data-finalization"
  | "stop-primary"
  | "stop-staging"
  | "restart-staging"
  | "promote-primary"
  | "recover-primary"
  | "proxy-stage"
  | "proxy-commit"
  | "proxy-restore"
  | "paired-pin-commit"
  | "configuration-fence"
  | "configuration-commit"
  | "maintenance-hardlinks"
  | "maintenance-recreate"
  | "maintenance-handoff"
  | "osm"
  | "transit"
  | "fonts"
  | "data-step"
  | "configuration-handoff"
  | "release-handoff"
  | "release-helper";
export const childPhaseKinds: Readonly<Record<ControlChildPhase, readonly string[]>> = {
  lifecycle: ["service.start"],
  build: ["service.build", "services.buildAll"],
  "data-link": ["data.link", "configuration.hardlinks.apply"],
  "data-clean": ["data.clean"],
  "data-finalization": ["data.update"],
  "data-workflow": [
    "data.update",
    "data.downloadOsm",
    "data.downloadFonts",
    "data.convertOverpass",
    "data.overtureSync",
    "data.overturePull",
    "data.overtureIngest",
    "data.overtureExtract",
    "data.overtureConflate",
    "data.searchIndexBuild",
    "data.notablePlacesBuild",
  ],
  "stop-primary": ["motis.primary.stop"],
  "stop-staging": ["motis.staging.stop"],
  "restart-staging": ["motis.staging.restart"],
  "promote-primary": ["motis.primary.promote"],
  "recover-primary": ["motis.primary.restart"],
  "proxy-stage": ["feedProxy.validateAndReload"],
  "proxy-commit": ["feedProxy.validateAndReload"],
  "proxy-restore": ["feedProxy.validateAndReload"],
  "paired-pin-commit": ["transitousLock.approve"],
  "configuration-fence": ["configuration-maintenance.prepare"],
  "configuration-commit": [
    "stack.render",
    "serviceSelection.apply",
    "serviceConfig.apply",
    "vault.apply",
  ],
  "maintenance-hardlinks": ["configuration.hardlinks.apply"],
  "maintenance-recreate": ["service.recreate"],
  "maintenance-handoff": ["configurationHandoff.prepare"],
  osm: ["download-osm"],
  transit: ["transit-sync"],
  fonts: ["download-fonts"],
  "data-step": [
    "download-osm",
    "download-fonts",
    "convert-overpass",
    "overture-sync",
    "overture-pull",
    "overture-ingest",
    "overture-extract",
    "overture-conflate",
    "search-index-build",
    "notable-places-build",
  ],
  "configuration-handoff": ["configuration-helper"],
  "release-handoff": ["release-helper"],
  "release-helper": ["release-helper"],
};
export function controlChildOperationKey(
  parentKey: string,
  phase: ControlChildPhase,
  ordinal: number,
): string {
  if (
    !/^opk1_[A-Za-z0-9_-]{16,64}$/.test(parentKey) ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0 ||
    ordinal > 63 ||
    !Object.hasOwn(childPhaseKinds, phase)
  )
    throw Error("Invalid fixed phase key");
  return `opk1_${createHash("sha256").update(`openmapx-control-child-v1\0${parentKey}\0${phase}\0${ordinal}`).digest("base64url").slice(0, 32)}`;
}
export type ControlChildReservation = {
  version: 1;
  phase: ControlChildPhase;
  ordinal: number;
  kind: string;
  recipient: ControlRecipient;
  serviceIds: readonly string[];
  execution: Pick<ExecutionRef, "executor" | "principal" | "executionId" | "operationKey">;
  operationFingerprint: string;
};
const address = z
  .strictObject({
    executor: executionRefSchema.shape.executor,
    principal: executionRefSchema.shape.principal,
    executionId: z.string(),
    operationKey: executionRefSchema.shape.operationKey,
  })
  .refine((v) =>
    v.executor === "ops-agent"
      ? /^job1_[A-Za-z0-9_-]{16,64}$/.test(v.executionId)
      : z.uuid().safeParse(v.executionId).success,
  );
export const controlChildReservationSchema: z.ZodType<ControlChildReservation> = z.lazy(() =>
  z.strictObject({
    version: z.literal(1),
    phase: z.enum(Object.keys(childPhaseKinds) as [ControlChildPhase, ...ControlChildPhase[]]),
    ordinal: z.number().int().min(0).max(63),
    kind: z.string().min(1).max(128),
    recipient: z.enum(LEASE_RECIPIENTS),
    serviceIds: z
      .array(z.string().regex(COMPONENT_ID_PATTERN))
      .min(1)
      .max(256)
      .refine((a) => a.every((v, i) => i === 0 || (a[i - 1] ?? v) < v)),
    execution: address,
    operationFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }),
);

/**
 * The lease calls every role makes, each on the store itself. Data-manager's
 * are limited to its own leases ({@link dataManagerLeaseBackend}).
 */
export interface LeaseBackend {
  acquire(input: {
    owner: ExecutionRef;
    ownerKind: string;
    targets: readonly string[];
  }): Promise<StoredLeaseRecord>;
  read(leaseId: string): Promise<StoredLeaseRecord | undefined>;
  delegate(input: {
    leaseId: string;
    child: Omit<LeaseChild, "state" | "adopted" | "settlement">;
  }): Promise<StoredLeaseRecord>;
  settle(input: {
    leaseId: string;
    key: string | null;
    settlement: LeaseSettlement;
  }): Promise<StoredLeaseRecord>;
  cancel(input: { leaseId: string; key: string | null }): Promise<StoredLeaseRecord | undefined>;
  release(input: { leaseId: string }): Promise<void>;
}
/** A role that reads the store itself also reads it without waiting and adopts children. */
export interface LocalLeaseBackend extends LeaseBackend {
  readSync(leaseId: string): StoredLeaseRecord | undefined;
  listSync(): StoredLeaseRecord[];
  adopt(input: {
    leaseId: string;
    key: string;
    execution: ExecutionRef;
  }): Promise<StoredLeaseRecord>;
}
/** The store-reading backend of a local role, or undefined for data-manager. */
export function localLeases(backend: LeaseBackend): LocalLeaseBackend | undefined {
  return "readSync" in backend ? (backend as LocalLeaseBackend) : undefined;
}
export function requireLocalLeases(backend: LeaseBackend): LocalLeaseBackend {
  const local = localLeases(backend);
  if (!local) throw Error("This role cannot read the lease store");
  return local;
}

const MAX_DESCENDANTS = 64;
function nodeOf(lease: StoredLeaseRecord, key: string | null) {
  if (key === null) return lease;
  const child = lease.children.find((entry) => entry.key === key);
  if (!child) throw Error("Missing retained child node");
  return child;
}
export function descendantsOf(lease: StoredLeaseRecord, key: string | null): StoredLeaseChild[] {
  if (key === null) return lease.children;
  const result: StoredLeaseChild[] = [];
  for (const child of lease.children) {
    let parent = child.parentKey;
    while (parent !== null) {
      if (parent === key) {
        result.push(child);
        break;
      }
      parent = lease.children.find((entry) => entry.key === parent)?.parentKey ?? null;
    }
  }
  return result;
}
/** Settled with a known settlement; a child whose origin this release cannot verify never is. */
export function settledKnown(node: {
  state: string;
  settlement?: StoredLeaseSettlement;
  origin?: unknown;
}): boolean {
  return (
    node.state === "settled" && knownSettlement(node.settlement) && recognisedLeaseOrigin(node)
  );
}

/**
 * Who issues under `parentKey`, and the kind it runs: that child, or the
 * lease's owner. A role this release does not know matches no edge.
 */
function issuerOf(lease: StoredLeaseRecord, parentKey: string | null) {
  if (parentKey === null)
    return {
      role: lease.owner.executor as ControlRecipient | "host-cli",
      kind: lease.ownerKind,
      parent: undefined,
    };
  const parent = lease.children.find((entry) => entry.key === parentKey);
  if (!parent) throw Error("Missing retained child node");
  return { role: parent.recipient as ControlRecipient, kind: parent.kind, parent };
}
/** The phase a child may issue under itself, if any; a grandchild issues none. */
export function furtherEdges(lease: StoredLeaseRecord, child: StoredLeaseChild): string[] {
  if (child.parentKey !== null) return [];
  return verifyFiniteControlEdge(
    lease.owner.executor as ControlRecipient | "host-cli",
    lease.ownerKind,
    child.phase as ControlChildPhase,
    child.recipient as ControlRecipient,
  );
}

/**
 * The id of the root lease `owner` holds. It is derived from the owner's key,
 * so the owner finds its lease in the store without a record of its own; one
 * key holds at most one root lease.
 */
export function rootLeaseId(owner: Pick<ExecutionRef, "operationKey">): string {
  const d = createHash("sha256")
    .update("openmapx-root-lease\0")
    .update(owner.operationKey)
    .digest("hex");
  return `${d.slice(0, 8)}-${d.slice(8, 12)}-4${d.slice(13, 16)}-8${d.slice(17, 20)}-${d.slice(20, 32)}`;
}

/** The lease rules, applied under the store lock by every writer; the edge grammar is checked here. */
export const leaseRules = {
  acquire(
    leases: StoredLeaseRecord[],
    input: Parameters<LeaseBackend["acquire"]>[0],
    now: number,
  ): StoredLeaseRecord {
    const existing = leases.find((lease) => sameExecution(lease.owner, input.owner));
    if (existing) {
      if (
        existing.ownerKind !== input.ownerKind ||
        canonicalJson(existing.targets) !== canonicalJson([...input.targets].sort())
      )
        throw Error("Execution already acquired a different root lease");
      return existing;
    }
    if (now >= input.owner.deadlineAt) throw Error("Target closure or execution deadline mismatch");
    // Another execution with the same key is a conflict, never a second lease.
    if (leases.some((lease) => lease.owner.operationKey === input.owner.operationKey))
      throw Error("Execution already acquired a root lease; reconcile its original identity");
    const targets = leaseTargetsSchema.parse([...new Set(input.targets)].sort());
    for (const target of targets) {
      const holder = leases.find((lease) => lease.targets.includes(target));
      if (holder) throw new TargetBusyError(target, holder);
    }
    const owner = executionRefSchema.parse(input.owner);
    const record: LeaseRecord = {
      leaseId: rootLeaseId(owner),
      owner,
      ownerKind: z.string().min(1).max(128).parse(input.ownerKind),
      targets,
      state: "held",
      children: [],
      createdAt: now,
    };
    leases.push(record);
    return record;
  },
  delegate(
    leases: StoredLeaseRecord[],
    input: Parameters<LeaseBackend["delegate"]>[0],
    now: number,
  ): StoredLeaseRecord {
    const child = leaseChildIntentSchema.parse(input.child);
    const lease = leases.find((value) => value.leaseId === input.leaseId);
    if (!lease) throw Error("Target lease is not held");
    const existing = lease.children.find((entry) => entry.key === child.key);
    if (existing) {
      if (!sameExecution(existing.execution, child.execution))
        throw Error("Attempted child cannot be replayed");
      return lease;
    }
    if (!leaseNodeForward(lease, child.parentKey, now) || now >= child.execution.deadlineAt)
      throw Error("Lease does not permit forward delegation");
    if (lease.children.length >= MAX_DESCENDANTS) throw Error("Child intent capacity exhausted");
    if (
      lease.children.some((entry) => entry.execution.operationKey === child.execution.operationKey)
    )
      throw Error("Attempted child cannot be replayed");
    const issuer = issuerOf(lease, child.parentKey);
    const scope = issuer.parent?.targets ?? lease.targets;
    if (child.targets.some((id) => !scope.includes(id))) throw Error("Widened target subset");
    if (issuer.parent && !furtherEdges(lease, issuer.parent).includes(child.phase))
      throw Error("Unauthorized descendant edge");
    verifyFiniteControlEdge(
      issuer.role,
      issuer.kind,
      child.phase as ControlChildPhase,
      child.recipient,
    );
    lease.children.push({ ...child, adopted: false, state: "held" });
    return lease;
  },
  adopt(
    leases: StoredLeaseRecord[],
    input: Parameters<LocalLeaseBackend["adopt"]>[0],
    now: number,
  ): StoredLeaseRecord {
    const lease = leases.find((value) => value.leaseId === input.leaseId);
    const child = lease?.children.find((value) => value.key === input.key);
    if (!lease || !child || !sameExecution(child.execution, input.execution))
      throw Error("Wrong peer principal, kind, key, fingerprint, or subset");
    if (!recognisedLeaseOrigin(child)) throw Error("The child's origin cannot be verified");
    if (!child.adopted) {
      if (
        child.state !== "held" ||
        !leaseNodeForward(lease, child.parentKey, now) ||
        now >= child.execution.deadlineAt
      )
        throw Error("Stale or canceled delegation");
      child.adopted = true;
    }
    return lease;
  },
  settle(
    leases: StoredLeaseRecord[],
    input: Parameters<LeaseBackend["settle"]>[0],
  ): StoredLeaseRecord {
    const settlement = leaseSettlementSchema.parse(input.settlement);
    const lease = leases.find((value) => value.leaseId === input.leaseId);
    if (!lease) throw Error("Target lease is not held");
    const node = nodeOf(lease, input.key);
    if (
      !sameExecution(
        settlement.identity,
        input.key === null ? lease.owner : (node as StoredLeaseChild).execution,
      )
    )
      throw Error("Foreign settlement identity");
    for (const child of leaseChildrenOf(lease, input.key))
      if (!settledKnown(child)) throw Error("Unsettled attempted child retains target fence");
    if (node.state === "settled") {
      if (canonicalJson(node.settlement) !== canonicalJson(settlement))
        throw Error("Original settlement changed");
      return lease;
    }
    // A state a later release wrote is left for that release to settle.
    if (!LEASE_NODE_STATES.includes(node.state)) throw Error("Lease node state is not known");
    node.settlement = settlement;
    node.state = knownSettlement(settlement) ? "settled" : "recovery_required";
    return lease;
  },
  cancel(
    leases: StoredLeaseRecord[],
    input: Parameters<LeaseBackend["cancel"]>[0],
  ): StoredLeaseRecord | undefined {
    const lease = leases.find((value) => value.leaseId === input.leaseId);
    if (!lease) return undefined;
    const node = nodeOf(lease, input.key);
    if (node.state === "held") node.state = "cancel_pending";
    return lease;
  },
  release(leases: StoredLeaseRecord[], input: Parameters<LeaseBackend["release"]>[0]): void {
    const index = leases.findIndex((value) => value.leaseId === input.leaseId);
    const lease = leases[index];
    if (!lease) return;
    if (!settledKnown(lease)) throw Error("Durable own-effect settlement is required");
    if (lease.children.some((child) => !settledKnown(child)))
      throw Error("Every attempted descendant must settle");
    leases.splice(index, 1);
  },
};

/** The lease backend of the host CLI, the agent and its helpers over the store. */
export function localLeaseBackend(
  store: LeaseStore,
  now: () => number = Date.now,
): LocalLeaseBackend {
  const get = (leaseId: string) => store.get(leaseId);
  return {
    acquire: (input) => store.update((leases) => leaseRules.acquire(leases, input, now())),
    read: async (leaseId) => get(leaseId),
    readSync: get,
    listSync: () => store.list(),
    delegate: (input) => store.update((leases) => leaseRules.delegate(leases, input, now())),
    adopt: (input) => store.update((leases) => leaseRules.adopt(leases, input, now())),
    settle: (input) => store.update((leases) => leaseRules.settle(leases, input)),
    cancel: (input) => store.update((leases) => leaseRules.cancel(leases, input)),
    release: (input) => store.update((leases) => leaseRules.release(leases, input)),
  };
}

export class LeaseRefused extends Error {
  constructor() {
    super("Lease operation is not permitted");
  }
}

/**
 * Data-manager's leases. It opens the same store as the host, with the limits
 * of its role: it takes leases only for its own executions, on the services
 * it is registered for, and never of a release or maintenance kind; it
 * changes only leases it owns, and sees those and any lease on data-manager
 * itself. It reads no other lease and adopts no child. Every lease it
 * returns passes the strict schema, so a record a later release wrote fails
 * closed.
 */
export function dataManagerLeaseBackend(
  store: LeaseStore,
  registeredTargets: () => Iterable<string>,
  now: () => number = Date.now,
): LeaseBackend {
  const role = "data-manager";
  const sent = (lease: StoredLeaseRecord) => leaseRecordSchema.parse(lease) as StoredLeaseRecord;
  const owned = (lease: StoredLeaseRecord | undefined) =>
    lease && lease.owner.executor === role ? lease : undefined;
  /** The caller's own lease, or undefined; `required` refuses anything else. */
  const change = <T>(
    leaseId: string,
    required: boolean,
    run: (leases: StoredLeaseRecord[], current: StoredLeaseRecord) => T,
  ) =>
    store.update((leases) => {
      const current = owned(leases.find((value) => value.leaseId === leaseId));
      if (current) return run(leases, current);
      if (required) throw new LeaseRefused();
      return undefined;
    });
  return {
    async acquire(input) {
      const registered = new Set(registeredTargets());
      if (
        input.owner.executor !== role ||
        input.ownerKind === "release.apply" ||
        (RELEASE_ROOT_KINDS as readonly string[]).includes(input.ownerKind) ||
        input.targets.some((target) => !registered.has(target))
      )
        throw new LeaseRefused();
      return sent(await store.update((leases) => leaseRules.acquire(leases, input, now())));
    },
    async read(leaseId) {
      // Another holder's lease on data-manager is shown, never changed, so
      // data-manager can check the lease a hardlink plan's sender names.
      const lease = store.get(leaseId);
      const shown = owned(lease) ?? (lease?.targets.includes(role) ? lease : undefined);
      return shown ? sent(shown) : undefined;
    },
    async delegate(input) {
      const child = input.child;
      const lease = await change(input.leaseId, true, (leases, current) => {
        // The store's rules check the edge itself; data-manager issues only
        // the agent's own operations, directly under its own execution.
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
        return leaseRules.delegate(leases, { leaseId: current.leaseId, child }, now());
      });
      return sent(lease as StoredLeaseRecord);
    },
    async settle(input) {
      // Data-manager's children are the agent's own operations, which settle themselves.
      if (input.key !== null) throw new LeaseRefused();
      const lease = await change(input.leaseId, true, (leases, current) =>
        leaseRules.settle(leases, { ...input, leaseId: current.leaseId }),
      );
      return sent(lease as StoredLeaseRecord);
    },
    async cancel(input) {
      const lease = await change(input.leaseId, false, (leases, current) =>
        leaseRules.cancel(leases, { leaseId: current.leaseId, key: input.key }),
      );
      return lease ? sent(lease) : undefined;
    },
    async release(input) {
      await change(input.leaseId, false, (leases, current) =>
        leaseRules.release(leases, { leaseId: current.leaseId }),
      );
    },
  };
}

export function verifyFiniteControlEdge(
  role: ControlRecipient | "host-cli",
  kind: string,
  phase: ControlChildPhase,
  recipient: ControlRecipient,
): string[] {
  if (phase === "release-handoff" || phase === "release-helper" || recipient === "release-helper") {
    if (
      role === "ops-agent" &&
      phase === "release-handoff" &&
      recipient === "ops-agent" &&
      (RELEASE_ROOT_KINDS as readonly string[]).includes(kind)
    )
      return ["release-helper"];
    if (
      role === "ops-agent" &&
      kind === "release-helper" &&
      phase === "release-helper" &&
      recipient === "release-helper"
    )
      return [];
    throw Error("Unauthorized finite control edge");
  }
  if (role === "data-manager") {
    if (kind === "catalog.validate") {
      if (
        recipient !== "ops-agent" ||
        !["stop-staging", "restart-staging", "proxy-stage", "proxy-restore"].includes(phase)
      )
        throw Error("Unauthorized catalog validation child edge");
      return [];
    }
    if (
      !["transit-sync", "catalog.activate", "transit-maintenance"].includes(kind) ||
      recipient !== "ops-agent" ||
      ![
        "stop-primary",
        "stop-staging",
        "restart-staging",
        "promote-primary",
        "recover-primary",
        "proxy-stage",
        "proxy-commit",
        "proxy-restore",
        "paired-pin-commit",
      ].includes(phase) ||
      (phase === "paired-pin-commit" && kind !== "catalog.activate")
    )
      throw Error("Unauthorized data-manager child edge");
    return [];
  }
  if (
    role === "ops-agent" &&
    recipient === "fixed-cli" &&
    ["lifecycle", "build", "data-link", "data-clean", "data-finalization"].includes(phase) &&
    childPhaseKinds[phase].includes(kind)
  )
    return [];
  if (
    role === "ops-agent" &&
    recipient === "configuration-helper" &&
    phase === "configuration-handoff" &&
    kind === "configurationHandoff.prepare"
  )
    return [];
  if (role === "ops-agent" && kind === "configurationMaintenance.prepare") {
    if (recipient === "data-manager" && phase === "configuration-fence") return [];
    if (
      recipient === "ops-agent" &&
      [
        "configuration-commit",
        "maintenance-hardlinks",
        "maintenance-recreate",
        "maintenance-handoff",
      ].includes(phase)
    )
      return phase === "maintenance-handoff" ? ["configuration-handoff"] : [];
  }
  throw Error("Unauthorized finite control edge");
}

/**
 * Acquires the root lease of `owner`, or returns the one it already holds. A
 * holder that is finishing gets five seconds to release, within the deadline;
 * after that a held target refuses with the holder named.
 */
export async function admitRootLease(
  backend: Pick<LeaseBackend, "acquire">,
  input: Parameters<LeaseBackend["acquire"]>[0],
  signal?: AbortSignal,
): Promise<StoredLeaseRecord> {
  const until = Math.min(Date.now() + 5000, input.owner.deadlineAt);
  for (;;) {
    try {
      return await backend.acquire(input);
    } catch (error) {
      if (!(error instanceof TargetBusyError) || Date.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
      signal?.throwIfAborted();
    }
  }
}
