/**
 * The admin jobs that end an open update: `system.update` with operation
 * `finish`, and `system.revert`. Each asks the agent to launch the attempt,
 * keeps the attempt's id in its checkpoint, and reads the outcome from
 * `release.status`. The attempt replaces the API; the API that starts
 * afterwards runs the job again, which then only polls.
 */
import { setTimeout as sleepFor } from "node:timers/promises";
import { RELEASE_MAINTENANCE_BUDGET_MS, type ReleaseOutcome } from "@openmapx/core/ops";
import { z } from "zod";
import { AdminJobFailure } from "./admin-job-failure";
import { executeAdminJobOperation } from "./admin-job-ops";
import type { JobContext } from "./job-runner";
import { type ReleaseStatus, readReleaseStatus } from "./release-status";
import { releaseOutcomeBanner } from "./update-banners";

const RELEASE_ATTEMPT_POLL_MS = 5_000;
/** How long after the attempt root's deadline the job still waits for the agent's outcome. */
const RELEASE_POLL_GRACE_MS = 15 * 60_000;
/** How often a silent agent is named again in the job log. */
const RELEASE_AGENT_SILENT_LOG_MS = 5 * 60_000;

const systemUpdateFinishPayloadSchema = z.strictObject({
  operation: z.literal("finish"),
  updateId: z.uuid(),
});
const systemRevertPayloadSchema = z.strictObject({ updateId: z.uuid() });

/** Whether a restarted API runs the job's handler again rather than only observing its operations. */
export function hasRetainedReleaseAttempt(job: { type: string; payload: unknown }): boolean {
  if (job.type === "system.revert") return systemRevertPayloadSchema.safeParse(job.payload).success;
  return (
    job.type === "system.update" && systemUpdateFinishPayloadSchema.safeParse(job.payload).success
  );
}

/** Saved before the agent is asked, then with the attempt it launched. */
const attemptCheckpointSchema = z.strictObject({
  updateId: z.uuid(),
  /** When the job first asked; an earlier attempt's progress is older. */
  requestedAt: z.number().int().positive().safe(),
  attemptId: z.uuid().optional(),
  /** When the agent answered with the attempt, saved with `attemptId`; older checkpoints lack it. */
  launchedAt: z.number().int().positive().safe().optional(),
});
type AttemptCheckpoint = z.infer<typeof attemptCheckpointSchema>;

export interface ReleaseAttemptJobOptions {
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
}

/**
 * The outcome of the job's attempt, or null while it has none. A resolve the
 * agent launched to continue the attempt writes progress under its own id,
 * after the job's request; the progress of an attempt before this job's is
 * older than the request and never counts.
 */
function attemptOutcome(status: ReleaseStatus, attempt: AttemptCheckpoint & { attemptId: string }) {
  const progress = status.progress;
  if (!progress || progress.outcome === null || progress.updateId !== attempt.updateId) return null;
  if (progress.attemptId === attempt.attemptId) return progress.outcome;
  return Date.parse(progress.updatedAt) > attempt.requestedAt ? progress.outcome : null;
}

