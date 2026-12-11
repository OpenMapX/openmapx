/**
 * The scheduled update check. The API runs it every five minutes; every run
 * reads the agent's `release.status`. A run asks the configured release
 * registry for the newest release on the channel (`release.resolve`) and
 * reads what the agent cached (`release.inspect`) only when
 * `updates.automaticCheck` is on, no host-changing or backup job is active,
 * and the due time of {@link nextUpdateCheckAt} has passed: soon after the
 * process starts when the last attempt is unknown or more than a day older
 * than that start, otherwise a day after the last attempt plus up to an hour.
 * A run that finds a request of an earlier run still in flight looks it up
 * instead. It is not an admin job, so it never takes one of the job slots and
 * never appears in Activity; **Check now** does. Every run then raises and
 * resolves the update's attention items (`update-attention.ts`), with the
 * inspection only when that run checked.
 */
import { randomBytes } from "node:crypto";
import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import { filterText } from "@openmapx/core/diagnostics";
import { BACKUP_JOB_TYPES } from "@openmapx/core/jobs";
import {
  createControlRootOperationKey,
  OPS_PUBLIC_ERROR_MESSAGES,
  OpsClientError,
  opsExecutionBudget,
  parseControlRootOperationKey,
  type ReceivedOpsResultFor,
} from "@openmapx/core/ops";
import { sanitizeLogString } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger.js";
import {
  type ApiOpsClient,
  ApiOpsError,
  createApiOpsClient,
  createDurableOpsKey,
  executeAndWait,
  OpsObservationPending,
  submitOpsOperationWithRecovery,
  waitForOpsResult,
} from "./ops-client";
import {
  type ReleaseStatus,
  type ReleaseStatusUnavailable,
  readReleaseStatus,
} from "./release-status";
import { registerPeriodicTask } from "./scheduler";
import { resolveSetting } from "./settings";
import { applyUpdateAttention, planUpdateAttention } from "./update-attention";
import {
  activeJobOfTypes,
  readInstalledAt,
  readLastConverge,
  readRecoveryJobs,
  readUpdateCheck,
  writeUpdateCheck,
} from "./update-check-store";

export const UPDATE_CHECK_TASK_NAME = "updates-check";

type Inspection = ReceivedOpsResultFor<"release.inspect">;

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
 * When this API process runs its next check, from its own start and jitter.
 * A last attempt the clock has not reached yet counts as unknown, so a clock
 * set back cannot hold the check off. Whether the check is turned on is the
 * caller's to ask.
 */
export function scheduledUpdateCheckAt(lastAttemptAt: Date | null): Date {
  const known = lastAttemptAt && lastAttemptAt.getTime() <= Date.now() ? lastAttemptAt : null;
  return nextUpdateCheckAt(known, processStartedAt, spread());
}

/**
 * Reads whether an update is open. An agent that cannot say is recorded as
 * such in the log, once until it answers again, and never read as "no update
 * open".
 */
