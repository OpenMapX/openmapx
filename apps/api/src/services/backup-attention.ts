/**
 * The backups' attention items, derived on every run of the backup tick from
 * the agent's inventory and the backup jobs. {@link evaluateBackupAttention}
 * decides from that state alone; the tick writes the result. Every item has
 * `source: "backups"` and clears only when its condition is gone. Titles and
 * details are stored English server text naming job ids and backup names, never
 * an error text.
 */
import type { AttentionInput, AttentionSeverity } from "@openmapx/core/api-contracts";
import type { JobStatus } from "@openmapx/core/jobs";
import type { BackupInventory } from "./backup-inventory";
import { isoWeekKey, isoWeekStart, isoWeekStartOffset } from "./backup-schedule";
import { interruptedJobError } from "./job-interruption";

export const BACKUP_ATTENTION_SOURCE = "backups";
export const BACKUPS_ACTION = { label: "Open Backups", href: "/admin/system/backups" } as const;

export const BACKUP_OPERATIONS = ["create", "restore", "delete", "prune"] as const;
export type BackupAttentionOperation = (typeof BACKUP_OPERATIONS)[number];

export const BACKUP_ATTENTION_KEYS = {
  scheduledFailed: "backup-failed:scheduled",
  operationFailedPrefix: "backup-operation-failed:",
  stale: "backup-stale",
  expiring: "backup-expiring",
  pruneFailed: "backup-prune-failed",
  copyFailedPrefix: "backup-copy-failed:",
  offHostUnencrypted: "backup-offhost-unencrypted",
  verifyFailed: "backup-verify-failed",
} as const;

/** One recorded restore test, as `backup.list` reports it. */
export type RestoreTestRecord = NonNullable<BackupInventory["restoreTests"]>[number];
/** Why a recorded restore test failed; a reason this release does not know reads as `other`. */
export type RestoreTestReason = NonNullable<RestoreTestRecord["reason"]>;

/** Restore-level verification jobs failed in one ISO week after which the tick enqueues none until the next. */
export const VERIFY_FAILURE_LIMIT = 2;

/** A finished `backup.verify.run` job of level `restore`, as the tick and the item read it. */
export interface VerifyRun {
  status: JobStatus;
  error: string | null;
  finishedAt: string | null;
  /** The backup it tested; null when the payload names none. */
  name?: string | null;
}

/**
 * The restore-level verification jobs that failed in the ISO week holding
 * `now`, oldest first. A job a restart or an update cut short is not one.
 */
export function failedVerifyRunsThisWeek(runs: readonly VerifyRun[], now: Date): VerifyRun[] {
  const weekStart = isoWeekStart(now).getTime();
  return runs
    .filter(
      (run) =>
        run.status === "failed" &&
        !interruptedJobError(run.error) &&
        run.finishedAt !== null &&
        Date.parse(run.finishedAt) >= weekStart,
    )
    .sort((left, right) => Date.parse(left.finishedAt ?? "") - Date.parse(right.finishedAt ?? ""));
}

/** Whether the restore test passed: it ran and the dump loaded. */
export function restoreTestPassed(test: Pick<RestoreTestRecord, "ok" | "skipped">): boolean {
  return test.ok && test.skipped === null;
}

/** What copies that leave the host without recipients expose, as the copy settings and downloads say too. */
export const UNENCRYPTED_COPY_WARNING =
  "These copies contain the instance's secrets key and its sign-in secret. Anyone who can read them can decrypt stored credentials and impersonate users of this instance.";
const K = BACKUP_ATTENTION_KEYS;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const STALE_WARNING_MS = 48 * HOUR_MS;
const STALE_CRITICAL_MS = 7 * DAY_MS;
const EXPIRING_WINDOW_MAX_MS = 3 * DAY_MS;
const RECENT_BACKUP_MS = 36 * HOUR_MS;
const PRUNE_OVERDUE_MS = 48 * HOUR_MS;
/** Problems are at most 128 characters each, so twelve stay within the detail's 2000. */
const LISTED_PRUNE_PROBLEMS = 12;

