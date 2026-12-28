import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  admitRootLease,
  agentStoreLeases,
  GenerationLinkUnknown,
  knownSettlement,
  type LeaseSettlement,
  TargetBusyError,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
  executionRefSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { dockerDaemonReachable } from "./docker";
import { log } from "./output";
import { repoPaths } from "./paths";

/** A target is held by another lease, which `holder` names. */
export class HostTargetsBusyError extends Error {
  constructor(
    message: string,
    readonly holder?: TargetBusyError["holder"],
  ) {
    super(message);
    this.name = "HostTargetsBusyError";
  }
}

type Outcome = "committed" | "contained" | "unknown";

/** A shell's exit code of 128 or more means the command was killed by a signal. */
function exitOutcome(code: number): Outcome {
  return code === 0 ? "committed" : code >= 128 ? "unknown" : "contained";
}

/** A process killed, timed out or cut off from the daemon did not report how
 * far it got, nor did a hardlink plan data-manager never answered for. */
export function hostEffectUnreported(error: unknown): boolean {
  const value = error as {
    exitCode?: number;
    signal?: unknown;
    timedOut?: unknown;
    isTerminated?: unknown;
    interrupted?: boolean;
  };
  return (
    (typeof value?.exitCode === "number" && exitOutcome(value.exitCode) === "unknown") ||
    Boolean(value?.signal) ||
    value?.timedOut === true ||
    value?.isTerminated === true ||
    value?.interrupted === true ||
    error instanceof GenerationLinkUnknown
  );
}

/** A host root's owner on `targets`, with its deadline `budgetMs` from now. */
function hostRoot(
  kind: string,
  targets: readonly string[],
  budgetMs: number,
  releaseUpdateId?: string,
): { owner: ExecutionRef; targets: string[] } {
  const deadlineAt = Date.now() + budgetMs;
  const body = {
    kind,
    targets: [...new Set(targets)].sort(),
    ...(releaseUpdateId ? { releaseUpdateId } : {}),
  };
  const operationFingerprint = createHash("sha256").update(canonicalJson(body)).digest("hex");
  return {
    owner: {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint,
      deadlineAt,
      fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
    },
    targets: body.targets,
  };
}

/**
 * Settles a host root by how its effect ended: a known outcome releases its
 * targets, an unknown one keeps them held for `openmapx control resolve`.
 */
async function settleHostRoot(
  leases: ReturnType<typeof agentStoreLeases>,
  leaseId: string,
  owner: ExecutionRef,
  kind: string,
  outcome: Outcome,
  handled = false,
): Promise<void> {
  // A command that failed because the daemon went away may have run in part.
  if (outcome === "contained" && !handled && !(await dockerDaemonReachable())) outcome = "unknown";
  const known = outcome !== "unknown";
  await leases.settle({
    leaseId,
    key: null,
    settlement: {
      identity: owner,
      outcome,
      publication: known ? "committed" : "unknown",
      terminalReceiptDigest: createHash("sha256")
        .update(canonicalJson({ kind, outcome }))
        .digest("hex"),
    },
  });
  if (known) await leases.release({ leaseId });
  else
    log.err(
      `The outcome of ${kind} is unknown; its targets stay held. Check the containers, then run \`openmapx control resolve --op ${owner.operationKey} --as committed|failed\`.`,
    );
}

const guidedSettlementFailures = new WeakSet<object>();

/**
 * Marks an error a `settlementOf` throws after it told the operator how to
 * recover, so that {@link withHostTargets} adds no `control resolve` advice
 * of its own. Returns `error`.
 */
export function guidedSettlementFailure<E>(error: E): E {
  if (typeof error === "object" && error !== null) guidedSettlementFailures.add(error);
  return error;
}

const heldLeases = new AsyncLocalStorage<{
  leaseId: string;
  owner: ExecutionRef;
  targets: readonly string[];
}>();
/** The lease the running host effect holds, for requests made under it. */
export function currentHostLease():
  | { leaseId: string; owner: ExecutionRef; targets: readonly string[] }
  | undefined {
  return heldLeases.getStore();
}

/**
 * Runs one host Docker effect that changes containers (stop, restart, compose
 * up or down, a backup that stops services) under a lease on its targets in
 * the lease store, which the CLI writes under the store's lock. A held
 * target refuses it before the effect, naming the holder. An effect that
 * ended with a reported failure releases the lease with a failed result; one
 * killed by a signal, timed out, or cut off from the Docker daemon keeps it
 * held for `openmapx control resolve`, as does a CLI killed during the effect.
 */
