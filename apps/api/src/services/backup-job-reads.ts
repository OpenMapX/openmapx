/**
 * The backup jobs as the backup tick and the backup status read them from
 * `admin_job`. A run is "parked" while it waits for recovery
 * (`result.observation.reason = 'recovery_required'`); every terminal write
 * drops that observation.
 */
import {
  ACTIVE_JOB_STATUSES,
  type ActiveJobStatus,
  BACKUP_JOB_TYPES,
  type BackupJobType,
  type JobStatus,
} from "@openmapx/core/jobs";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  min,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { attentionObservation } from "../db/attention-item-schema";
import { INTERRUPTED_JOB_ERRORS } from "./job-interruption";

/** One admin job row as the backup tick reads it. */
export interface TickJob {
  id: string;
  type: string;
  status: JobStatus;
  payload: unknown;
  createdAt: string;
  finishedAt: string | null;
  recoveryRequired: boolean;
}

/** Enough finished scheduled runs to see two consecutive failures and how long none has succeeded. */
export const SCHEDULED_RUNS_READ = 8;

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
  createdAt: Date;
  finishedAt: Date | null;
  recoveryRequired: boolean;
}): TickJob {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    recoveryRequired: row.recoveryRequired === true,
  };
}

const newestFirst = [
  desc(sql`coalesce(${adminJob.finishedAt}, ${adminJob.createdAt})`),
  desc(adminJob.createdAt),
];

/** Jobs with status `queued`, `running` or `cancel_pending`. */
export async function readActiveJobs(): Promise<TickJob[]> {
  return (
    await db
      .select(tickJobColumns)
      .from(adminJob)
      .where(adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES))
  ).map(tickJobOf);
}

/** The most recent finished or parked job matching `condition`, or null. */
export async function readLatestRunWhere(condition: SQL | undefined) {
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

/** Finished or parked `backup.schedule.run` rows, newest first, at most `limit`. */
export async function readRecentScheduledRuns(limit: number): Promise<TickJob[]> {
  return (
    await db
      .select(tickJobColumns)
      .from(adminJob)
      .where(and(eq(adminJob.type, "backup.schedule.run"), finishedOrParked()))
      .orderBy(...newestFirst)
      .limit(limit)
  ).map(tickJobOf);
}

/**
 * Whether the slot is served: a `backup.schedule.run` exists for it in any
 * status, or one started at or after it. A run that waited in the queue past
 * the next slot serves that slot too, so the two never run back to back.
 */
export async function readScheduleSlotServed(slot: Date): Promise<boolean> {
  const rows = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.schedule.run"),
        or(
          sql`${adminJob.payload}->>'slot' = ${slot.toISOString()}`,
          gte(adminJob.startedAt, slot),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** The names of backups whose retention delete failed at or after `since`. */
export async function readFailedRetentionDeletesSince(since: Date): Promise<string[]> {
  const rows = await db
    .select({ name: sql<string | null>`${adminJob.payload}->>'name'` })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.operation.run"),
        eq(adminJob.status, "failed"),
        sql`${adminJob.payload}->>'operation' = 'delete'`,
        sql`${adminJob.payload}->>'reason' = 'retention'`,
        gte(adminJob.finishedAt, since),
      ),
    );
  return rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
}

/** A copy job's stored error that says something outside it cut it short (`INTERRUPTED_JOB_ERRORS`). */
const INTERRUPTED_SQL = sql`${adminJob.error} IN (${sql.join(
  INTERRUPTED_JOB_ERRORS.map((error) => sql`${error}`),
  sql`, `,
)})`;

/**
 * How many `backup.copy.run` jobs for `name` failed, not counting those
 * something outside them cut short.
 */
export async function readFailedCopyCount(name: string): Promise<number> {
  const [row] = await db
    .select({ failed: count() })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.copy.run"),
        eq(adminJob.status, "failed"),
        sql`${adminJob.payload}->>'name' = ${name}`,
        or(isNull(adminJob.error), not(INTERRUPTED_SQL)),
      ),
    );
  return Number(row?.failed ?? 0);
}

