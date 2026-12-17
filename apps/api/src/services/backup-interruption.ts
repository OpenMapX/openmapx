import { readBackupInventory } from "./backup-status";
import { readReleaseStatus } from "./release-status";

/**
 * What is active now, read afresh: an unreadable status counts as an update.
 */
export async function activeBackupInterruption(): Promise<"update" | null> {
  try {
    const status = await readReleaseStatus({ maxAgeMs: 0 });
    if ("unavailable" in status || status.open || status.releaseLeaseHeld) return "update";
    return null;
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