export async function withHostTargets<T>(
  input: {
    kind: string;
    /** Fresh init may target a different directory from the invoking checkout. */
    infraDir?: string;
    targets: readonly string[] | "all";
    budgetMs?: number;
    /** Bind data-link admission to this update across attempts with different leases. */
    releaseUpdateId?: string;
    /** How the effect's result ended, for effects that report an exit code. */
    outcomeOf?: (result: T) => Outcome;
    /** Errors the effect raised after undoing its own work, such as a handled interruption. */
    contained?: (error: unknown) => boolean;
    /**
     * The known settlement of the root, from the effect's result (`undefined`
     * when it threw). Complete any durable cleanup before returning the
     * settlement. A failure here leaves the lease held for recovery; throw it
     * through {@link guidedSettlementFailure} once the operator was told how.
     */
    settlementOf?: (
      owner: ExecutionRef,
      result: T | undefined,
    ) => LeaseSettlement | Promise<LeaseSettlement>;
  },
  run: () => Promise<T>,
): Promise<T> {
  const targets = input.targets === "all" ? await allServiceIds() : input.targets;
  const leases = agentStoreLeases(input.infraDir ?? repoPaths().infraDir, "host-cli");
  const root = hostRoot(input.kind, targets, input.budgetMs ?? 2 * 3600_000, input.releaseUpdateId);
  const { owner } = root;
  let lease: Awaited<ReturnType<typeof leases.acquire>>;
  try {
    lease = await admitRootLease(leases, {
      owner,
      ownerKind: input.kind,
      targets: root.targets,
    });
  } catch (error) {
    if (error instanceof TargetBusyError)
      throw new HostTargetsBusyError(error.message, error.holder);
    throw error;
  }
  const finish = (outcome: Outcome, handled = false) =>
    settleHostRoot(leases, lease.leaseId, owner, input.kind, outcome, handled);
  const { settlementOf } = input;
  if (settlementOf) {
    const settleWith = async (result: T | undefined) => {
      const settlement = await settlementOf(owner, result);
      if (!knownSettlement(settlement)) throw Error("The host root's settlement must be known");
      await leases.settle({ leaseId: lease.leaseId, key: null, settlement });
      await leases.release({ leaseId: lease.leaseId });
    };
    let result: T;
    try {
      result = await heldLeases.run({ leaseId: lease.leaseId, owner, targets: root.targets }, run);
    } catch (error) {
      // The effect's own error is what the caller sees; a settlement that
      // also fails leaves the targets held for the operator.
      try {
        await settleWith(undefined);
      } catch (settleError) {
        const guided =
          typeof settleError === "object" &&
          settleError !== null &&
          guidedSettlementFailures.has(settleError);
        if (!guided)
          log.err(
            `The targets of ${input.kind} stay held. Check the containers, then run \`openmapx control resolve --op ${owner.operationKey} --as committed|failed\`.`,
          );
      }
      throw error;
    }
    await settleWith(result);
    return result;
  }
  let result: T;
  try {
    result = await heldLeases.run({ leaseId: lease.leaseId, owner, targets: root.targets }, run);
  } catch (error) {
    if (input.contained?.(error)) await finish("contained", true);
    else await finish(hostEffectUnreported(error) ? "unknown" : "contained");
    throw error;
  }
  await finish(input.outcomeOf ? input.outcomeOf(result) : "committed");
  return result;
}

export const SERVICE_LEASE_BUDGET_MS = 2 * 3600_000;
export const SERVICE_LEASE_WAIT_MS = 10 * 60_000;

/**
 * A backup holds the backup-store lock and leases one service at a time
 * while it stops, archives and starts that service. The CLI waits here
 * up to ten minutes for each service; a restore or revert holds its leases
 * first and then waits up to a minute for the store lock. The two orders are
 * opposite, but both waits are bounded and fail as busy, so neither deadlocks:
 * a restore that starts while a create waits fails busy naming the store lock,
 * and the create then proceeds.
 *
 * Settles like {@link withHostTargets}: an effect killed, timed out, marked
 * terminated or cut off from the Docker daemon keeps the lease held with an
 * unknown outcome; any other error releases it.
 */