/** Finished `backup.copy.run` jobs, newest first, at most `limit`. */
export async function readRecentCopyRuns(
  limit: number,
): Promise<Array<{ status: JobStatus; error: string | null; finishedAt: string | null }>> {
  const rows = await db
    .select({ status: adminJob.status, error: adminJob.error, finishedAt: adminJob.finishedAt })
    .from(adminJob)
    .where(and(eq(adminJob.type, "backup.copy.run"), inArray(adminJob.status, [...FINISHED])))
    .orderBy(...newestFirst)
    .limit(limit);
  return rows.map((row) => ({
    status: row.status,
    error: row.error,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  }));
}

/**
 * Finished restore-level `backup.verify.run` jobs that ended at or after
 * `since`, newest first, with their error and the backup they named.
 */
export async function readRestoreVerifyRunsSince(since: Date): Promise<
  Array<{
    status: JobStatus;
    error: string | null;
    finishedAt: string | null;
    name: string | null;
  }>
> {
  const rows = await db
    .select({
      status: adminJob.status,
      error: adminJob.error,
      finishedAt: adminJob.finishedAt,
      name: sql<string | null>`${adminJob.payload}->>'name'`,
    })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.verify.run"),
        sql`${adminJob.payload}->>'level' = 'restore'`,
        sql`${adminJob.payload}->>'excludeFromHealth' IS DISTINCT FROM 'true'`,
        inArray(adminJob.status, [...FINISHED]),
        gte(adminJob.finishedAt, since),
      ),
    )
    .orderBy(...newestFirst);
  return rows.map((row) => ({
    status: row.status,
    error: row.error,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    name: typeof row.name === "string" ? row.name : null,
  }));
}

export interface ActiveVerification {
  jobId: string;
  name: string | null;
  level: "integrity" | "restore" | null;
  status: ActiveJobStatus;
  startedAt: string | null;
}

/** The oldest queued or running `backup.verify.run` job, or null. */
export async function readActiveVerification(): Promise<ActiveVerification | null> {
  const [row] = await db
    .select({
      id: adminJob.id,
      status: adminJob.status,
      payload: adminJob.payload,
      startedAt: adminJob.startedAt,
    })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.verify.run"),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
      ),
    )
    .orderBy(asc(adminJob.createdAt))
    .limit(1);
  if (!row) return null;
  const payload =
    typeof row.payload === "object" && row.payload !== null
      ? (row.payload as { name?: unknown; level?: unknown })
      : {};
  return {
    jobId: row.id,
    name: typeof payload.name === "string" ? payload.name : null,
    level: payload.level === "integrity" || payload.level === "restore" ? payload.level : null,
    status: row.status as ActiveJobStatus,
    startedAt: row.startedAt?.toISOString() ?? null,
  };
}

/** The newest finished copy that no restart, update or handoff cut short, or null. */
export async function readLastCopyRun(): Promise<{
  jobId: string;
  name: string | null;
  outcome: "succeeded" | "failed";
  at: string;
  error: string | null;
} | null> {
  const [row] = await db
    .select({
      id: adminJob.id,
      status: adminJob.status,
      name: sql<string | null>`${adminJob.payload}->>'name'`,
      error: adminJob.error,
      finishedAt: adminJob.finishedAt,
      createdAt: adminJob.createdAt,
    })
    .from(adminJob)
    .where(
      and(
        eq(adminJob.type, "backup.copy.run"),
        inArray(adminJob.status, [...FINISHED]),
        or(isNull(adminJob.error), not(INTERRUPTED_SQL)),
      ),
    )
    .orderBy(...newestFirst)
    .limit(1);
  if (!row) return null;
  return {
    jobId: row.id,
    name: typeof row.name === "string" ? row.name : null,
    outcome: row.status === "succeeded" ? "succeeded" : "failed",
    at: (row.finishedAt ?? row.createdAt).toISOString(),
    error: row.status === "succeeded" ? null : row.error,
  };
}

/** When the oldest job still in the table was created, or null when there is none. */
export async function readOldestJobCreatedAt(): Promise<string | null> {
  const [row] = await db.select({ at: min(adminJob.createdAt) }).from(adminJob);
  return row?.at ? new Date(row.at).toISOString() : null;
}

const SCHEDULE_OBSERVATION = "backup-schedule";

/**
 * The scheduler records only the transition needed for the stale alert. Refresh
 * the off marker while disabled so it survives observation pruning. A first
 * sighting of an already active schedule must never postpone an overdue alert.
 */
