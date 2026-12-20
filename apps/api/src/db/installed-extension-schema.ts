import type { ApprovedGrants } from "@openmapx/core/api-contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// An installed Extension *bundle* — the parent record that ties together the
// per-component substrate (installed_integration rows + service_repository rows)
// so a bundle installs/updates/removes as one version-coupled unit. A degenerate
// single-component extension is the common case (a lone integration or service).
export const installedExtension = pgTable(
  "installed_extension",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    // Catalog/source URL the bundle was resolved from (null for raw-URL installs).
    sourceUrl: text("source_url"),
    // Effective trust tier resolved at install: built-in | verified | community.
    sourceTrust: text("source_trust").notNull().default("community"),
    lastOperationId: text("last_operation_id").notNull(),
    installedVersion: text("installed_version").notNull(),
    // Snapshot of the resolved extension.json we installed (what to remove/update).
    manifest: jsonb("manifest").notNull(),
    installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    // Keyed by service id: an approval is one decision about the whole
    // extension. The agent's record is authoritative; this row is the panel's.
    // Each value is a list of distinct grants in code-unit order.
    approvedGrants: jsonb("approved_grants").$type<ApprovedGrants>().notNull().default({}),
  },
  (table) => [
    check(
      "installed_extension_source_trust_check",
      sql`${table.sourceTrust} in ('built-in','verified','community')`,
    ),
    // installed_extension_approved_grants_check is in the custom migration: it
    // calls a function, and the baseline creates this table before any function.
  ],
);

// One row per component an extension installed, linking to the per-component
// substrate (installed_integration.id for integrations, the service id for
// services). Lets uninstall remove exactly what the extension placed.
export const installedExtensionComponent = pgTable(
  "installed_extension_component",
  {
    extensionId: text("extension_id").notNull(),
    kind: text("kind").notNull(), // "integration" | "service"
    componentId: text("component_id").notNull(),
    // Pins of what was installed; which component kinds carry them is decided
    // where components are installed. A service whose manifest names no digest
    // has none.
    resolvedCommit: text("resolved_commit"),
    imageDigest: text("image_digest"),
  },
  (table) => [
    primaryKey({
      name: "installed_extension_component_pkey",
      columns: [table.extensionId, table.kind, table.componentId],
    }),
    foreignKey({
      name: "installed_extension_component_extension_id_fkey",
      columns: [table.extensionId],
      foreignColumns: [installedExtension.id],
    }).onDelete("cascade"),
    check(
      "installed_extension_component_kind_check",
      sql`${table.kind} in ('integration','service')`,
    ),
    // One installed component belongs to exactly one extension. Without this a
    // second extension could claim a component another extension installed and
    // then remove or reconfigure it.
    uniqueIndex("installed_extension_component_kind_component_id_key").on(
      table.kind,
      table.componentId,
    ),
    check(
      "installed_extension_component_resolved_commit_check",
      sql`${table.resolvedCommit} ~ '^[a-f0-9]{40}$'`,
    ),
    check(
      "installed_extension_component_image_digest_check",
      sql`${table.imageDigest} ~ '^sha256:[a-f0-9]{64}$'`,
    ),
  ],
);

export type InstalledExtensionRow = typeof installedExtension.$inferSelect;
export type InstalledExtensionComponentRow = typeof installedExtensionComponent.$inferSelect;
