/**
 * What else is active while a long backup job ends early: a copy or a restore
 * test cut short by an update, or a copy cut by a configuration handoff, ends
 * with an interruption error instead of a failure of its own.
 */
import { readActiveJobs } from "./backup-job-reads";
import { updateActive } from "./backup-schedule";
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
