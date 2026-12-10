import { sql } from "drizzle-orm";
import { check, pgTable, smallint, text, timestamp } from "drizzle-orm/pg-core";

/**
 * A restore's replay marker: present from the swap that brings a restored
 * platform database in until its retained erasure requests are replayed and
 * the jobs it caught in progress are closed. The API and data-manager refuse
 * to start while it holds a row. Every backup carries the table, and later
 * releases' restores write and clear it in an earlier release's database, so
 * its columns and CHECK never change.
 */
export const restoreReplayPending = pgTable(
  "restore_replay_pending",
  {
    id: smallint("id").primaryKey(),
    backup: text("backup").notNull(),
    restoredAt: timestamp("restored_at", { withTimezone: true }).notNull(),
  },
  (t) => [check("restore_replay_pending_singleton_check", sql`${t.id} = 1`)],
);
