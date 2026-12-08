/**
 * `release.finish` and `release.revert`: the admin's way on from an open
 * update. Each launches one attempt of the candidate's release helper under
 * the operation's own root, a lease on every registered service, and ends
 * with the attempt's id. The root stays held until the agent's observer of
 * the attempt (`observeAgentReleaseAttempts`) knows its outcome; meanwhile
 * the agent admits nothing but recovery reads.
 */
import type { ExecutionRef, OpsOperation, OpsResultFor } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { DockerCommandContext } from "./release-images";
import {
  launchReleaseAttempt,
  ReleaseAttemptNotStarted,
  type ReleaseLauncherDeps,
} from "./release-launcher";
import { OpsExecutionFailure } from "./runtime";

const COMMAND_TIMEOUT_MS = 60_000;
/** Every image of a generation is pulled within this, together. */
const PULL_TIMEOUT_MS = 30 * 60_000;

type RecoveryOperation = Extract<OpsOperation, { kind: "release.finish" | "release.revert" }>;

export interface ReleaseRecoveryDeps extends ReleaseLauncherDeps {
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(signal: AbortSignal): Promise<string[]>;
  /** The image reference of every service a retained generation enables. */
  generationImages(revisionId: string, signal: AbortSignal): Promise<string[]>;
}

/** Whether a finish or revert root is held: an attempt the agent launched has no known outcome yet. */
export function agentReleaseRootHeld(leases: {
  list(): readonly { ownerKind: string }[];
}): boolean {
  return leases
    .list()
    .some((lease) => lease.ownerKind === "release.finish" || lease.ownerKind === "release.revert");
}

function command(signal: AbortSignal, timeoutMs = COMMAND_TIMEOUT_MS): DockerCommandContext {
  return { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), emitLog: () => {} };
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message.slice(0, 512) : String(error);
}

/**
 * Pulls every image of the generation the attempt recreates services from
 * that is not on the host, since the helper never pulls. A generation that
 * is no longer retained pulls nothing: the helper refuses it with its own
 * readable reason. A failed pull refuses the launch, with the reason in the
 * operation's log.
 */
async function pullMissingImages(
  deps: ReleaseRecoveryDeps,
  revisionId: string,
  context: { signal: AbortSignal; emitLog(stream: "stdout" | "stderr", message: string): void },
): Promise<void> {
  let images: string[];
  try {
    images = await deps.generationImages(revisionId, context.signal);
  } catch (error) {
    context.signal.throwIfAborted();
    console.warn("The generation's images could not be listed", revisionId, error);
    return;
  }
  const missing: string[] = [];
  for (const reference of images) {
    try {
      await deps.runDocker(
        ["image", "inspect", "--format", "{{.Id}}", reference],
        command(context.signal),
      );
    } catch {
      context.signal.throwIfAborted();
      missing.push(reference);
    }
  }
  const pulls = AbortSignal.any([context.signal, AbortSignal.timeout(PULL_TIMEOUT_MS)]);
  for (const reference of missing) {
    context.emitLog("stdout", `Pulling ${reference}`);
    try {
      await deps.runDocker(["image", "pull", reference], {
        signal: pulls,
        emitLog: context.emitLog,
      });
    } catch (error) {
      context.signal.throwIfAborted();
      context.emitLog(
        "stderr",
        `The image ${reference} could not be pulled, so the update was left as it is: ${messageOf(error)}`,
      );
      throw new OpsExecutionFailure("runtime", {});
    }
  }
}

/**
 * Launches the finish or revert attempt of the open update the operation
 * names, under the operation's root, and returns its id. Refuses with
 * `busy` while a helper of that update runs, with `conflict` when it is not
 * the open update, and as needing recovery when the update records cannot be
 * read. A launch that wrote its attempt and started no helper ends that
 * attempt `contained`; the observer then releases the root.
 */
export async function startReleaseRecovery(
  deps: ReleaseRecoveryDeps,
  operation: RecoveryOperation,
  context: {
    execution: ExecutionRef;
    lease: { leaseId: string; serviceIds: readonly string[] };
    signal: AbortSignal;
    emitLog(stream: "stdout" | "stderr", message: string): void;
    /** Records that the root's effect begins; runs immediately before the attempt is written. */
    beginEffect(): Promise<void>;
  },
): Promise<OpsResultFor<RecoveryOperation["kind"]>> {
  const { signal } = context;
  let running: string[];
  let open: ReturnType<typeof services.openReleaseUpdate>;
  let helperRunning: boolean;
  try {
    running = await deps.runningHelperAttempts(signal);
    helperRunning = services.releaseHelperRunning(deps.infraDir, operation.updateId, running);
    open = services.openReleaseUpdate(deps.infraDir, {
      helperRunning: (updateId) => services.releaseHelperRunning(deps.infraDir, updateId, running),
    });
  } catch {
    signal.throwIfAborted();
    throw new OpsExecutionFailure("recovery_required", {});
  }
  if (helperRunning) throw new OpsExecutionFailure("busy", {});
  // The admin's route refuses an update that is not open with a readable
  // reason; this is the agent's own fence.
  if (!open || open.update.updateId !== operation.updateId)
    throw new OpsExecutionFailure("conflict", {});
  const { update } = open;
  const mode = operation.kind === "release.finish" ? "finish" : "revert";
  const generation =
    mode === "revert" ? update.from.revisionId : (open.progress?.committedRevisionId ?? null);
  if (generation !== null) await pullMissingImages(deps, generation, context);
  try {
    const launched = await launchReleaseAttempt(deps, {
      update,
      mode,
      root: {
        leaseId: context.lease.leaseId,
        owner: context.execution,
        ownerKind: operation.kind,
        targets: context.lease.serviceIds,
        step: null,
      },
      cancelled: () => false,
      signal,
      beforeRecords: context.beginEffect,
    });
    return { attemptId: launched.attemptId };
  } catch (error) {
    if (!(error instanceof ReleaseAttemptNotStarted)) throw error;
    services.writeLauncherOutcome(deps.infraDir, {
      updateId: update.updateId,
      attemptId: error.attempt.attemptId,
      outcome: "contained",
      message: "The release helper could not be started; nothing was changed",
    });
    return { attemptId: error.attempt.attemptId };
  }
}

/**
 * `docker compose config --images` for a retained generation's compose file,
 * deduplicated. Throws when the generation is not retained or Compose fails.
 */
export async function hostGenerationImages(
  runCompose: (args: readonly string[], signal: AbortSignal) => Promise<string>,
  infraDir: string,
  revisionId: string,
  signal: AbortSignal,
): Promise<string[]> {
  const composePath = services.configurationGenerationComposeFile(infraDir, revisionId);
  const listed = await runCompose(
    [...services.stackComposeArgs({ infraDir, composePath }), "config", "--images"],
    signal,
  );
  return [
    ...new Set(
      listed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}
