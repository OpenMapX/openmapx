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
} as const;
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
}

type BackupEntry = BackupAttentionInput["inventory"]["backups"][number];

function item(
  key: string,
  severity: AttentionSeverity,
  title: string,
  detail?: string,
): AttentionInput {
  return {
    key,
    severity,
    source: BACKUP_ATTENTION_SOURCE,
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

/** An inventory entry with `scope: "instance"`, not corrupt and restorable, with a readable creation time. */
function restorableInstance(entry: BackupEntry): boolean {
  return (
    entry.scope === "instance" &&
    entry.corrupt !== true &&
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
        ),
      );
    else resolve.push(key);
  }

  const newest = newestRestorableInstance(input.inventory.backups);
  const newestAgeMs = newest ? now - Date.parse(newest.createdAt) : null;

  const staleness = readBackupStaleness(input);
  if (staleness?.stale)
    raise.push(
      item(
        K.stale,
        staleness.severity,
        `No backup for ${days(now - Date.parse(staleness.since))} days`,
        staleness.newestBackupId === null
          ? "No restorable instance backup exists."
          : `The newest restorable instance backup is ${staleness.newestBackupId}.`,
      ),
    );
  else if (staleness) resolve.push(K.stale);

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
    raise.push(
      item(
        K.expiring,
        "critical",
        `The newest backup expires on ${new Date(expiresAt).toISOString().slice(0, 10)} and nothing newer exists`,
        `${newest.backupId} is the newest restorable instance backup.`,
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

  return { raise, resolve };
}
