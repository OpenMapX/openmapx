/**
 * `release.finish` and `release.revert`: the admin's way on from an open
 * update. Each launches one attempt of the candidate's release helper under
 * the operation's own root, a lease on every registered service, and ends
 * with the attempt's id. The root stays held until the agent's observer of
 * the attempt (`observeAgentReleaseAttempts`) knows its outcome; meanwhile
 * the agent admits nothing but recovery reads.
 */
import {
  type ControlInstallation,
  executionEffectStarted,
  reconcileArtifactTargetLease,
  restoreAdmittedControlExecution,
  retainControlEffectReceipt,
  verifyControlEffectSettlement,
} from "@openmapx/core/build-artifacts";
import {
  configurationReleasePlatformSchema,
  type ExecutionRef,
  executionRefSchema,
  type OpsOperation,
  type OpsResultFor,
  opsOperationSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { executionSettled } from "../../../packages/core/src/build-artifacts/execution-record";
import { type DockerRuntimeOptions, imagePullEnvironment, imagePullRunner } from "./docker-runtime";
import type { DockerCommandContext } from "./release-images";
import {
  type AgentReleaseObserverDeps,
  launchReleaseAttempt,
  ReleaseAttemptNotStarted,
  type ReleaseLauncherDeps,
} from "./release-launcher";
import { releaseRootNotes } from "./release-root-notes";
import { OpsExecutionFailure } from "./runtime";

const COMMAND_TIMEOUT_MS = 60_000;
/** Every image of a generation is pulled within this, together, and each pull on its own. */
export const RELEASE_RECOVERY_PULL_TIMEOUT_MS = 30 * 60_000;

type RecoveryOperation = Extract<OpsOperation, { kind: "release.finish" | "release.revert" }>;
type ExecFile = NonNullable<DockerRuntimeOptions["execFile"]>;

export interface ReleaseRecoveryDeps extends ReleaseLauncherDeps {
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(signal: AbortSignal): Promise<string[]>;
  /** The image reference of every service a retained generation enables. */
  generationImages(revisionId: string, signal: AbortSignal): Promise<string[]>;
  /** Whose credentials pull `reference`; required, so no pull falls back to the host's login. */
  imageNeed(reference: string): Promise<services.ImageNeed>;
  /** `docker image pull --platform` of one reference, bounded only by `signal` and the pull bound. */
  pullImage(
    reference: string,
    platform: string,
    signal: AbortSignal,
    need?: services.ImageNeed,
  ): Promise<void>;
}

/** {@link ReleaseRecoveryDeps.pullImage} over `execFile`: a slow registry gets the whole pull bound. */
export function hostImagePuller(
  execFile: ExecFile,
  infraDir = "",
): ReleaseRecoveryDeps["pullImage"] {
  return async (reference, platform, signal, need) => {
    await services.pullImage(reference, need?.credentials ?? "host", {
      infraDir,
      extensionId: need?.extensionId,
      env: imagePullEnvironment(),
      platform,
      signal,
      run: imagePullRunner({ execFile, signal, timeoutMs: () => RELEASE_RECOVERY_PULL_TIMEOUT_MS }),
    });
  };
}

/**
 * Whether a finish or revert root may still launch or run a helper: its
 * operation runs, no attempt under it is concluded yet, or what it did is not
 * known yet. A root whose children are all settled only awaits its data links
 * and its release; its lease keeps every service, so what the links conflict
 * with is refused by the lease store, and everything else is admitted.
 */
export function agentReleaseRootHeld(leases: {
  list(): readonly { ownerKind: string; children?: readonly { state: string }[] }[];
}): boolean {
  return leases
    .list()
    .some(
      (lease) =>
        (lease.ownerKind === "release.finish" || lease.ownerKind === "release.revert") &&
        (!lease.children?.length || lease.children.some((child) => child.state !== "settled")),
    );
}

/** The root effects and notes of finish and revert roots, over the agent's control records. */
export function controlReleaseRoots(
  installation: ControlInstallation,
): Pick<
  AgentReleaseObserverDeps,
  "rootEffect" | "settleRoot" | "releaseRoot" | "rootNotes" | "linkRootsTried"
> {
  const authority = (owner: unknown) =>
    restoreAdmittedControlExecution(installation, executionRefSchema.parse(owner));
  return {
    rootNotes: releaseRootNotes(installation),
    linkRootsTried: new Set(),
    async rootEffect(owner) {
      const handle = await authority(owner);
      const operation = opsOperationSchema.parse(handle.operation);
      if (operation.kind !== "release.finish" && operation.kind !== "release.revert")
        throw Error("Not a finish or revert root");
      let settlement: "none" | "unknown" | "known" = "none";
      if (await executionSettled(handle)) {
        const recorded = await verifyControlEffectSettlement(installation, handle.execution);
        settlement =
          recorded.outcome === "unknown" || recorded.publication === "unknown"
            ? "unknown"
            : "known";
      }
      return {
        updateId: operation.updateId,
        settlement,
        effectStarted: await executionEffectStarted(handle),
      };
    },
    async settleRoot(owner, receipt) {
      await retainControlEffectReceipt(
        await authority(owner),
        receipt.kind === "ops-result"
          ? { outcome: "committed", publication: "committed", receipt }
          : { outcome: "failed_without_effect", publication: "not_started", receipt },
      );
    },
    async releaseRoot(lease) {
      const settled = await reconcileArtifactTargetLease({
        leaseId: lease.leaseId,
        authority: await authority(lease.owner),
      });
      if (settled === "fenced")
        console.warn(
          "A release root keeps its lease: an outcome under it is unknown",
          lease.leaseId,
        );
    },
  };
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
  const present = (reference: string) =>
    deps
      .runDocker(["image", "inspect", "--format", "{{.Id}}", reference], command(context.signal))
      .then(
        (id) => /^sha256:[a-f0-9]{64}$/.test(id.trim()),
        () => false,
      );
  const missing: string[] = [];
  for (const reference of images) {
    if (!(await present(reference))) missing.push(reference);
    context.signal.throwIfAborted();
  }
  if (!missing.length) return;
  const refuse = (message: string): never => {
    context.emitLog("stderr", message);
    throw new OpsExecutionFailure("runtime", {});
  };
  let platform: string;
  try {
    platform = await releasePlatform(deps, context.signal);
  } catch (error) {
    context.signal.throwIfAborted();
    return refuse(
      `The host's platform could not be read, so no image was pulled and the update was left as it is: ${messageOf(error)}`,
    );
  }
  const pulls = AbortSignal.any([
    context.signal,
    AbortSignal.timeout(RELEASE_RECOVERY_PULL_TIMEOUT_MS),
  ]);
  for (const reference of missing) {
    context.emitLog("stdout", `Pulling ${reference}`);
    try {
      const need = await deps.imageNeed(reference);
      await services.ensureImages([need], {
        infraDir: deps.infraDir,
        env: imagePullEnvironment(),
        platform,
        signal: pulls,
        run: async (args) => {
          if (args[1] === "pull") {
            await deps.pullImage(reference, platform, pulls, need);
            return { exitCode: 0, stderr: "" };
          }
          return { exitCode: (await present(reference)) ? 0 : 1, stderr: "" };
        },
      });
    } catch (error) {
      context.signal.throwIfAborted();
      refuse(
        `The image ${reference} could not be pulled, so the update was left as it is: ${messageOf(error)}`,
      );
    }
    if (!(await present(reference))) {
      context.signal.throwIfAborted();
      refuse(
        `The image ${reference} is not on the host after its pull, so the update was left as it is`,
      );
    }
  }
}

/** The host's release platform, as Docker reports it. */
async function releasePlatform(deps: ReleaseRecoveryDeps, signal: AbortSignal): Promise<string> {
  const observed = (
    await deps.runDocker(["info", "--format", "{{.OSType}}/{{.Architecture}}"], command(signal))
  ).trim();
  return configurationReleasePlatformSchema.parse(
    observed === "linux/x86_64"
      ? "linux/amd64"
      : observed === "linux/aarch64"
        ? "linux/arm64"
        : observed,
  );
}

/**
 * Launches the finish or revert attempt of the open update the operation
 * names, under the operation's root, and returns its id. Refuses with
 * `busy` while a helper of that update runs, with `conflict` when it is not
 * the open update, and as needing recovery when the update records cannot be
 * read. A launch that wrote its attempt and started no helper ends that
 * attempt `unknown` so the update stays open; the observer then releases the root.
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
  let revertRequired: boolean;
  try {
    running = await deps.runningHelperAttempts(signal);
    helperRunning = services.releaseHelperRunning(deps.infraDir, operation.updateId, running);
    open = services.openReleaseUpdate(deps.infraDir, {
      helperRunning: (updateId) => services.releaseHelperRunning(deps.infraDir, updateId, running),
    });
    revertRequired =
      operation.kind === "release.finish" &&
      open?.update.updateId === operation.updateId &&
      services.releaseRevertRequired(deps.infraDir, operation.updateId, open.progress);
  } catch {
    signal.throwIfAborted();
    throw new OpsExecutionFailure("recovery_required", {});
  }
  if (helperRunning) throw new OpsExecutionFailure("busy", {});
  // The admin's route refuses an update that is not open with a readable
  // reason; this is the agent's own fence.
  if (!open || open.update.updateId !== operation.updateId || revertRequired)
    throw new OpsExecutionFailure("conflict", {});
  const { update } = open;
  const mode = operation.kind === "release.finish" ? "finish" : "revert";
  if (mode === "revert" && update.backupId === null) {
    context.emitLog(
      "stderr",
      "This update has no pre-update backup. Run openmapx update finish on the host.",
    );
    throw new OpsExecutionFailure("conflict", {});
  }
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
      outcome: "unknown",
      message: "The recovery helper could not start. The update remains open.",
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
