/** Off-host copies and backup attention. The host takes daily backups, keeps the local count and tests restores. */
import type { AttentionInput } from "@openmapx/core/api-contracts";
import { type AdminJobType, BACKUP_LONG_JOB_TYPES } from "@openmapx/core/jobs";
import { services } from "@openmapx/core/server";
import { and, eq, sql } from "drizzle-orm";
import { adminJob } from "../db/admin-job-schema";
import { ActiveMaintenanceConflict } from "./active-maintenance-conflict";
import {
  type AttentionRaiseOutcome,
  listAttentionKeys,
  raiseAttention,
  resolveAttention,
} from "./attention";
import {
  BACKUP_ATTENTION_KEYS,
  type BackupAttentionInput,
  type BackupAttentionOperation,
  evaluateBackupAttention,
} from "./backup-attention";
import { backupExportEncryption } from "./backup-export";
import type { BackupInventory } from "./backup-inventory";
import {
  readActiveJobs,
  readFailedCopyCount,
  readLatestRunWhere,
  readRecentCopyRuns,
  readRecentScheduledRuns,
  readStaleFallbackSince,
  SCHEDULED_RUNS_READ,
  type TickJob,
} from "./backup-job-reads";
import { observeBackupSchedule, readBackupScheduleOrigin } from "./backup-schedule-observation";
import { readBackupInventory, readBackupSettings } from "./backup-status";
import { matchesCopy, readTargetListing } from "./backup-targets/listing";
import { activeBackupTarget, targetNotSetUp } from "./backup-targets/registry";
import { readTargetRuns, type StoredTargetRun } from "./backup-targets/retention";
import { jobRunner } from "./job-runner";
import {
  type ReleaseStatus,
  type ReleaseStatusUnavailable,
  readReleaseStatus,
} from "./release-status";
import { registerPeriodicTask } from "./scheduler";

export const BACKUPS_TICK_TASK = "backups-tick";

const BACKUPS_TICK_INTERVAL_MS = 300_000;
/** Failed copies of one backup after which the tick leaves it to the next day's backup. */
const COPY_FAILURE_LIMIT = 2;
/** Enough finished copies to find the newest one a restart or an update did not cut short. */
const COPY_RUNS_READ = 8;

export type { TickJob };

export interface BackupsTickDeps {
  now(): Date;
  /** The scheduled-backup settings through the settings service. */
  readSettings(): Promise<{
    scheduleEnabled: boolean;
    verifyWeekly: boolean;
  }>;
  observeSchedule(enabled: boolean, now: Date): Promise<void>;
  /** `readBackupInventory()`; throws when the agent does not answer. */
  readBackupInventory(): Promise<BackupInventory>;
  readReleaseStatus(): Promise<ReleaseStatus | ReleaseStatusUnavailable>;
  /** Jobs with status `queued`, `running` or `cancel_pending`. */
  activeJobs(): Promise<TickJob[]>;
  /** The database setup time, independent of user accounts and process uptime. */
  installedAt(): Promise<Date | null>;
  /**
   * The later of when the oldest admin job still recorded was created and
   * when the daily backup resumed; the stale reading's start when no
   * scheduled run exists.
   */
  staleFallbackSince(): Promise<string | null>;
  /** Finished or parked (`recoveryRequired`) `backup.schedule.run` rows, newest first, at most `limit`. */
  recentScheduledRuns(limit: number): Promise<TickJob[]>;
  /**
   * The most recent finished or parked run of each operation: `create` and `delete` from
   * `backup.operation.run` by `payload.operation`, `prune` from `backup.prune`.
   */
  latestOperationRuns(): Promise<BackupAttentionInput["operationRuns"]>;
  /** `jobRunner.enqueue`. */
  enqueue(
    type: AdminJobType,
    payload: Record<string, unknown>,
    createdBy: string | null,
  ): Promise<string>;
  raiseAttention(input: AttentionInput): Promise<AttentionRaiseOutcome>;
  resolveAttention(key: string): Promise<void>;
  /** The enabled off-host target's id, or null when none is enabled. */
  activeTargetId(): string | null;
  /** Whether the enabled target still waits for settings or credentials. */
  activeTargetNotSetUp(): boolean;
  /** Complete pairs by sidecar object name, or null when the listing is unavailable. */
  targetSidecarObjects(): Promise<ReadonlyMap<string, services.BackupSidecar> | null>;
  /** How many copies of `name` failed, not counting those a restart or an update cut short. */
  failedCopies(name: string): Promise<number>;
  /** Finished `backup.copy.run` jobs, newest first, at most `limit`. */
  recentCopyRuns(limit: number): Promise<NonNullable<BackupAttentionInput["copyRuns"]>>;
  /** Every stored target retention run. */
  targetRuns(): Promise<StoredTargetRun[]>;
  /** The keys of the stored `backup-copy-failed:` items. */
  raisedCopyFailureKeys(): Promise<string[]>;
}

