/**
 * The backup jobs as the backup tick reads them from `admin_job`. A run is
 * "parked" while it waits for recovery
 * (`result.observation.reason = 'recovery_required'`); every terminal write
 * drops that observation.
 */
import { ACTIVE_JOB_STATUSES, type JobStatus } from "@openmapx/core/jobs";
import { and, desc, eq, gte, inArray, min, or, type SQL, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";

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

/** When the oldest job still in the table was created, or null when there is none. */
export async function readOldestJobCreatedAt(): Promise<string | null> {
  const [row] = await db.select({ at: min(adminJob.createdAt) }).from(adminJob);
  return row?.at ? new Date(row.at).toISOString() : null;
}
