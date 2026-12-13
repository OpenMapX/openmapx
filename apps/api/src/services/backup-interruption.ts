/**
 * What else is active while a long backup job ends early: a copy or a restore
 * test cut short by an update, or a copy cut by a configuration handoff or the
 * deletion of its backup, ends with an interruption error instead of a failure
 * of its own.
 */
import { readActiveJobs } from "./backup-job-reads";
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
    if ("unavailable" in status || status.open || status.releaseLeaseHeld) return "update";
    return activeJobs.some((job) => job.type === "platform.apply") ? "handoff" : null;
  } catch {
    return "update";
  }
}

/**
 * What cut a stream of `name` short, read afresh: a prune ends the reads of
 * the backups it deletes, so `name` missing from the agent's inventory names
 * the deletion. Null when it is still listed, or the inventory cannot be
 * read, so the cut counts as the reader's own failure.
 */
export async function backupStreamCutBy(name: string): Promise<"deletion" | null> {
  try {
    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    return inventory.backups.some((backup) => backup.backupId === name) ? null : "deletion";
  } catch {
    return null;
  }
}