/** The production wiring of every dependency above. */
export function backupsTickDeps(): BackupsTickDeps {
  return {
    now: () => new Date(),
    readSettings: readBackupSettings,
    observeSchedule: observeBackupSchedule,
    readBackupInventory: () => readBackupInventory(),
    readReleaseStatus: () => readReleaseStatus(),
    activeJobs: readActiveJobs,
    installedAt: readBackupScheduleOrigin,
    staleFallbackSince: readStaleFallbackSince,
    recentScheduledRuns: readRecentScheduledRuns,
    latestOperationRuns: async () => {
      const ofOperation = (operation: string) =>
        readLatestRunWhere(
          and(
            eq(adminJob.type, "backup.operation.run"),
            sql`${adminJob.payload}->>'operation' = ${operation}`,
          ),
        );
      const [create, del, prune] = await Promise.all([
        ofOperation("create"),
        ofOperation("delete"),
        readLatestRunWhere(eq(adminJob.type, "backup.prune")),
      ]);
      return { create, delete: del, prune } satisfies Record<BackupAttentionOperation, unknown>;
    },
    enqueue: (type, payload, createdBy) => jobRunner.enqueue(type, payload, createdBy),
    raiseAttention: (input) => raiseAttention(input),
    resolveAttention: (key) => resolveAttention(key),
    activeTargetId: () => activeBackupTarget()?.id ?? null,
    activeTargetNotSetUp: () => {
      const target = activeBackupTarget();
      return target !== null && targetNotSetUp(target.provider) !== null;
    },
    targetSidecarObjects: async () => {
      // A target that cannot be listed is reported by its retention run, not here.
      const listing = await readTargetListing().catch(() => null);
      if (listing === null) return null;
      return new Map(
        listing.sidecars.map((sidecar) => [
          services.sidecarObjectName(sidecar.instance, sidecar.name),
          sidecar,
        ]),
      );
    },
    failedCopies: readFailedCopyCount,
    recentCopyRuns: readRecentCopyRuns,
    targetRuns: () => readTargetRuns(),
    raisedCopyFailureKeys: () => listAttentionKeys(BACKUP_ATTENTION_KEYS.copyFailedPrefix),
  };
}

/** The newest instance backup that is not corrupt, with a readable creation time, or null. */
function newestCopyable(
  backups: BackupInventory["backups"],
): BackupInventory["backups"][number] | null {
  let newest: BackupInventory["backups"][number] | null = null;
  for (const entry of backups) {
    if (
      entry.scope !== "instance" ||
      entry.foreign === true ||
      entry.incompatibleKeys === true ||
      entry.corrupt === true ||
      entry.checks?.integrity?.ok === false
    )
      continue;
    const at = Date.parse(entry.createdAt);
    if (Number.isNaN(at)) continue;
    if (newest === null || at > Date.parse(newest.createdAt)) newest = entry;
  }
  return newest;
}

/**
 * What holds a copy back: another copy or a verification (one of them runs at
 * a time), or a configuration handoff, which would cut the copy's stream.
 */
function holdsCopyBack(job: TickJob): boolean {
  return isLongBackupJob(job) || job.type === "platform.apply";
}

/** A copy or a verification, which reads its backup for hours under a read claim. */
function isLongBackupJob(job: TickJob): boolean {
  return (BACKUP_LONG_JOB_TYPES as readonly string[]).includes(job.type);
}

/**
 * The copy step: the newest instance backup without a matching copy
 * on the target is copied, unless a copy or verification, an update or a
 * configuration handoff is active, or two copies of it failed. Copies a
 * restart, an update, a handoff or a deletion cut short do not
 * count; the next day's backup is copied once two failed.
 */
async function enqueueCopy(
  deps: BackupsTickDeps,
  inventory: BackupInventory,
  releaseBusy: boolean | null,
  signal: AbortSignal,
): Promise<void> {
  const instanceId = inventory.instanceId;
  const newest = newestCopyable(inventory.backups);
  if (
    instanceId === null ||
    newest === null ||
    backupExportEncryption(inventory.recipients) !== "on"
  )
    return;
  const current = await deps.activeJobs();
  if (current.some(holdsCopyBack) || releaseBusy !== false) return;
  const sidecars = await deps.targetSidecarObjects();
  if (sidecars === null || signal.aborted) return;
  const copy = sidecars.get(services.sidecarObjectName(instanceId, newest.backupId));
  if (copy && matchesCopy(newest, copy)) return;
  if ((await deps.failedCopies(newest.backupId)) >= COPY_FAILURE_LIMIT) return;
  try {
    await deps.enqueue("backup.copy.run", { name: newest.backupId }, null);
  } catch (error) {
    if (!(error instanceof ActiveMaintenanceConflict)) throw error;
  }
}

