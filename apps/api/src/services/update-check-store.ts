/**
 * The scheduled update check's row, the active jobs it waits for, the jobs
 * and setup time its attention items read, and the saved platform
 * configuration its summary falls back to.
 */
import { ACTIVE_JOB_STATUSES, type AdminJobType } from "@openmapx/core/jobs";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { user } from "../db/auth-schema";
import { platformUpdateCheck } from "../db/platform-update-check-schema";
import { systemSetting } from "../db/schema";
import { PLATFORM_CONFIGURATION_SETTING } from "./setting-defs";
import { type LastConverge, lastConvergeFromJob } from "./update-attention";

const ROW_ID = 1;

export interface UpdateCheckRow {
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastReportedUpdateId: string | null;
  resolveOperationKey: string | null;
}

/** The row, or null before the first check wrote it. */
export async function readUpdateCheck(): Promise<UpdateCheckRow | null> {
  const [row] = await db
    .select({
      lastAttemptAt: platformUpdateCheck.lastAttemptAt,
      lastSuccessAt: platformUpdateCheck.lastSuccessAt,
      lastError: platformUpdateCheck.lastError,
      lastReportedUpdateId: platformUpdateCheck.lastReportedUpdateId,
      resolveOperationKey: platformUpdateCheck.resolveOperationKey,
    })
    .from(platformUpdateCheck)
    .where(eq(platformUpdateCheck.id, ROW_ID));
  return row ?? null;
}

/** Writes the given fields, creating the row when it is missing. */
export async function writeUpdateCheck(fields: Partial<UpdateCheckRow>): Promise<void> {
  await db
    .insert(platformUpdateCheck)
    .values({ id: ROW_ID, ...fields })
    .onConflictDoUpdate({ target: platformUpdateCheck.id, set: fields });
}

/** The stored platform configuration document, unparsed, or undefined when none is saved. */
export async function readSavedPlatformConfiguration(): Promise<unknown> {
  const [row] = await db
    .select({ value: systemSetting.value })
    .from(systemSetting)
    .where(eq(systemSetting.key, PLATFORM_CONFIGURATION_SETTING));
  return row?.value ?? undefined;
}

const RECOVERY_JOB_TYPES = ["system.update", "system.converge", "system.revert"] as const;
const MAX_RECOVERY_JOBS = 16;

/** The active update, converge and revert jobs whose observation is `recovery_required`, oldest first. */
export async function readRecoveryJobs(): Promise<
  Array<{ id: string; type: (typeof RECOVERY_JOB_TYPES)[number] }>
> {
  const rows = await db
    .select({ id: adminJob.id, type: adminJob.type })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...RECOVERY_JOB_TYPES]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
        sql`${adminJob.result}->'observation'->>'reason' = 'recovery_required'`,
      ),
    )
    .orderBy(asc(adminJob.createdAt))
    .limit(MAX_RECOVERY_JOBS);
  return rows.flatMap((row) =>
    (RECOVERY_JOB_TYPES as readonly string[]).includes(row.type)
      ? [{ id: row.id, type: row.type as (typeof RECOVERY_JOB_TYPES)[number] }]
      : [],
  );
}

/** The newest `system.converge` that succeeded or failed, read by {@link lastConvergeFromJob}. */
export async function readLastConverge(): Promise<LastConverge | null> {
  const [row] = await db
    .select({ id: adminJob.id, status: adminJob.status, result: adminJob.result })
    .from(adminJob)
    .where(
      and(eq(adminJob.type, "system.converge"), inArray(adminJob.status, ["succeeded", "failed"])),
    )
    .orderBy(sql`${adminJob.finishedAt} DESC NULLS LAST`, desc(adminJob.createdAt))
    .limit(1);
  return row ? lastConvergeFromJob(row) : null;
}

/** When the instance was set up: its first account's creation, or null before one exists. */
export async function readInstalledAt(): Promise<Date | null> {
  const [row] = await db
    .select({ at: sql<Date | null>`min(${user.createdAt})`.mapWith(user.createdAt) })
    .from(user);
  return row?.at ?? null;
}

/** Whether a job of one of the types is queued or running. */
export async function activeJobOfTypes(types: readonly AdminJobType[]): Promise<boolean> {
  const rows = await db
    .select({ id: adminJob.id })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...types]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
