/**
 * The backup tick: every five minutes the API enqueues the daily scheduled
 * backup, the deletes of local count retention and raises or resolves the
 * backups' attention items. Every step reads the job table afresh and is
 * idempotent, so a restart loses nothing; the scheduler's per-task lock keeps
 * two API processes from running it at once, and the maintenance slot's unique
 * index decides a race with an update.
 */
import type { AttentionInput } from "@openmapx/core/api-contracts";
import { ACTIVE_JOB_STATUSES, type AdminJobType, type JobStatus } from "@openmapx/core/jobs";
import { services } from "@openmapx/core/server";
import { and, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { ActiveMaintenanceConflict } from "./active-maintenance-conflict";
import { type AttentionRaiseOutcome, raiseAttention, resolveAttention } from "./attention";
import {
  type BackupAttentionInput,
  type BackupAttentionOperation,
  evaluateBackupAttention,
} from "./backup-attention";
import type { BackupInventory } from "./backup-inventory";
import { planLocalCountRetention, type RetentionCandidate } from "./backup-retention-plan";
import { mostRecentSlot, tickWaitsFor, updateActive } from "./backup-schedule";
import { readBackupInventory, readBackupSettings } from "./backup-status";
import { jobRunner } from "./job-runner";
import {
  type ReleaseStatus,
  type ReleaseStatusUnavailable,
  readReleaseStatus,
} from "./release-status";
import { registerPeriodicTask } from "./scheduler";

export const BACKUPS_TICK_TASK = "backups-tick";

const BACKUPS_TICK_INTERVAL_MS = 300_000;
/** Enough finished scheduled runs to see two consecutive failures and how long none has succeeded. */
const SCHEDULED_RUNS_READ = 8;

/** One admin job row as the tick reads it (from `admin_job`). */
export interface TickJob {
  id: string;
  type: string;
  status: JobStatus;
  payload: unknown;
  finishedAt: string | null;
  recoveryRequired: boolean;
}

export interface BackupsTickDeps {
  now(): Date;
  /** The scheduled-backup settings through the settings service. */
  readSettings(): Promise<{ scheduleEnabled: boolean; scheduleTime: string; keepLocal: number }>;
  /** `readBackupInventory()`; throws when the agent does not answer. */
  readBackupInventory(): Promise<BackupInventory>;
  readReleaseStatus(): Promise<ReleaseStatus | ReleaseStatusUnavailable>;
  /** Jobs with status `queued`, `running` or `cancel_pending`. */
  activeJobs(): Promise<TickJob[]>;
  /** Whether a `backup.schedule.run` with `payload.slot === slot` exists in any status. */
  scheduleRunExists(slot: string): Promise<boolean>;
  /** Finished or parked (`recoveryRequired`) `backup.schedule.run` rows, newest first, at most `limit`. */
  recentScheduledRuns(limit: number): Promise<TickJob[]>;
  /**
   * The most recent finished or parked run of each operation: `create`, `restore` and `delete` from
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
}

const FINISHED: readonly JobStatus[] = ["succeeded", "failed"];
const PARKED_SQL = sql`${adminJob.result}->'observation'->>'reason' = 'recovery_required'`;

/** A job that succeeded or failed, or one parked for recovery. */
function finishedOrParked(): SQL | undefined {
  return or(
    inArray(adminJob.status, [...FINISHED]),
    and(adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES), PARKED_SQL),
  );
}

const tickJobColumns = {
  id: adminJob.id,
  type: adminJob.type,
  status: adminJob.status,
  payload: adminJob.payload,
  finishedAt: adminJob.finishedAt,
  createdAt: adminJob.createdAt,
  recoveryRequired: sql<boolean>`coalesce(${PARKED_SQL}, false)`,
};

function tickJobOf(row: {
  id: string;
  type: string;
  status: JobStatus;
  payload: unknown;
  finishedAt: Date | null;
  recoveryRequired: boolean;
}): TickJob {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    payload: row.payload,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    recoveryRequired: row.recoveryRequired === true,
  };
}

const newestFirst = [
  desc(sql`coalesce(${adminJob.finishedAt}, ${adminJob.createdAt})`),
  desc(adminJob.createdAt),
];

async function latestRunWhere(condition: SQL | undefined) {
  const [row] = await db
    .select(tickJobColumns)
    .from(adminJob)
    .where(and(condition, finishedOrParked()))
    .orderBy(...newestFirst)
    .limit(1);
  if (!row) return null;
  return {
    failed: row.status === "failed" || row.recoveryRequired === true,
    at: (row.finishedAt ?? row.createdAt).toISOString(),
    jobId: row.id,
  };
}