export async function withServiceLease<T>(
  input: {
    kind: "backup.create";
    serviceId: string;
    budgetMs?: number;
    waitMs?: number;
    pollMs?: number;
    /** Stops the wait for a busy target. */
    signal?: AbortSignal;
    /** Errors the effect raised after undoing its own work, such as a handled interruption. */
    contained?: (error: unknown) => boolean;
  },
  run: () => Promise<T>,
): Promise<T> {
  const leases = agentStoreLeases(repoPaths().infraDir, "host-cli");
  const waitUntil = Date.now() + (input.waitMs ?? SERVICE_LEASE_WAIT_MS);
  const pollMs = input.pollMs ?? 5_000;
  let lease: Awaited<ReturnType<typeof leases.acquire>>;
  let owner: ExecutionRef;
  let waitReported = false;
  for (;;) {
    input.signal?.throwIfAborted();
    const root = hostRoot(input.kind, [input.serviceId], input.budgetMs ?? SERVICE_LEASE_BUDGET_MS);
    owner = root.owner;
    try {
      lease = await leases.acquire({ owner, ownerKind: input.kind, targets: root.targets });
      break;
    } catch (error) {
      if (!(error instanceof TargetBusyError)) throw error;
      if (Date.now() + pollMs > waitUntil)
        throw new HostTargetsBusyError(error.message, error.holder);
      if (!waitReported) {
        waitReported = true;
        log.info(`Waiting for ${input.serviceId}: ${error.message}`);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, pollMs);
        input.signal?.addEventListener("abort", done, { once: true });
      });
    }
  }
  const held = { leaseId: lease.leaseId, owner, targets: [input.serviceId] };
  let result: T;
  try {
    result = await heldLeases.run(held, run);
  } catch (error) {
    if (input.contained?.(error))
      await settleHostRoot(leases, held.leaseId, owner, input.kind, "contained", true);
    else
      await settleHostRoot(
        leases,
        held.leaseId,
        owner,
        input.kind,
        hostEffectUnreported(error) ? "unknown" : "contained",
      );
    throw error;
  }
  await settleHostRoot(leases, held.leaseId, owner, input.kind, "committed");
  return result;
}

/** The backup-store lock excludes the original writer. Keep its target fenced
 * through the restart and its verification, including if recovery itself dies. */
export async function recoverServiceLease(
  infraDir: string,
  leaseId: string,
  serviceId: string,
  recover: () => Promise<void>,
) {
  const leases = agentStoreLeases(infraDir, "host-cli");
  const lease = await leases.read(leaseId);
  // A normal release or explicit operator resolution ends this backup's authority.
  if (!lease) return;
  if (
    lease.ownerKind !== "backup.create" ||
    lease.owner.executor !== "host-cli" ||
    lease.targets.length !== 1 ||
    lease.targets[0] !== serviceId ||
    lease.children.length !== 0 ||
    !["held", "recovery_required", "settled"].includes(lease.state)
  )
    throw Error("Unexpected backup service lease");
  if (lease.state === "settled") return leases.release({ leaseId });
  const owner = executionRefSchema.parse(lease.owner);
  await heldLeases.run({ leaseId, owner, targets: lease.targets }, recover);
  await settleHostRoot(leases, leaseId, owner, lease.ownerKind, "contained", true);
}

async function loadedRegistry() {
  const registry = new services.ServiceRegistry({ rootDir: repoPaths().root });
  await registry.load();
  return registry;
}

/** Every registered service, for effects that may touch any container. */
export async function registeredServiceIds(): Promise<string[]> {
  return (await loadedRegistry())
    .list()
    .map((service) => service.manifest.id)
    .sort();
}

/** Every installed service: also those this release cannot run, whose data stays and can be restored. */
async function allServiceIds(): Promise<string[]> {
  const registry = await loadedRegistry();
  return [
    ...registry.list().map((service) => service.manifest.id),
    ...registry.retiredServiceIds(),
  ];
}

/**
 * A host command's Docker effect under a lease; a held target exits 1 with the
 * holder named. With `holdOnFailure`, any non-zero exit leaves its outcome
 * unknown, so the targets stay held for `openmapx control resolve`. A throw is
 * still settled by its error (usually contained, which releases the targets), so
 * an effect that has changed something it cannot undo catches what follows and
 * returns non-zero instead.
 */
export async function leasedHostEffect(
  kind: string,
  targets: readonly string[] | "all",
  run: () => Promise<number>,
  options: { holdOnFailure?: boolean } = {},
): Promise<number> {
  const outcomeOf = options.holdOnFailure
    ? (code: number): Outcome => (code === 0 ? "committed" : "unknown")
    : exitOutcome;
  try {
    return await withHostTargets({ kind, targets, outcomeOf }, run);
  } catch (error) {
    if (!(error instanceof HostTargetsBusyError)) throw error;
    log.err(error.message);
    return 1;
  }
}
