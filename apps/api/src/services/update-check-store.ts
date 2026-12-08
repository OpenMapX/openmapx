/**
 * The scheduled update check's row, the active jobs it waits for, and the
 * saved platform configuration its summary falls back to.
 */
import { ACTIVE_JOB_STATUSES, type AdminJobType } from "@openmapx/core/jobs";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { platformUpdateCheck } from "../db/platform-update-check-schema";
import { systemSetting } from "../db/schema";
import { PLATFORM_CONFIGURATION_SETTING } from "./setting-defs";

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
