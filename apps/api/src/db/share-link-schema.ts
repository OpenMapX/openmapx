import { relations, sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema";

/**
 * A revocable public share link for a saved list or a route, or an invitation
 * that gives one account access to a list and is deleted when it is accepted.
 *
 * The raw token (returned once at mint/rotate) is never stored — only its
 * SHA-256. Revocation is a hard DELETE: a missing row is indistinguishable
 * from a never-existing one, and there is nothing to re-enable because the
 * token cannot be shown again.
 */
export const shareLink = pgTable(
  "share_link",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    userId: text("user_id").notNull(),
    /** SHA-256 of the raw token, base64url. Never the token itself. */
    tokenHash: text("token_hash").notNull().unique("share_link_token_hash_key"),
    targetType: text("target_type").notNull(), // "list" | "route"
    /**
     * saved_list.id for list shares (every mode — for a snapshot only to group
     * it for its owner, resolving never reads it); null for routes. Deliberately no
     * FK: a deleted list makes a live share resolve 404 while a snapshot
     * share keeps serving its frozen payload.
     */
    targetId: uuid("target_id"),
    mode: text("mode").notNull(), // "live" | "snapshot" | "invite"
    /** Owner-facing label captured at mint (list name / "A → B"). */
    label: text("label").notNull(),
    /** Frozen public payload for snapshot shares. */
    snapshot: jsonb("snapshot"),
    /** The format `snapshot` was written in; it selects the parser together
     * with `target_type`. Set exactly when `snapshot` is. */
    snapshotVersion: smallint("snapshot_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "share_link_user_id_fkey",
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    index("share_link_user_id_idx").on(table.userId),
    index("share_link_expires_at_idx")
      .on(table.expiresAt)
      .where(sql`${table.expiresAt} is not null`),
    check("share_link_target_type_check", sql`${table.targetType} in ('list','route')`),
    check("share_link_mode_check", sql`${table.mode} in ('live','snapshot','invite')`),
    // A route share is always a frozen snapshot with no target; a list share
    // always names its list; only a snapshot share carries a payload.
    check(
      "share_link_route_shape_check",
      sql`${table.targetType} <> 'route' or (${table.targetId} is null and ${table.mode} = 'snapshot')`,
    ),
    check(
      "share_link_list_target_check",
      sql`${table.targetType} <> 'list' or ${table.targetId} is not null`,
    ),
    check(
      "share_link_snapshot_check",
      sql`(${table.mode} = 'snapshot') = (${table.snapshot} is not null)`,
    ),
    check(
      "share_link_snapshot_version_check",
      sql`(${table.snapshot} is null) = (${table.snapshotVersion} is null) and (${table.snapshotVersion} is null or ${table.snapshotVersion} = 1)`,
    ),
  ],
);

export const shareLinkRelations = relations(shareLink, ({ one }) => ({
  user: one(user, { fields: [shareLink.userId], references: [user.id] }),
}));
