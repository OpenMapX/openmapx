import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const installedIntegration = pgTable("installed_integration", {
  id: text("id").primaryKey(),
  repository: text("repository").notNull(),
  installedVersion: text("installed_version").notNull(),
  installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  // Recovery only commits the pending child transaction that matches this row.
  lastTransactionId: text("last_transaction_id").notNull(),
});
