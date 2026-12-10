import { BACKUP_STORE_JOB_TYPES } from "@openmapx/core/jobs";
import { jobRunner } from "./job-runner";

const BACKUP_STORE_JOB_LABELS: Record<(typeof BACKUP_STORE_JOB_TYPES)[number], string> = {
  "backup.schedule.run": "A scheduled backup",
};

/**
 * The 409 body naming the job that holds the agent's backup store, or null
 * when none is active. An operation that needs the store lock, such as a
 * manual backup operation, a prune or the backup before an extension update,
 * is refused with it up front; it would otherwise wait a minute for the lock
 * and then fail busy. A copy or a verification only reads, under a read
 * claim, and holds nothing back here.
 */
export async function backupStoreHolder(): Promise<{ error: string; jobId: string } | null> {
  for (const type of BACKUP_STORE_JOB_TYPES) {
    const active = await jobRunner.findActive(type);
    if (!active) continue;
    return {
      error: `${BACKUP_STORE_JOB_LABELS[type]} is running; try again when it has finished`,
      jobId: active.id,
    };
  }
  return null;
}
