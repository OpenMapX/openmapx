/**
 * The backup tick: every five minutes the API enqueues the daily scheduled
 * backup, the deletes of local count retention, the copy to the off-host
 * target and the weekly restore test, and raises or resolves the backups'
 * attention items. Every step reads the job table afresh and is
 * idempotent, so a restart loses nothing; the scheduler's per-task lock keeps
 * two API processes from running it at once, and the maintenance slot's unique
 * index decides a race with an update.
 */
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
  failedVerifyRunsThisWeek,
  VERIFY_FAILURE_LIMIT,
  type VerifyRun,
} from "./backup-attention";
import { backupExportEncryption } from "./backup-export";
import type { BackupInventory } from "./backup-inventory";
import {
  readActiveJobs,
  readFailedCopyCount,
  readFailedRetentionDeletesSince,
  readLatestRunWhere,
  readRecentCopyRuns,
  readRecentScheduledRuns,
  readRestoreVerifyRunsSince,
  readScheduleSlotServed,
  readStaleFallbackSince,
  SCHEDULED_RUNS_READ,
  type TickJob,
} from "./backup-job-reads";
import { planLocalCountRetention, retentionCandidate } from "./backup-retention-plan";
import { isoWeekStart, mostRecentSlot, tickWaitsFor } from "./backup-schedule";
import { observeBackupSchedule } from "./backup-schedule-observation";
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
import { readInstalledAt } from "./update-check-store";

export const BACKUPS_TICK_TASK = "backups-tick";

const BACKUPS_TICK_INTERVAL_MS = 300_000;
/** How long a backup whose retention delete failed is left alone before the tick tries again. */
const RETENTION_DELETE_BACKOFF_MS = 3_600_000;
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
    scheduleTime: string;
    keepLocal: number;
    verifyWeekly: boolean;
  }>;
  observeSchedule(enabled: boolean, now: Date): Promise<void>;
  /** `readBackupInventory()`; throws when the agent does not answer. */
  readBackupInventory(): Promise<BackupInventory>;
  readReleaseStatus(): Promise<ReleaseStatus | ReleaseStatusUnavailable>;
  /** Jobs with status `queued`, `running` or `cancel_pending`. */
  activeJobs(): Promise<TickJob[]>;
  /**
   * Whether a `backup.schedule.run` with `payload.slot` equal to the slot
   * exists in any status, or one started at or after the slot.
   */
  scheduleSlotServed(slot: Date): Promise<boolean>;
  /**
   * When the instance was set up, as its first account's creation; null
   * before one exists. Throws when it cannot be read.
   */
  installedAt(): Promise<Date | null>;
  /** When this API process started; the same value for the process's whole life. */
  startedAt(): Date;
  /** The names of backups whose retention delete failed at or after `since`. */
  failedRetentionDeletesSince(since: Date): Promise<string[]>;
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
  /** Finished restore-level `backup.verify.run` jobs that ended at or after `since`, newest first. */
  restoreVerifyRunsSince(since: Date): Promise<VerifyRun[]>;
  /** Every stored target retention run. */
  targetRuns(): Promise<StoredTargetRun[]>;
  /** The keys of the stored `backup-copy-failed:` items. */
  raisedCopyFailureKeys(): Promise<string[]>;
}

let apiStartedAt: Date | undefined;

/** When this API process started, taken from its uptime at the first call and kept. */
function processStartedAt(): Date {
  apiStartedAt ??= new Date(Date.now() - process.uptime() * 1000);
  return apiStartedAt;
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
    scheduleSlotServed: readScheduleSlotServed,
    installedAt: readInstalledAt,
    startedAt: processStartedAt,
    failedRetentionDeletesSince: readFailedRetentionDeletesSince,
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
    restoreVerifyRunsSince: readRestoreVerifyRunsSince,
  };
}