async function observeReleaseStatus(): Promise<ReleaseStatus | ReleaseStatusUnavailable> {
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

/**
 * The recorded error: the agent's public message for the error class, or,
 * when the class has none, the agent's own diagnostic line, which it already
 * stripped of secrets. Apply the API's own filters before persisting either.
 */
function describeFailure(error: unknown): string {
  let text: string;
  if (error instanceof ApiOpsError) {
    // What `ApiOpsError` says for an error class whose agent message it does not pass on.
    const genericMessage = new ApiOpsError("runtime").message;
    const tail = error.failureResult?.diagnostics?.tail ?? [];
    const diagnostic =
      tail.find((entry) => entry.stream === "stderr" && entry.message.trim().length > 0) ??
      tail.find((entry) => entry.message.trim().length > 0);
    const said =
      error.message !== genericMessage
        ? error.message
        : diagnostic
          ? diagnostic.message.trim()
          : error.errorClass === "expired"
            ? error.message
            : OPS_PUBLIC_ERROR_MESSAGES[error.errorClass];
    text = `${said} (${error.errorClass})`;
  } else text = error instanceof Error ? error.message : "The update check failed";
  const filtered = sanitizeLogString(filterText(text, {})).trim();
  if (filtered) return filtered.slice(0, LAST_ERROR_LENGTH);
  return error instanceof ApiOpsError
    ? `${OPS_PUBLIC_ERROR_MESSAGES[error.errorClass]} (${error.errorClass})`
    : "The update check failed";
}

function interrupted(error: unknown): boolean {
  return (
    error instanceof OpsObservationPending ||
    (!!error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError")
  );
}

/**
 * Why an observation that never settled is given up: the agent answered
 * nothing in this run, the resolve was still running at the observer's
 * deadline, or anything else, which leaves the outcome unknown.
 */
function describeUnsettled(error: unknown, agentAnswered: boolean): string {
  if (!agentAnswered)
    return "The operations agent was unavailable, so the outcome of the release registry request is unknown";
  if (error instanceof OpsObservationPending && error.reason === "observer_deadline")
    return "The release registry request did not end before its deadline";
  return "The outcome of the release registry request is unknown";
}

/**
 * The client, noting whether the agent answered any request: a reply, or an
 * error the agent sent with an HTTP status. A request that never reached it
 * leaves `answered` false.
 */
function noteAgentAnswers(client: ApiOpsClient): { client: ApiOpsClient; answered: () => boolean } {
  let answered = false;
  const watch =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        const value = await call(...args);
        answered = true;
        return value;
      } catch (error) {
        if (error instanceof OpsClientError && error.status !== undefined) answered = true;
        throw error;
      }
    };
  return {
    client: {
      execute: watch(client.execute.bind(client)) as ApiOpsClient["execute"],
      status: watch(client.status.bind(client)) as ApiOpsClient["status"],
      lookup: watch(client.lookup.bind(client)) as ApiOpsClient["lookup"],
      events: watch(client.events.bind(client)) as ApiOpsClient["events"],
      cancel: watch(client.cancel.bind(client)) as ApiOpsClient["cancel"],
    },
    answered: () => answered,
  };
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
): Promise<Inspection | null> {
  const agent = noteAgentAnswers(createApiOpsClient());
  const client = agent.client;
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
    const inspection = await executeAndWait(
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
    return inspection;
  } catch (error) {
    const settledBy = requestedDeadlineAt + opsExecutionBudget("release.resolve").settlementMs;
    if (interrupted(error) && Date.now() < settledBy) return null;
    await writeUpdateCheck({
      lastError: interrupted(error)
        ? describeUnsettled(error, agent.answered())
        : describeFailure(error),
      resolveOperationKey: null,
    });
    return null;
  }
}

/** Checks when a check is due, or settles one in flight; the inspection of a check that succeeded. */
async function checkWhenDue(signal: AbortSignal): Promise<Inspection | null> {
  const row = await readUpdateCheck();
  if (row?.resolveOperationKey)
    return settleResolve(row.resolveOperationKey, signal, { fresh: false });
  if ((await resolveSetting("updates.automaticCheck")) !== true) return null;
  const now = new Date();
  if (now < scheduledUpdateCheckAt(row?.lastAttemptAt ?? null)) return null;
  if (await activeJobOfTypes(WAITED_FOR_JOB_TYPES)) return null;
  const requestedDeadlineAt = now.getTime() + opsExecutionBudget("release.resolve").processMs;
  const operationKey = createControlRootOperationKey({
    notAfter: requestedDeadlineAt,
    nonce: randomBytes(16),
  });
  // The key is kept before the request leaves, so a restart in between looks
  // the operation up instead of sending another.
  await writeUpdateCheck({ lastAttemptAt: now, resolveOperationKey: operationKey });
  return settleResolve(operationKey, signal, { fresh: true });
}

/**
 * Raises and resolves the update's attention items from this run's status
 * and inspection. The reported update is stored only once its items are
 * written, so a failed raise is tried again by the next run.
 */
async function deriveUpdateAttention(
  status: ReleaseStatus | ReleaseStatusUnavailable,
  inspection: Inspection | null,
): Promise<void> {
  const [row, recoveryJobs, lastConverge, installedAt, automaticCheck] = await Promise.all([
    readUpdateCheck(),
    readRecoveryJobs(),
    readLastConverge(),
    readInstalledAt(),
    resolveSetting("updates.automaticCheck"),
  ]);
  const lastReportedUpdateId = row?.lastReportedUpdateId ?? null;
  const plan = planUpdateAttention({
    status,
    inspection,
    check: {
      lastAttemptAt: row?.lastAttemptAt ?? null,
      lastSuccessAt: row?.lastSuccessAt ?? null,
      lastError: row?.lastError ?? null,
      installedAt,
      lastReportedUpdateId,
      automaticCheck: automaticCheck === true,
    },
    recoveryJobs,
    lastConverge,
    now: new Date(),
  });
  await applyUpdateAttention(plan);
  if (plan.reportedUpdateId !== lastReportedUpdateId)
    await writeUpdateCheck({ lastReportedUpdateId: plan.reportedUpdateId });
}

/** One run of the periodic task; see the module comment. */
export async function runUpdateCheck(context: { signal: AbortSignal }): Promise<void> {
  const status = await observeReleaseStatus();
  const inspection = await checkWhenDue(context.signal);
  await deriveUpdateAttention(status, inspection);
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
