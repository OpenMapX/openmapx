import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { attentionObservation } from "../db/attention-item-schema";

export const SCHEDULE_OBSERVATION = "backup-schedule";

/**
 * Remember only the last transition needed for the stale alert. A first
 * sighting of an already active schedule must never postpone an overdue alert.
 */
export async function observeBackupSchedule(enabled: boolean, now: Date, database = db) {
  const values = { since: now, updatedAt: now, data: { enabled } };
  if (!enabled) {
    await database
      .insert(attentionObservation)
      .values({ key: SCHEDULE_OBSERVATION, ...values })
      .onConflictDoUpdate({
        target: attentionObservation.key,
        set: values,
        setWhere: eq(attentionObservation.data, { enabled: true }),
      });
    return;
  }
  await database
    .update(attentionObservation)
    .set(values)
    .where(
      and(
        eq(attentionObservation.key, SCHEDULE_OBSERVATION),
        eq(attentionObservation.data, { enabled: false }),
      ),
    );
}

/**
 * Distinguish a missing history from an observed stop. A resumed schedule
 * may still be waiting for its first successful write.
 */
export async function readScheduleObservation(database = db) {
  const [row] = await database
    .select({ at: attentionObservation.since, data: attentionObservation.data })
    .from(attentionObservation)
    .where(eq(attentionObservation.key, SCHEDULE_OBSERVATION))
    .limit(1);
  if (typeof row?.data?.enabled !== "boolean") return null;
  return { enabled: row.data.enabled, since: row.at.toISOString() };
}