function payloadField(job: { payload: unknown }, field: string): unknown {
  return typeof job.payload === "object" && job.payload !== null
    ? (job.payload as Record<string, unknown>)[field]
    : undefined;
}

/** A job that holds the agent's backup-store lock for hours, behind which a delete would fail busy. */
function holdsBackupStore(job: TickJob): boolean {
  if (job.type === "backup.schedule.run") return true;
  return job.type === "backup.operation.run" && payloadField(job, "operation") === "create";
}

/** Extension installs also take a backup under the store lock. */
function holdsRetentionBack(job: TickJob): boolean {
  return holdsBackupStore(job) || job.type === "extension.install";
}

/**
 * Whether the slot is earlier than the instance's setup. The catch-up covers
 * downtime, so a fresh install's first scheduled backup runs at its first slot
 * instead of at once. When the setup time cannot be read, every slot counts,
 * so backups never stop over it.
 */
async function slotBeforeInstall(deps: BackupsTickDeps, slot: Date): Promise<boolean> {
  let installedAt: Date | null;
  try {
    installedAt = await deps.installedAt();
  } catch {
    return false;
  }
  // Deleting the first account moves the anchor to the oldest one left; a
  // slot missed before that account was created is then not caught up.
  // Without any account the API's start stands in: slots after it are served,
  // and a restart before the first account only forgoes the catch-up of a
  // slot missed while the API was down.
  return slot.getTime() < (installedAt ?? deps.startedAt()).getTime();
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
 * What holds a copy or a restore test back: another copy or restore test (one
 * of them runs at a time), or a configuration handoff, which would cut the
 * copy's stream and replace the agent running the test.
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
 * on the target is copied, unless a copy or restore test, an update or a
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
async function restoreTestsMonitoredSince(
  deps: BackupsTickDeps,
  backups: BackupInventory["backups"],
): Promise<string | null> {
  let installedAt: Date | null = null;
  try {
    installedAt = await deps.installedAt();
  } catch {
    installedAt = null;
  }
  const times = [installedAt?.getTime(), Date.parse(oldestInstanceBackupAt(backups) ?? "")].filter(
    (at): at is number => at !== undefined && !Number.isNaN(at),
  );
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

const WEEK_MS = 7 * 86_400_000;

/**
 * The verify step: with the weekly restore test on, the newest instance
 * backup is test-restored once per ISO week. Nothing is enqueued while the
 * record holds a test started in the current week (passed, failed or
 * skipped; the list outlives the backups it tested, so deleting the tested
 * backup does not test again), while a test runs, while a copy, a
 * verification, a configuration handoff or an update is active, or once two
 * restore-level verifications failed this week (interrupted jobs
 * do not count). An agent that reports no restore tests is left
 * alone.
 */
async function enqueueWeeklyRestoreTest(
  deps: BackupsTickDeps,
  inventory: BackupInventory,
  releaseBusy: boolean | null,
  verifyRuns: readonly VerifyRun[],
  now: Date,
): Promise<void> {
  const tests = inventory.restoreTests;
  if (tests === undefined || inventory.verifying) return;
  const weekStart = isoWeekStart(now).getTime();
  if (
    tests.some((test) => {
      const at = Date.parse(test.at);
      return at >= weekStart && at < weekStart + WEEK_MS;
    })
  )
    return;
  if (failedVerifyRunsThisWeek(verifyRuns, now).length >= VERIFY_FAILURE_LIMIT) return;
  const newest = newestCopyable(inventory.backups);
  if (newest === null) return;
  const current = await deps.activeJobs();
  if (current.some(holdsCopyBack) || releaseBusy !== false) return;
  try {
    await deps.enqueue(
      "backup.verify.run",
      {
        name: newest.backupId,
        level: "restore",
        manifestWithoutExpirySha256: newest.manifestWithoutExpirySha256,
      },
      null,
    );
  } catch (error) {
    // Another copy or verification was queued since: one long job at a time.
    if (!(error instanceof ActiveMaintenanceConflict)) throw error;
  }
}

/**
 * Record the schedule before consulting the agent. With inventory available,
 * run the scheduled backup, local count retention, the copy, the weekly
 * restore test and the attention checks. While `release.status`
 * cannot be read it neither creates nor deletes a backup. A step that fails
 * does not stop the later ones; the first failure is thrown at the end.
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
  const [activeJobs, status] = await Promise.all([deps.activeJobs(), deps.readReleaseStatus()]);
  // The host can hold all services before publishing a record and after closing it.
  // An open update without a running command still allows unrelated retention deletes.
  const releaseBusy =
    "unavailable" in status ? null : status.open || status.releaseLeaseHeld === true;
  const now = deps.now();

  if (signal.aborted) return;
  try {
    const slot = mostRecentSlot({
      now,
      scheduleEnabled: settings.scheduleEnabled,
      scheduleTime: settings.scheduleTime,
      instanceId: inventory.instanceId,
    });
    if (
      slot !== null &&
      // A queued or running scheduled backup holds the maintenance slot; a newer slot waits for it.
      !activeJobs.some((job) => job.type === "backup.schedule.run") &&
      !activeJobs.some(tickWaitsFor) &&
      releaseBusy === false &&
      !(await slotBeforeInstall(deps, slot)) &&
      !(await deps.scheduleSlotServed(slot))
    ) {
      try {
        await deps.enqueue("backup.schedule.run", { slot: slot.toISOString() }, null);
      } catch (error) {
        if (!(error instanceof ActiveMaintenanceConflict)) throw error;
      }
    }
  } catch (error) {
    failures.push(error);
  }

  if (signal.aborted) return;
  try {
    if (!("unavailable" in status) && !status.releaseLeaseHeld) {
      const current = await deps.activeJobs();
      if (!current.some(holdsRetentionBack)) {
        // A backup a copy or verification reads would hold its delete for a
        // minute and fail it busy; it is deleted once the read has ended.
        const busy = new Set(
          current.flatMap((job) =>
            (job.type === "backup.operation.run" && payloadField(job, "operation") === "delete") ||
            isLongBackupJob(job)
              ? [payloadField(job, "name")]
              : [],
          ),
        );
        // A delete that keeps failing is tried again an hour later, not every run.
        const backingOff = new Set(
          await deps.failedRetentionDeletesSince(
            new Date(now.getTime() - RETENTION_DELETE_BACKOFF_MS),
          ),
        );
        const doomed = planLocalCountRetention({
          backups: inventory.backups.map(retentionCandidate),
          keepLocal: settings.keepLocal,
          openUpdateBackupId: status.open ? (status.update?.backupId ?? null) : null,
        });
        for (const name of doomed) {
          if (signal.aborted) return;
          if (busy.has(name) || backingOff.has(name)) continue;
          try {
            await deps.enqueue(
              "backup.operation.run",
              { operation: "delete", name, reason: "retention" },
              null,
            );
          } catch (error) {
            if (!(error instanceof ActiveMaintenanceConflict)) throw error;
          }
        }
      }
    }
  } catch (error) {
    failures.push(error);
  }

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
  let verifyRuns: VerifyRun[] | null = null;
  let monitoredSince: string | null = null;
  try {
    verifyRuns = await deps.restoreVerifyRunsSince(isoWeekStart(now));
    monitoredSince = await restoreTestsMonitoredSince(deps, inventory.backups);
    if (settings.verifyWeekly === true && !signal.aborted)
      await enqueueWeeklyRestoreTest(deps, inventory, releaseBusy, verifyRuns, now);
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
      // Without the week's verification jobs nothing is decided about restore tests.
      ...(verifyRuns !== null && inventory.restoreTests !== undefined
        ? {
            restoreTests: inventory.restoreTests,
            verifyRuns,
            verifyWeekly: settings.verifyWeekly === true,
            monitoredSince,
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