/** The production wiring of every dependency above. */
export function backupsTickDeps(): BackupsTickDeps {
  return {
    now: () => new Date(),
    readSettings: readBackupSettings,
    readBackupInventory: () => readBackupInventory(),
    readReleaseStatus: () => readReleaseStatus(),
    activeJobs: async () =>
      (
        await db
          .select(tickJobColumns)
          .from(adminJob)
          .where(adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES))
      ).map(tickJobOf),
    scheduleRunExists: async (slot) => {
      const rows = await db
        .select({ id: adminJob.id })
        .from(adminJob)
        .where(
          and(
            eq(adminJob.type, "backup.schedule.run"),
            sql`${adminJob.payload}->>'slot' = ${slot}`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
    recentScheduledRuns: async (limit) =>
      (
        await db
          .select(tickJobColumns)
          .from(adminJob)
          .where(and(eq(adminJob.type, "backup.schedule.run"), finishedOrParked()))
          .orderBy(...newestFirst)
          .limit(limit)
      ).map(tickJobOf),
    latestOperationRuns: async () => {
      const ofOperation = (operation: string) =>
        latestRunWhere(
          and(
            eq(adminJob.type, "backup.operation.run"),
            sql`${adminJob.payload}->>'operation' = ${operation}`,
          ),
        );
      const [create, restore, del, prune] = await Promise.all([
        ofOperation("create"),
        ofOperation("restore"),
        ofOperation("delete"),
        latestRunWhere(eq(adminJob.type, "backup.prune")),
      ]);
      return { create, restore, delete: del, prune } satisfies Record<
        BackupAttentionOperation,
        unknown
      >;
    },
    enqueue: (type, payload, createdBy) => jobRunner.enqueue(type, payload, createdBy),
    raiseAttention: (input) => raiseAttention(input),
    resolveAttention: (key) => resolveAttention(key),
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
  if (job.type !== "backup.operation.run") return false;
  const operation = payloadField(job, "operation");
  return operation === "create" || operation === "restore";
}

function retentionCandidate(entry: BackupInventory["backups"][number]): RetentionCandidate {
  const labels = entry.labels ?? {};
  const extension = Object.hasOwn(labels, services.BACKUP_RESERVED_LABELS.extension)
    ? labels[services.BACKUP_RESERVED_LABELS.extension]
    : undefined;
  return {
    name: entry.backupId,
    createdAt: entry.createdAt,
    purpose: services.backupPurposeOf(labels),
    extensionId: extension ?? null,
    corrupt: entry.corrupt === true,
  };
}

/**
 * One run: the scheduled backup, local count retention, then the items. When
 * the inventory cannot be read it does nothing else. While `release.status`
 * cannot be read it neither creates nor deletes a backup. A step that fails
 * does not stop the later ones; the first failure is thrown at the end.
 */
export async function runBackupsTick(deps: BackupsTickDeps, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const settings = await deps.readSettings();
  let inventory: BackupInventory;
  try {
    inventory = await deps.readBackupInventory();
  } catch {
    return;
  }
  const [activeJobs, status] = await Promise.all([deps.activeJobs(), deps.readReleaseStatus()]);
  const releaseOpen = "unavailable" in status ? null : status.open;
  const now = deps.now();
  const failures: unknown[] = [];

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
      !updateActive({ activeJobs, releaseOpen }) &&
      !(await deps.scheduleRunExists(slot.toISOString()))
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
    if (releaseOpen !== null && !("unavailable" in status)) {
      const current = await deps.activeJobs();
      if (!current.some(holdsBackupStore)) {
        const deleting = new Set(
          current.flatMap((job) =>
            job.type === "backup.operation.run" && payloadField(job, "operation") === "delete"
              ? [payloadField(job, "name")]
              : [],
          ),
        );
        const doomed = planLocalCountRetention({
          backups: inventory.backups.map(retentionCandidate),
          keepLocal: settings.keepLocal,
          openUpdateBackupId: status.open ? (status.update?.backupId ?? null) : null,
        });
        for (const name of doomed) {
          if (signal.aborted) return;
          if (deleting.has(name)) continue;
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
  try {
    const [scheduledRuns, operationRuns] = await Promise.all([
      deps.recentScheduledRuns(SCHEDULED_RUNS_READ),
      deps.latestOperationRuns(),
    ]);
    const { raise, resolve } = evaluateBackupAttention({
      now,
      scheduleEnabled: settings.scheduleEnabled,
      inventory,
      scheduledRuns: scheduledRuns.map((run) => ({
        status: run.status,
        recoveryRequired: run.recoveryRequired,
        finishedAt: run.finishedAt,
        jobId: run.id,
      })),
      operationRuns,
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
