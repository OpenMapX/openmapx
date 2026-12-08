/**
 * The scheduled update check. Every run reads the agent's `release.status`;
 * once a day, when `updates.automaticCheck` is on and no host-changing or
 * backup job is active, it asks the configured release registry for the
 * newest release on the channel (`release.resolve`) and reads what the agent
 * cached (`release.inspect`). It is not an admin job, so it never takes one
 * of the job slots and never appears in Activity; **Check now** does.
 */
import { randomBytes } from "node:crypto";
import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import { BACKUP_JOB_TYPES } from "@openmapx/core/jobs";
import {
  createControlRootOperationKey,
  opsExecutionBudget,
  parseControlRootOperationKey,
} from "@openmapx/core/ops";
import { appLogger } from "./app-logger.js";
import {
  ApiOpsError,
  createApiOpsClient,
  createDurableOpsKey,
  executeAndWait,
  OpsObservationPending,
  submitOpsOperationWithRecovery,
  waitForOpsResult,
} from "./ops-client";
import { type ReleaseStatus, readReleaseStatus } from "./release-status";
import { registerPeriodicTask } from "./scheduler";
import { resolveSetting } from "./settings";
import { activeJobOfTypes, readUpdateCheck, writeUpdateCheck } from "./update-check-store";

export const UPDATE_CHECK_TASK_NAME = "updates-check";

const UPDATE_CHECK_INTERVAL_MS = 300_000;
const DAY_MS = 86_400_000;
const FIRST_CHECK_MIN_MS = 30_000;
const FIRST_CHECK_SPREAD_MS = 600_000;
const DAILY_SPREAD_MS = 3_600_000;
const LAST_ERROR_LENGTH = 1000;
const WAITED_FOR_JOB_TYPES = [...HOST_MUTATING_JOB_TYPES, ...BACKUP_JOB_TYPES];

let processStartedAt = new Date();
let processSpread: number | undefined;
let statusReadable: boolean | undefined;

/** The jitter of this API process, drawn once so the due time does not move between runs. */
function spread(): number {
  processSpread ??= Math.random();
  return processSpread;
}

/**
 * When the next check is due. Without a known attempt, or when the last one
 * is a day older than the process start, 30 seconds to 10.5 minutes after
 * the start, so instances that start together do not ask together; otherwise
 * a day after the last attempt plus up to an hour.
 */
export function nextUpdateCheckAt(
  lastAttemptAt: Date | null,
  startedAt: Date,
  random: number,
): Date {
  if (lastAttemptAt === null || startedAt.getTime() - lastAttemptAt.getTime() >= DAY_MS)
    return new Date(startedAt.getTime() + FIRST_CHECK_MIN_MS + random * FIRST_CHECK_SPREAD_MS);
  return new Date(lastAttemptAt.getTime() + DAY_MS + random * DAILY_SPREAD_MS);
}

/**
 * Reads whether an update is open. An agent that cannot say is recorded as
 * such in the log, once until it answers again, and never read as "no update
 * open".
 */
async function observeReleaseStatus(): Promise<ReleaseStatus | { unavailable: true }> {
  const status = await readReleaseStatus();
  const readable = !("unavailable" in status);
  if (!readable && statusReadable !== false)
    appLogger.add({
      level: "warn",
      source: "updates",
      message: "The operations agent did not report whether an update is open",
      time: Date.now(),
    });
  statusReadable = readable;
  return status;
}

function describeFailure(error: unknown): string {
  const text =
    error instanceof ApiOpsError
      ? `${error.message} (${error.errorClass})`
      : error instanceof Error
        ? error.message
        : "The update check failed";
  return text.slice(0, LAST_ERROR_LENGTH);
}

function interrupted(error: unknown): boolean {
  return (
    error instanceof OpsObservationPending ||
    (!!error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError")
  );
}

/**
 * Sends, or looks up, the resolve under its control root, then reads the
 * agent's cache. The outcome is written and the retained key cleared; an
 * observation that ended without one keeps the key, so the next run looks the
 * operation up again, until its deadline and settlement have passed.
 */
async function settleResolve(
  operationKey: string,
  signal: AbortSignal,
  options: { fresh: boolean },
): Promise<void> {
  const client = createApiOpsClient();
  const requestedDeadlineAt = parseControlRootOperationKey(operationKey).notAfter;
  try {
    const admission = await submitOpsOperationWithRecovery(
      client,
      { kind: "release.resolve" },
      operationKey,
      {
        signal,
        admissionAlreadyAttempted: !options.fresh,
        execution: { requestedDeadlineAt },
      },
    );
    if (admission.execution !== "async") throw new ApiOpsError("runtime");
    await waitForOpsResult(client, "release.resolve", admission, { signal });
    await executeAndWait(
      client,
      { kind: "release.inspect" },
      createDurableOpsKey("updates-check.inspect", new Date().toISOString().slice(0, 10)),
      { signal },
    );
    await writeUpdateCheck({
      lastSuccessAt: new Date(),
      lastError: null,
      resolveOperationKey: null,
    });
  } catch (error) {
    const settledBy = requestedDeadlineAt + opsExecutionBudget("release.resolve").settlementMs;
    if (interrupted(error) && Date.now() < settledBy) return;
    await writeUpdateCheck({
      lastError: interrupted(error)
        ? "The release registry request did not end before its deadline"
        : describeFailure(error),
      resolveOperationKey: null,
    });
  }
}

/** One run of the periodic task; see the module comment. */
export async function runUpdateCheck(context: { signal: AbortSignal }): Promise<void> {
  await observeReleaseStatus();
  const row = await readUpdateCheck();
  if (row?.resolveOperationKey) {
    await settleResolve(row.resolveOperationKey, context.signal, { fresh: false });
    return;
  }
  if ((await resolveSetting("updates.automaticCheck")) !== true) return;
  const now = new Date();
  // A last attempt the clock has not reached yet counts as unknown, so a
  // clock set back cannot hold the check off.
  const lastAttemptAt =
    row?.lastAttemptAt && row.lastAttemptAt.getTime() <= now.getTime() ? row.lastAttemptAt : null;
  if (now < nextUpdateCheckAt(lastAttemptAt, processStartedAt, spread())) return;
  if (await activeJobOfTypes(WAITED_FOR_JOB_TYPES)) return;
  const requestedDeadlineAt = now.getTime() + opsExecutionBudget("release.resolve").processMs;
  const operationKey = createControlRootOperationKey({
    notAfter: requestedDeadlineAt,
    nonce: randomBytes(16),
  });
  // The key is kept before the request leaves, so a restart in between looks
  // the operation up instead of sending another.
  await writeUpdateCheck({ lastAttemptAt: now, resolveOperationKey: operationKey });
  await settleResolve(operationKey, context.signal, { fresh: true });
}

/** Registers the check on the API's periodic task runner. */
export function registerUpdateCheck(): void {
  processStartedAt = new Date();
  registerPeriodicTask({
    name: UPDATE_CHECK_TASK_NAME,
    intervalMs: UPDATE_CHECK_INTERVAL_MS,
    run: runUpdateCheck,
  });
}