export interface BackupAttentionInput {
  now: Date;
  scheduleEnabled: boolean;
  inventory: Pick<BackupInventory, "backups" | "lastPrune" | "retentionDays">;
  /** Newest first, finished or parked. A parked run has no `finishedAt` and counts from `createdAt`. */
  scheduledRuns: Array<{
    status: JobStatus;
    recoveryRequired: boolean;
    createdAt?: string | null;
    finishedAt: string | null;
    jobId?: string;
  }>;
  /**
   * Where "no backup for so long" starts when there is neither a restorable
   * instance backup nor a scheduled run: the oldest recorded admin job, or
   * when the daily backup was stored as on if that is later, so an instance
   * that never made a backup is still told. Null gives no reading.
   */
  staleFallbackSince?: string | null;
  /** The most recent finished (or parked) run of each operation. */
  operationRuns: Record<
    BackupAttentionOperation,
    { failed: boolean; at: string; jobId?: string } | null
  >;
  /** Finished `backup.copy.run` jobs, newest first. Absent decides nothing off-host. */
  copyRuns?: Array<{ status: JobStatus; error: string | null; finishedAt: string | null }>;
  /** The stored retention runs on the enabled target: the last one and when one last failed. */
  targetRun?: { finishedAt: string; ok: boolean; lastFailedAt: string | null } | null;
  /** The enabled target, null when none is enabled. */
  targetId?: string | null;
  /**
   * The enabled target still waits for settings or credentials: nothing can be
   * copied, so neither a copy failure nor unencrypted copies are reported.
   */
  targetNotSetUp?: boolean;
  /** The agent's applied recipients; null when the agent could not state them. */
  recipients?: string[] | null;
  /**
   * Every target with a stored retention run or a raised copy item; their copy
   * items resolve once they are not enabled.
   */
  knownTargetIds?: string[];
  /**
   * The recorded restore tests, newest first, whichever backup each tested.
   * Absent (an agent that runs no restore test) decides nothing about them.
   */
  restoreTests?: RestoreTestRecord[];
  /** Finished restore-level `backup.verify.run` jobs of at least the current ISO week. */
  verifyRuns?: VerifyRun[];
  /** Whether the weekly restore test is on. */
  verifyWeekly?: boolean;
  /**
   * Since when the instance is watched for restore tests: the earlier of its
   * setup and its oldest instance backup. Null when neither is known, which
   * decides nothing about weeks without a pass.
   */
  monitoredSince?: string | null;
}

type BackupEntry = BackupAttentionInput["inventory"]["backups"][number];

function item(
  key: string,
  severity: AttentionSeverity,
  title: string,
  detail?: string,
  params: Record<string, string | number> = {},
): AttentionInput {
  return {
    key,
    severity,
    source: BACKUP_ATTENTION_SOURCE,
    code: key.split(":", 1)[0],
    params,
    title,
    ...(detail ? { detail } : {}),
    action: { ...BACKUPS_ACTION },
    clearance: "condition",
  };
}

function runFailed(run: BackupAttentionInput["scheduledRuns"][number]): boolean | null {
  if (run.recoveryRequired || run.status === "failed") return true;
  if (run.status === "succeeded") return false;
  return null;
}

/** A local, restorable instance with a readable creation time and no known damage. */
function restorableInstance(entry: BackupEntry): boolean {
  return (
    entry.scope === "instance" &&
    entry.foreign !== true &&
    entry.incompatibleKeys !== true &&
    entry.corrupt !== true &&
    entry.checks?.integrity?.ok !== false &&
    entry.restorable === true &&
    !Number.isNaN(Date.parse(entry.createdAt))
  );
}

/** The newest instance backup that is not corrupt and that this release can restore, or null. */
export function newestRestorableInstance(backups: readonly BackupEntry[]): BackupEntry | null {
  let newest: BackupEntry | null = null;
  for (const entry of backups) {
    if (!restorableInstance(entry)) continue;
    if (newest === null || Date.parse(entry.createdAt) > Date.parse(newest.createdAt))
      newest = entry;
  }
  return newest;
}

