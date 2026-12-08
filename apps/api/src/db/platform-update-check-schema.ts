import { sql } from "drizzle-orm";
import { check, pgTable, smallint, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The scheduled update check's one row: when it last asked the release
 * registry, when that last succeeded, the last error, the update whose
 * outcome was last reported, and the key of a resolve still in flight, so a
 * restarted API looks that operation up instead of sending another.
 */
export const platformUpdateCheck = pgTable(
  "platform_update_check",
  {
    id: smallint("id").primaryKey(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastError: text("last_error"),
    lastReportedUpdateId: text("last_reported_update_id"),
    resolveOperationKey: text("resolve_operation_key"),
  },
  (t) => [check("platform_update_check_singleton_check", sql`${t.id} = 1`)],
);