async function runReleaseAttemptJob(
  ctx: JobContext,
  mode: "finish" | "revert",
  updateId: string,
  options: ReleaseAttemptJobOptions,
): Promise<{ updateId: string; attemptId: string; outcome: ReleaseOutcome }> {
  const sleep = options.sleep ?? ((ms, signal) => sleepFor(ms, undefined, { signal }));
  const now = options.now ?? Date.now;
  const saved = attemptCheckpointSchema.safeParse(ctx.checkpointResult?._releaseAttempt);
  let attempt: AttemptCheckpoint | undefined = saved.success ? saved.data : undefined;
  if (attempt && attempt.updateId !== updateId)
    throw new AdminJobFailure("The job's saved attempt names another update", { updateId });
  const save = async (value: AttemptCheckpoint, progress: number) => {
    const result = { ...ctx.checkpointResult, _releaseAttempt: value };
    await ctx.checkpoint(result, progress);
    ctx.checkpointResult = result;
  };
  if (!attempt) {
    attempt = { updateId, requestedAt: now() };
    await save(attempt, 5);
  }
  let attemptId = attempt.attemptId;
  if (attemptId === undefined) {
    await ctx.log(
      mode === "finish"
        ? "Asking the operations agent to finish the update"
        : "Asking the operations agent to return to the previous release",
    );
    const result = await executeAdminJobOperation(
      ctx,
      { kind: mode === "finish" ? "release.finish" : "release.revert", updateId },
      `admin-job.release.${mode}`,
    );
    attemptId = result.attemptId;
    attempt = { ...attempt, attemptId, launchedAt: now() };
    await save(attempt, 20);
    await ctx.log(`The agent launched attempt ${attemptId}`);
  }
  const launched = { ...attempt, attemptId };
  // No outcome can come after the attempt root's deadline: by then the agent
  // has written `unknown`. An agent that never answers again ends the job here.
  // The root is taken when the agent launches, which may be long after the
  // request when the API stopped in between.
  const pollUntil =
    (launched.launchedAt ?? launched.requestedAt) +
    RELEASE_MAINTENANCE_BUDGET_MS +
    RELEASE_POLL_GRACE_MS;
  let lastUpdate: ReleaseStatus["update"] = null;
  let unavailableLoggedAt: number | null = null;
  for (;;) {
    ctx.signal.throwIfAborted();
    if (now() >= pollUntil) {
      const output = { updateId, attemptId: launched.attemptId, outcome: "unknown" as const };
      await ctx.log(
        "The attempt's deadline has passed without an outcome from the operations agent",
      );
      throw new AdminJobFailure(
        releaseOutcomeBanner({
          outcome: "unknown",
          fromRelease: lastUpdate?.from.releaseId ?? "",
          toRelease: lastUpdate?.to.releaseId ?? "",
          failedService: null,
          reason: null,
          backupName: lastUpdate?.backupId ?? null,
          backupCreatedAt: null,
        }),
        mode === "finish" ? { operation: "finish", ...output } : output,
      );
    }
    const status = await readReleaseStatus({ updateId });
    if ("unavailable" in status) {
      if (
        unavailableLoggedAt === null ||
        now() - unavailableLoggedAt >= RELEASE_AGENT_SILENT_LOG_MS
      ) {
        await ctx.log("The operations agent does not answer yet; asking again every 5 seconds");
        unavailableLoggedAt = now();
      }
    } else {
      unavailableLoggedAt = null;
      lastUpdate = status.update;
      if (!status.update)
        throw new AdminJobFailure("The operations agent no longer reports this update", {
          updateId,
          attemptId: launched.attemptId,
        });
      const outcome = attemptOutcome(status, launched);
      if (outcome !== null) {
        const output = { updateId, attemptId: launched.attemptId, outcome };
        if (outcome === "committed" || outcome === "reverted") return output;
        throw new AdminJobFailure(
          releaseOutcomeBanner({
            outcome,
            fromRelease: status.update.from.releaseId,
            toRelease: status.update.to.releaseId,
            failedService: status.progress?.failedService ?? null,
            reason: status.progress?.message ?? null,
            backupName: status.update.backupId,
            backupCreatedAt: null,
          }),
          mode === "finish" ? { operation: "finish", ...output } : output,
        );
      }
    }
    await sleep(RELEASE_ATTEMPT_POLL_MS, ctx.signal);
  }
}

/** `system.update` with operation `finish`: completes an open update. */
export async function runSystemUpdateFinish(
  ctx: JobContext,
  options: ReleaseAttemptJobOptions = {},
): Promise<Record<string, unknown>> {
  const { updateId } = systemUpdateFinishPayloadSchema.parse(ctx.payload);
  const output = await runReleaseAttemptJob(ctx, "finish", updateId, options);
  await ctx.setProgress(100);
  return { operation: "finish", ...output };
}

/**
 * `system.revert`: returns to the release before an open update, restoring
 * its database from the update's backup. A successful revert restores a
 * database in which this job does not exist, so its outcome is read from
 * `release.status`.
 */
export async function handleSystemRevertJob(
  ctx: JobContext,
  options: ReleaseAttemptJobOptions = {},
): Promise<Record<string, unknown>> {
  const { updateId } = systemRevertPayloadSchema.parse(ctx.payload);
  const output = await runReleaseAttemptJob(ctx, "revert", updateId, options);
  await ctx.setProgress(100);
  return output;
}