export async function observeBackupSchedule(enabled: boolean, now: Date, database = db) {
  const values = { since: now, updatedAt: now, data: { enabled } };
  if (!enabled) {
    await database
      .insert(attentionObservation)
      .values({ key: SCHEDULE_OBSERVATION, ...values })
      .onConflictDoUpdate({ target: attentionObservation.key, set: values });
    return;
  }
  await database
    .update(attentionObservation)
    .set(values)
    .where(
      and(
        eq(attentionObservation.key, SCHEDULE_OBSERVATION),
        eq(attentionObservation.data, { enabled: false }),
      ),
    );
}

export async function readScheduleEnabledSince(database = db): Promise<string | null> {
  const [row] = await database
    .select({ at: attentionObservation.since })
    .from(attentionObservation)
    .where(
      and(
        eq(attentionObservation.key, SCHEDULE_OBSERVATION),
        eq(attentionObservation.data, { enabled: true }),
      ),
    )
    .limit(1);
  return row?.at ? new Date(row.at).toISOString() : null;
}

/**
 * Where the stale reading starts for an instance with neither a restorable
 * instance backup nor a scheduled run: the later of the oldest recorded job
 * and when the daily backup resumed, so switching the schedule on
 * over old job history gives the first slot its time. Null when no job is
 * recorded.
 */
export async function readStaleFallbackSince(): Promise<string | null> {
  const [oldestJob, enabledSince] = await Promise.all([
    readOldestJobCreatedAt(),
    readScheduleEnabledSince(),
  ]);
  if (oldestJob === null) return null;
  if (enabledSince === null) return oldestJob;
  return Date.parse(enabledSince) > Date.parse(oldestJob) ? enabledSince : oldestJob;
}

/** A job that creates a backup: a scheduled run or a manual create. */
const CREATES_BACKUP_SQL = or(
  eq(adminJob.type, "backup.schedule.run"),
  and(eq(adminJob.type, "backup.operation.run"), sql`${adminJob.payload}->>'operation' = 'create'`),
);

/** When the newest failed job that creates a backup finished, or null. */
export async function readLastFailedCreateAt(): Promise<string | null> {
  const [row] = await db
    .select({ finishedAt: adminJob.finishedAt })
    .from(adminJob)
    .where(and(CREATES_BACKUP_SQL, eq(adminJob.status, "failed")))
    .orderBy(desc(sql`coalesce(${adminJob.finishedAt}, ${adminJob.createdAt})`))
    .limit(1);
  return row?.finishedAt?.toISOString() ?? null;
}

export interface BackupCreateRun {
  jobId: string;
  type: "backup.schedule.run" | "backup.operation.run";
  outcome: "succeeded" | "failed" | "recovery_required";
  at: string;
}

/** The newest job that creates a backup and ended or waits for recovery, or null. */
export async function readLastCreateRun(): Promise<BackupCreateRun | null> {
  const [row] = await db
    .select(tickJobColumns)
    .from(adminJob)
    .where(and(CREATES_BACKUP_SQL, finishedOrParked()))
    .orderBy(...newestFirst)
    .limit(1);
  if (!row) return null;
  return {
    jobId: row.id,
    type: row.type === "backup.schedule.run" ? "backup.schedule.run" : "backup.operation.run",
    outcome:
      row.recoveryRequired === true
        ? "recovery_required"
        : row.status === "succeeded"
          ? "succeeded"
          : "failed",
    at: (row.finishedAt ?? row.createdAt).toISOString(),
  };
}

export interface ActiveBackupJob {
  jobId: string;
  type: BackupJobType;
  operation: string | null;
  status: ActiveJobStatus;
  startedAt: string | null;
}

/** The oldest active backup job, the one holding the backup slot, or null. */
export async function readActiveBackupJob(): Promise<ActiveBackupJob | null> {
  const [row] = await db
    .select({
      id: adminJob.id,
      type: adminJob.type,
      status: adminJob.status,
      payload: adminJob.payload,
      startedAt: adminJob.startedAt,
    })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...BACKUP_JOB_TYPES]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
      ),
    )
    .orderBy(asc(adminJob.createdAt))
    .limit(1);
  if (!row) return null;
  const operation =
    typeof row.payload === "object" && row.payload !== null
      ? (row.payload as { operation?: unknown }).operation
      : undefined;
  return {
    jobId: row.id,
    type: row.type as BackupJobType,
    operation: typeof operation === "string" ? operation : null,
    status: row.status as ActiveJobStatus,
    startedAt: row.startedAt?.toISOString() ?? null,
  };
}
