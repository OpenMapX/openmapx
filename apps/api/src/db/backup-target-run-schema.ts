import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The outcome of the last retention run on each off-host backup target, from
 * a copy job or the periodic retention task alike, so every API process
 * decides `backup-copy-failed:<targetId>` from the same stored state. The
 * error is the target's message, never a credential.
 */
export const backupTargetRun = pgTable(
  "backup_target_run",
  {
    targetId: text("target_id").primaryKey(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    ok: boolean("ok").notNull(),
    error: text("error"),
  },
  (t) => [check("backup_target_run_error_length_check", sql`char_length(${t.error}) <= 1024`)],
);
