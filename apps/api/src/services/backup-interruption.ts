/**
 * What else is active while a long backup job ends early: a copy or a restore
 * test cut short by an update, or a copy cut by a configuration handoff, a
 * restore or the deletion of its backup, ends with an interruption error
 * instead of a failure of its own.
 */
import { readActiveJobs } from "./backup-job-reads";
import { updateActive } from "./backup-schedule";
import { readBackupInventory } from "./backup-status";
import { readReleaseStatus } from "./release-status";

/**
 * What is active now, read afresh: an update (an unreadable status or job
 * table counts as one), else a configuration handoff, else nothing.
 */
export async function activeBackupInterruption(): Promise<"update" | "handoff" | null> {
  try {
    const [activeJobs, status] = await Promise.all([
      readActiveJobs(),
      readReleaseStatus({ maxAgeMs: 0 }),
    ]);
    if (updateActive({ activeJobs, releaseOpen: "unavailable" in status ? null : status.open }))
      return "update";
    return activeJobs.some((job) => job.type === "platform.apply") ? "handoff" : null;
  } catch {
    return "update";
  }
}

const isRestoreJob = (job: { type: string; payload: unknown }) =>
  job.type === "backup.operation.run" &&
  typeof job.payload === "object" &&
  job.payload !== null &&
  (job.payload as { operation?: unknown }).operation === "restore";

/**
 * What cut a stream of `name` short, read afresh: a restore ends every read
 * of a backup, and a prune ends the reads of the backups it deletes. A
 * restore job still active names the restore; `name` missing from the agent's
 * inventory names the deletion. Null when neither shows, or neither can be
 * read, so the cut counts as the reader's own failure.
 */
export async function backupStreamCutBy(name: string): Promise<"restore" | "deletion" | null> {
  try {
    if ((await readActiveJobs()).some(isRestoreJob)) return "restore";
  } catch {
    // An unreadable job table proves nothing; the inventory may still tell.
  }
  try {
    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    return inventory.backups.some((backup) => backup.backupId === name) ? null : "deletion";
  } catch {
    return null;
  }
}
