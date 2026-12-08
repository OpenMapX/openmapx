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
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { runsInAgent } from "./agent-integrations";
import { dockerDaemonReachable } from "./docker";
import { log } from "./output";
import { repoPaths } from "./paths";

export class HostTargetsBusyError extends Error {}

type Outcome = "committed" | "contained" | "unknown";

/** A shell's exit code of 128 or more means the command was killed by a signal. */
function exitOutcome(code: number): Outcome {
  return code === 0 ? "committed" : code >= 128 ? "unknown" : "contained";
}

/** A process killed, timed out or cut off from the daemon did not report how
 * far it got, nor did a hardlink plan data-manager never answered for. */
function thrownOutcome(error: unknown): Outcome {
  const value = error as { signal?: unknown; timedOut?: unknown; isTerminated?: unknown };
  return value?.signal ||
    value?.timedOut === true ||
    value?.isTerminated === true ||
    error instanceof GenerationLinkUnknown
    ? "unknown"
    : "contained";
}

const heldLeases = new AsyncLocalStorage<{ leaseId: string; owner: ExecutionRef }>();
/** The lease the running host effect holds, for requests made under it. */
export function currentHostLease(): { leaseId: string; owner: ExecutionRef } | undefined {
  return heldLeases.getStore();
}

/**
 * Runs one host Docker effect that changes containers (stop, restart, compose
 * up or down, a backup that stops services) under a lease on its targets in
 * the agent's store, which the CLI writes under the store's lock. A held
 * target refuses it before the effect, naming the holder. An effect that
 * ended with a reported failure releases the lease with a failed result; one
 * killed by a signal, timed out, or cut off from the Docker daemon keeps it
 * held for `openmapx control resolve`, as does a CLI killed during the effect.
 */
export async function withHostTargets<T>(
  input: {
    kind: string;
    targets: readonly string[] | "all";
    budgetMs?: number;
    /** How the effect's result ended, for effects that report an exit code. */
    outcomeOf?: (result: T) => Outcome;
    /** Errors the effect raised after undoing its own work, such as a handled interruption. */
    contained?: (error: unknown) => boolean;
    /**
     * The known settlement of the root, from the effect's result (`undefined`
     * when it threw). When given, the root is settled with it and released
     * whatever the effect did.
     */
    settlementOf?: (owner: ExecutionRef, result: T | undefined) => LeaseSettlement;
  },
  run: () => Promise<T>,
): Promise<T> {
  // A fixed command the agent started runs under the lease the agent holds.
  if (runsInAgent() && process.env.OPENMAPX_CONTROL_EXECUTION) return run();
  const targets = input.targets === "all" ? await registeredServiceIds() : input.targets;
  const leases = agentStoreLeases(repoPaths().infraDir, "host-cli");
  const deadlineAt = Date.now() + (input.budgetMs ?? 2 * 3600_000);
  const body = { kind: input.kind, targets: [...new Set(targets)].sort() };
  const operationFingerprint = createHash("sha256").update(canonicalJson(body)).digest("hex");
  const owner: ExecutionRef = {
    executor: "host-cli",
    principal: "host-cli",
    executionId: randomUUID(),
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: input.kind, operationFingerprint, deadlineAt }),
  };
  let lease: Awaited<ReturnType<typeof leases.acquire>>;
  try {
    lease = await admitRootLease(leases, { owner, ownerKind: input.kind, targets: body.targets });
  } catch (error) {
    if (error instanceof TargetBusyError) throw new HostTargetsBusyError(error.message);
    throw error;
  }
  const finish = async (outcome: Outcome, handled = false) => {
    // A command that failed because the daemon went away may have run in part.
    if (outcome === "contained" && !handled && !(await dockerDaemonReachable()))
      outcome = "unknown";
    const known = outcome !== "unknown";
    await leases.settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: {
        identity: owner,
        outcome,
        publication: known ? "committed" : "unknown",
        terminalReceiptDigest: createHash("sha256")
          .update(canonicalJson({ kind: input.kind, outcome }))
          .digest("hex"),
      },
    });
    if (known) await leases.release({ leaseId: lease.leaseId });
    else
      log.err(
        `The outcome of ${input.kind} is unknown; its targets stay held. Check the containers, then run \`openmapx control resolve --op ${owner.operationKey} --as committed|failed\`.`,
      );
  };
  const { settlementOf } = input;
  if (settlementOf) {
    const settleWith = async (result: T | undefined) => {
      const settlement = settlementOf(owner, result);
      if (!knownSettlement(settlement)) throw Error("The host root's settlement must be known");
      await leases.settle({ leaseId: lease.leaseId, key: null, settlement });
      await leases.release({ leaseId: lease.leaseId });
    };
    let result: T;
    try {
      result = await heldLeases.run({ leaseId: lease.leaseId, owner }, run);
    } catch (error) {
      // The effect's own error is what the caller sees; a settlement that
      // also fails leaves the targets held for the operator.
      try {
        await settleWith(undefined);
      } catch {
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
    result = await heldLeases.run({ leaseId: lease.leaseId, owner }, run);
  } catch (error) {
    if (input.contained?.(error)) await finish("contained", true);
    else await finish(thrownOutcome(error));
    throw error;
  }
  await finish(input.outcomeOf ? input.outcomeOf(result) : "committed");
  return result;
}

/** Every registered service, for effects that may touch any container. */
export async function registeredServiceIds(): Promise<string[]> {
  const registry = new services.ServiceRegistry({ rootDir: repoPaths().root });
  await registry.load();
  return registry
    .list()
    .map((service) => service.manifest.id)
    .sort();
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
