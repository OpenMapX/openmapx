import { foreignKey, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { installedExtension } from "./installed-extension-schema";

// Host-only credentials are never part of integration settings or SDK vault reads.
export const remoteBindingSecret = pgTable(
  "remote_binding_secret",
  {
    bindingKey: text("binding_key").primaryKey(),
    extensionId: text("extension_id").notNull(),
    integrationId: text("integration_id").notNull(),
    setting: text("setting").notNull(),
    declaration: text("declaration").notNull(),
    generation: uuid("generation").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    tag: text("tag").notNull(),
    keyVersion: integer("key_version").notNull(),
  },
  (table) => [
    foreignKey({
      name: "remote_binding_secret_extension_id_fkey",
      columns: [table.extensionId],
      foreignColumns: [installedExtension.id],
    }).onDelete("cascade"),
    index("remote_binding_secret_extension_id_idx").on(table.extensionId),
  ],
);