/** When the oldest instance backup that is not corrupt was taken, or null when there is none. */
function oldestInstanceBackupAt(backups: BackupInventory["backups"]): string | null {
  let oldest: number | null = null;
  for (const entry of backups) {
    if (
      entry.scope !== "instance" ||
      entry.foreign ||
      entry.incompatibleKeys ||
      entry.corrupt === true
    )
      continue;
    const at = Date.parse(entry.createdAt);
    if (!Number.isNaN(at) && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest === null ? null : new Date(oldest).toISOString();
}

/**
 * Since when weeks without a passing restore test count: the earlier of the
 * instance's setup and its oldest instance backup. Count retention keeps only
 * the newest few scheduled backups, so the oldest backup alone would always
 * look days old. Null when neither is known, or the setup time cannot be read
 * and no backup exists.
 */
function restoreTestsMonitoredSince(
  installedAt: Date | null,
  backups: BackupInventory["backups"],
): string | null {
  const times = [installedAt?.getTime(), Date.parse(oldestInstanceBackupAt(backups) ?? "")].filter(
    (at): at is number => at !== undefined && !Number.isNaN(at),
  );
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

/**
 * Record the schedule before consulting the agent. With inventory available,
 * run the copy and the attention checks. A step that fails does not stop the
 * later ones; the first failure is thrown at the end.
 */
export async function runBackupsTick(deps: BackupsTickDeps, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const settings = await deps.readSettings();
  const failures: unknown[] = [];
  let scheduleObserved = false;
  try {
    await deps.observeSchedule(settings.scheduleEnabled, deps.now());
    scheduleObserved = true;
  } catch (error) {
    failures.push(error);
  }
  let inventory: BackupInventory;
  try {
    inventory = await deps.readBackupInventory();
  } catch {
    if (failures.length) throw failures[0];
    return;
  }
  const [status, installedAt] = await Promise.all([
    deps.readReleaseStatus(),
    deps.installedAt().catch(() => null),
  ]);
  const releaseBusy =
    "unavailable" in status ? null : status.open || status.releaseLeaseHeld === true;
  const now = deps.now();

  if (signal.aborted) return;
  const targetId = deps.activeTargetId();
  const targetNotSetUp = targetId !== null && deps.activeTargetNotSetUp();
  try {
    if (targetId !== null && !targetNotSetUp)
      await enqueueCopy(deps, inventory, releaseBusy, signal);
  } catch (error) {
    failures.push(error);
  }

  if (signal.aborted) return;
  try {
    const [scheduledRuns, operationRuns, staleFallbackSince, copyRuns, targetRuns, copyKeys] =
      await Promise.all([
        deps.recentScheduledRuns(SCHEDULED_RUNS_READ),
        deps.latestOperationRuns(),
        // Old job history alone cannot tell us when scheduling resumed.
        scheduleObserved ? deps.staleFallbackSince() : null,
        deps.recentCopyRuns(COPY_RUNS_READ),
        deps.targetRuns(),
        deps.raisedCopyFailureKeys(),
      ]);
    const targetRun = targetRuns.find((run) => run.targetId === targetId);
    const { raise, resolve } = evaluateBackupAttention({
      now,
      scheduleEnabled: settings.scheduleEnabled,
      inventory,
      scheduledRuns: scheduledRuns.map((run) => ({
        status: run.status,
        recoveryRequired: run.recoveryRequired,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        jobId: run.id,
      })),
      staleFallbackSince,
      operationRuns,
      copyRuns,
      targetRun: targetRun
        ? {
            finishedAt: targetRun.finishedAt,
            ok: targetRun.ok,
            lastFailedAt: targetRun.lastFailedAt,
          }
        : null,
      targetId,
      targetNotSetUp,
      recipients: inventory.recipients ?? null,
      knownTargetIds: [
        ...new Set([
          ...targetRuns.map((run) => run.targetId),
          ...copyKeys.map((key) => key.slice(BACKUP_ATTENTION_KEYS.copyFailedPrefix.length)),
        ]),
      ],
      ...(inventory.restoreTests !== undefined
        ? {
            restoreTests: inventory.restoreTests,
            verifyWeekly: settings.verifyWeekly === true,
            monitoredSince: restoreTestsMonitoredSince(installedAt, inventory.backups),
          }
        : {}),
    });
    for (const input of raise) await deps.raiseAttention(input);
    for (const key of resolve) await deps.resolveAttention(key);
  } catch (error) {
    failures.push(error);
  }

  if (failures.length > 0) throw failures[0];
}

export function registerBackupsTick(): void {
  registerPeriodicTask({
    name: BACKUPS_TICK_TASK,
    intervalMs: BACKUPS_TICK_INTERVAL_MS,
    run: ({ signal }) => runBackupsTick(backupsTickDeps(), signal),
  });
}