function days(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/**
 * The `backup-stale` reading: stale since the newest restorable instance
 * backup was taken, or, with none, since the oldest scheduled run (a parked
 * one counting from its creation), or with no run since `staleFallbackSince`;
 * not stale while the schedule is off or within 48 hours. Null when there is
 * nothing to measure from.
 */
export function readBackupStaleness(
  input: Pick<BackupAttentionInput, "now" | "scheduleEnabled" | "scheduledRuns"> & {
    inventory: Pick<BackupAttentionInput["inventory"], "backups">;
    staleFallbackSince?: string | null;
  },
):
  | { stale: false }
  | { stale: true; severity: "warning" | "critical"; since: string; newestBackupId: string | null }
  | null {
  if (!input.scheduleEnabled) return { stale: false };
  const now = input.now.getTime();
  const newest = newestRestorableInstance(input.inventory.backups);
  let since: number | null;
  if (newest !== null) {
    since = Date.parse(newest.createdAt);
  } else {
    const runTimes = input.scheduledRuns.flatMap((run) => {
      const time = run.finishedAt ?? run.createdAt ?? null;
      const at = time === null ? Number.NaN : Date.parse(time);
      return Number.isNaN(at) ? [] : [at];
    });
    const fallback =
      input.staleFallbackSince === undefined || input.staleFallbackSince === null
        ? Number.NaN
        : Date.parse(input.staleFallbackSince);
    since = runTimes.length > 0 ? Math.min(...runTimes) : Number.isNaN(fallback) ? null : fallback;
  }
  if (since === null) return null;
  const ageMs = now - since;
  if (ageMs <= STALE_WARNING_MS) return newest === null ? null : { stale: false };
  return {
    stale: true,
    severity: ageMs > STALE_CRITICAL_MS ? "critical" : "warning",
    since: new Date(since).toISOString(),
    newestBackupId: newest?.backupId ?? null,
  };
}

/** Which backup items to raise and which keys to resolve. A key without a reading is in neither list. */
export function evaluateBackupAttention(input: BackupAttentionInput): {
  raise: AttentionInput[];
  resolve: string[];
} {
  const raise: AttentionInput[] = [];
  const resolve: string[] = [];
  const now = input.now.getTime();

  const judged = input.scheduledRuns.flatMap((run) => {
    const failed = runFailed(run);
    return failed === null ? [] : [{ run, failed }];
  });
  const [newestRun, previousRun] = judged;
  if (newestRun?.failed) {
    raise.push(
      item(
        K.scheduledFailed,
        previousRun?.failed ? "critical" : "warning",
        "The scheduled backup failed",
        newestRun.run.jobId
          ? `Job ${newestRun.run.jobId} ${newestRun.run.recoveryRequired ? "needs recovery" : "failed"}.`
          : undefined,
      ),
    );
  } else if (newestRun) {
    resolve.push(K.scheduledFailed);
  }

  for (const operation of BACKUP_OPERATIONS) {
    const run = input.operationRuns[operation];
    const key = `${K.operationFailedPrefix}${operation}`;
    if (run === null) continue;
    if (run.failed)
      raise.push(
        item(
          key,
          "warning",
          `A backup ${operation} failed`,
          run.jobId ? `Job ${run.jobId} failed.` : undefined,
          { operation },
        ),
      );
    else resolve.push(key);
  }

  const newest = newestRestorableInstance(input.inventory.backups);
  const newestAgeMs = newest ? now - Date.parse(newest.createdAt) : null;

  const staleness = readBackupStaleness(input);
  if (staleness?.stale) {
    const age = days(now - Date.parse(staleness.since));
    raise.push(
      item(
        K.stale,
        staleness.severity,
        `No backup for ${age} days`,
        staleness.newestBackupId === null
          ? "No restorable instance backup exists."
          : `The newest restorable instance backup is ${staleness.newestBackupId}.`,
        { days: age },
      ),
    );
  } else if (staleness) resolve.push(K.stale);

  const retentionDays = input.inventory.retentionDays;
  const windowMs = Math.min(
    EXPIRING_WINDOW_MAX_MS,
    retentionDays === null ? EXPIRING_WINDOW_MAX_MS : (retentionDays * DAY_MS) / 2,
  );
  const expiresAt = newest?.expiresAt === undefined ? Number.NaN : Date.parse(newest.expiresAt);
  if (
    newest &&
    newestAgeMs !== null &&
    newest.expiresAt !== undefined &&
    !Number.isNaN(expiresAt) &&
    expiresAt - now <= windowMs &&
    newestAgeMs > RECENT_BACKUP_MS
  ) {
    const date = new Date(expiresAt).toISOString().slice(0, 10);
    raise.push(
      item(
        K.expiring,
        "critical",
        `The newest backup expires on ${date} and nothing newer exists`,
        `${newest.backupId} is the newest restorable instance backup.`,
        { date },
      ),
    );
  } else {
    resolve.push(K.expiring);
  }

  const lastPrune = input.inventory.lastPrune;
  if (lastPrune !== null) {
    const at = Date.parse(lastPrune.at);
    const overdue = Number.isNaN(at) || now - at > PRUNE_OVERDUE_MS;
    if (!lastPrune.ok || overdue) {
      const problems = lastPrune.problems ?? [];
      const listed = problems.slice(0, LISTED_PRUNE_PROBLEMS).join(", ");
      const more =
        problems.length > LISTED_PRUNE_PROBLEMS
          ? ` and ${problems.length - LISTED_PRUNE_PROBLEMS} more`
          : "";
      const detail = [
        lastPrune.ok ? null : `The last prune at ${lastPrune.at} did not complete.`,
        overdue ? `No prune has run since ${lastPrune.at}.` : null,
        problems.length > 0 ? `Not deleted: ${listed}${more}.` : null,
      ]
        .filter((line): line is string => line !== null)
        .join(" ");
      raise.push(item(K.pruneFailed, "warning", "Expired backups could not be deleted", detail));
    } else {
      resolve.push(K.pruneFailed);
    }
  }

  if (input.targetId !== undefined) evaluateOffHost(input, input.targetId, raise, resolve);
  if (input.restoreTests !== undefined)
    evaluateRestoreTests(input, input.restoreTests, raise, resolve);

  return { raise, resolve };
}

function verifyFailedItem(
  reason: "failed" | "twice" | "overdue",
  title: string,
  detail: string,
  occurrenceRef: string,
): AttentionInput {
  return {
    ...item(K.verifyFailed, "critical", title, detail, { reason }),
    clearance: "acknowledge",
    occurrenceRef,
  };
}

/** What each recorded failure reason says, in the item's detail. */
const RESTORE_TEST_REASON_DETAIL: Record<RestoreTestReason, string> = {
  restore_failed: "the dump did not load into a throwaway database",
  image_missing: "the PostgreSQL image the test needs is not on this host",
  docker_error: "Docker could not run the throwaway database",
  digest_mismatch: "the database dump does not match its manifest",
  cancelled: "the test was cancelled before it finished",
  other: "",
};

/**
 * `backup-verify-failed`, from the recorded restore tests and the
 * restore-level verification jobs alone. Three cases raise it:
 *
 * - the newest test failed; it occurred when that test started;
 * - two jobs failed in the current ISO week and no test passed since the
 *   second; it occurred when the second finished, and the week names it;
 * - with the weekly test on, no test passed in either of the two most recent
 *   completed ISO weeks while both started after the week the instance was
 *   first watched from (`monitoredSince`); it occurred when the later week
 *   ended, and that week names it. A new instance and the start of a week
 *   whose test is still due raise nothing.
 *
 * When several hold, the one that occurred last is raised, so an acknowledged
 * old failure does not hide later failed jobs or weeks without a pass. A
 * skipped test counts as not passed. Resolved when the newest test passed;
 * otherwise only an acknowledgement ends it.
 */
function evaluateRestoreTests(
  input: BackupAttentionInput,
  recorded: readonly RestoreTestRecord[],
  raise: AttentionInput[],
  resolve: string[],
): void {
  const tests = recorded
    .filter((test) => !Number.isNaN(Date.parse(test.at)))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
  const newest = tests[0] ?? null;
  const passes = tests.filter(restoreTestPassed).map((test) => Date.parse(test.at));
  const lastPass = passes.length > 0 ? Math.max(...passes) : null;
  const candidates: Array<{ at: number; item: AttentionInput }> = [];

  if (newest && !newest.ok && newest.skipped === null) {
    const cause = RESTORE_TEST_REASON_DETAIL[newest.reason ?? "other"];
    candidates.push({
      at: Date.parse(newest.at),
      item: verifyFailedItem(
        "failed",
        "A restore test failed",
        `The restore test of ${newest.backup} that started at ${newest.at} failed${cause ? `: ${cause}` : ""}.`,
        newest.at,
      ),
    });
  }

  const failed = failedVerifyRunsThisWeek(input.verifyRuns ?? [], input.now);
  const second = failed[VERIFY_FAILURE_LIMIT - 1];
  const secondAt = second ? Date.parse(second.finishedAt ?? "") : Number.NaN;
  if (!Number.isNaN(secondAt) && (lastPass === null || lastPass <= secondAt)) {
    const latest = failed[failed.length - 1];
    candidates.push({
      at: secondAt,
      item: verifyFailedItem(
        "twice",
        "Restore tests failed twice this week",
        `${failed.length} restore test jobs failed this week before a result was recorded${latest?.name ? `, the latest for ${latest.name}` : ""}. No further test runs until next week; the jobs say why.`,
        isoWeekKey(input.now),
      ),
    });
  }

  const since = input.monitoredSince ? Date.parse(input.monitoredSince) : Number.NaN;
  if (input.verifyWeekly === true && !Number.isNaN(since)) {
    const thisWeek = isoWeekStart(input.now).getTime();
    const lastWeek = isoWeekStartOffset(input.now, -1).getTime();
    const weekBefore = isoWeekStartOffset(input.now, -2).getTime();
    const passedIn = (start: number, end: number) => passes.some((at) => at >= start && at < end);
    if (
      weekBefore > isoWeekStart(new Date(since)).getTime() &&
      !passedIn(weekBefore, thisWeek) &&
      (lastPass === null || lastPass < thisWeek)
    ) {
      const weeks = `${isoWeekKey(new Date(weekBefore))} and ${isoWeekKey(new Date(lastWeek))}`;
      const newestSaid = !newest
        ? null
        : newest.skipped
          ? "was skipped for lack of free space"
          : newest.ok
            ? `passed at ${newest.at}`
            : `failed at ${newest.at}`;
      candidates.push({
        at: thisWeek,
        item: verifyFailedItem(
          "overdue",
          "No restore test passed for two weeks",
          newest
            ? `No restore test passed in ${weeks}. The newest test, of ${newest.backup}, ${newestSaid}.`
            : `No restore test passed in ${weeks}, and none is recorded.`,
          isoWeekKey(new Date(lastWeek)),
        ),
      });
    }
  }

  let latest: { at: number; item: AttentionInput } | null = null;
  for (const candidate of candidates)
    if (latest === null || candidate.at > latest.at) latest = candidate;
  if (latest) raise.push(latest.item);
  else if (newest && restoreTestPassed(newest)) resolve.push(K.verifyFailed);
}

/**
 * The off-host items, from stored state only. `backup-copy-failed:<targetId>`
 * is raised while a copy or a retention run failed after the newest
 * successful copy, and resolved only by a successful copy newer than every
 * failure, or once the target is no longer enabled or not set up: a
 * successful retention run clears nothing. Copies a restart, an update, a
 * handoff, a restore or a deletion cut short are passed over. A target that
 * is not set up raises neither item; its own status says what to set.
 */
function evaluateOffHost(
  input: BackupAttentionInput,
  targetId: string | null,
  raise: AttentionInput[],
  resolve: string[],
): void {
  for (const known of input.knownTargetIds ?? [])
    if (known !== targetId) resolve.push(`${K.copyFailedPrefix}${known}`);
  if (targetId === null) {
    resolve.push(K.offHostUnencrypted);
    return;
  }
  if (input.targetNotSetUp === true) {
    resolve.push(`${K.copyFailedPrefix}${targetId}`, K.offHostUnencrypted);
    return;
  }

  const newestOf = (times: Array<string | null | undefined>): number | null => {
    const parsed = times
      .map((value) => (value ? Date.parse(value) : Number.NaN))
      .filter((at) => !Number.isNaN(at));
    return parsed.length > 0 ? Math.max(...parsed) : null;
  };
  const counted = (input.copyRuns ?? []).filter((run) => !interruptedJobError(run.error));
  const lastCopySuccess = newestOf(
    counted.filter((run) => run.status === "succeeded").map((run) => run.finishedAt),
  );
  const lastFailure = newestOf([
    ...counted.filter((run) => run.status === "failed").map((run) => run.finishedAt),
    input.targetRun?.ok === false ? input.targetRun.finishedAt : null,
    input.targetRun?.lastFailedAt,
  ]);
  const copyKey = `${K.copyFailedPrefix}${targetId}`;
  if (lastFailure !== null && (lastCopySuccess === null || lastFailure > lastCopySuccess))
    raise.push(
      item(
        copyKey,
        "warning",
        "Copying backups off-host failed",
        `A copy or retention run on ${targetId} failed after the last successful copy; the job or the target's status says why.`,
      ),
    );
  else if (lastCopySuccess !== null) resolve.push(copyKey);

  if (input.recipients === undefined || input.recipients === null) return;
  if (input.recipients.length === 0)
    raise.push(
      item(
        K.offHostUnencrypted,
        "warning",
        "Off-host copies are not encrypted",
        UNENCRYPTED_COPY_WARNING,
      ),
    );
  else resolve.push(K.offHostUnencrypted);
}
