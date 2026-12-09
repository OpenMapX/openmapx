import { compactErasureJournal } from "@openmapx/core/erasure-journal";
import { readBackupRetentionDays } from "./backup-status";

const DAY_MS = 86_400_000;
/** Days the journal keeps beyond the backup retention, for a backup restored at the end of its life. */
const JOURNAL_MARGIN_DAYS = 7;

/**
 * Compacts the erasure journal to the backup retention the operations agent
 * applies, plus a week, read afresh at each run. When the agent's value is
 * not known it skips: the configured value may be shorter than the one the
 * agent still applies to the backups it keeps, so the journal keeps more,
 * never less. Returns whether it compacted.
 */
export async function compactErasureJournalToBackupRetention(input: {
  path: string;
  readKey: () => Uint8Array;
  now?: () => Date;
}): Promise<boolean> {
  const retention = await readBackupRetentionDays();
  if (retention.source !== "agent") return false;
  const now = (input.now ?? (() => new Date()))();
  compactErasureJournal(
    input.path,
    input.readKey(),
    new Date(now.getTime() - (retention.days + JOURNAL_MARGIN_DAYS) * DAY_MS),
  );
  return true;
}
