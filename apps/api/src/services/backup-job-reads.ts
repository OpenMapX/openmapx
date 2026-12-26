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
import { readBackupScheduleOrigin, readScheduleObservation } from "./backup-schedule-observation";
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

/** The newest finished copy that no restart or update cut short, or null. */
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

/**
 * Where the stale reading starts for an instance with neither a restorable
 * instance backup nor a scheduled run: the later of the oldest recorded job,
 * or the database setup when no job is recorded, and when the daily backup
 * resumed, so switching the schedule on over old job history gives the first
 * slot its time. Null when neither start is known or the last observation
 * still says the schedule is off.
 */
export async function readStaleFallbackSince(): Promise<string | null> {
  const [oldestJob, schedule, setup] = await Promise.all([
    readOldestJobCreatedAt(),
    readScheduleObservation(),
    readBackupScheduleOrigin(),
  ]);
  const start = oldestJob ?? setup?.toISOString() ?? null;
  if (start === null || schedule?.enabled === false) return null;
  if (schedule === null) return start;
  return Date.parse(schedule.since) > Date.parse(start) ? schedule.since : start;
}

/** When the newest failed scheduled run finished, or null. */
export async function readLastFailedCreateAt(): Promise<string | null> {
  const [row] = await db
    .select({ finishedAt: adminJob.finishedAt })
    .from(adminJob)
    .where(and(eq(adminJob.type, "backup.schedule.run"), eq(adminJob.status, "failed")))
    .orderBy(desc(sql`coalesce(${adminJob.finishedAt}, ${adminJob.createdAt})`))
    .limit(1);
  return row?.finishedAt?.toISOString() ?? null;
}

export interface BackupCreateRun {
  jobId: string;
  outcome: "succeeded" | "failed" | "recovery_required";
  at: string;
}

/** The newest scheduled run that ended or waits for recovery, or null. */
export async function readLastCreateRun(): Promise<BackupCreateRun | null> {
  const [row] = await db
    .select(tickJobColumns)
    .from(adminJob)
    .where(and(eq(adminJob.type, "backup.schedule.run"), finishedOrParked()))
    .orderBy(...newestFirst)
    .limit(1);
  if (!row) return null;
  return {
    jobId: row.id,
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
  return {
    jobId: row.id,
    type: row.type as BackupJobType,
    status: row.status as ActiveJobStatus,
    startedAt: row.startedAt?.toISOString() ?? null,
  };
}
