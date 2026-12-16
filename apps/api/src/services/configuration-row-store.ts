import { and, eq, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import type {
  AdministrativeConfigurationReadContext,
  ConfigurationWriteTransaction,
} from "./administrative-configuration-writer";
import { guaranteed } from "./configuration-candidate";
import { ownerExtensionOf } from "./extension-component-ownership";

function rowVersion(row: object): string {
  const version = (row as { _rowVersion?: unknown })._rowVersion;
  if (typeof version !== "string" || !/^\d{1,10}$/.test(version))
    throw Error("Configuration row version unavailable");
  return version;
}

type IntegrationRows = Pick<
  AdministrativeConfigurationReadContext,
  "integrationRows" | "integrationSecretRows"
>;
/** A row changed since it was read: the save is a conflict, never a partial write. */
export class ConfigurationRowConflict extends Error {
  constructor() {
    super("Configuration row ownership conflict");
  }
}
function exactlyOne(rows: unknown[]) {
  if (rows.length !== 1) throw new ConfigurationRowConflict();
}

/** Writes an integration's desired configuration row, provided the row is still
 * the version it was read at (or still absent). */
export async function saveIntegrationConfigRow(
  tx: ConfigurationWriteTransaction,
  change: { integrationId: string },
  desired: IntegrationRows,
  read: IntegrationRows,
): Promise<void> {
  const row = guaranteed(
    desired.integrationRows.find((row) => row.integrationId === change.integrationId),
    "integration row",
  );
  const prior = read.integrationRows.find((item) => item.integrationId === row.integrationId);
  if (prior)
    exactlyOne(
      await tx
        .update(schema.integrationConfig)
        .set({ config: row.config, updatedAt: new Date() })
        .where(
          and(
            eq(schema.integrationConfig.integrationId, prior.integrationId),
            sql`xmin::text = ${rowVersion(prior)}`,
          ),
        )
        .returning({ integrationId: schema.integrationConfig.integrationId }),
    );
  else
    exactlyOne(
      await tx
        .insert(schema.integrationConfig)
        .values({
          integrationId: row.integrationId,
          config: row.config,
          ownerExtensionId: await ownerExtensionOf("integration", row.integrationId, tx),
        })
        .onConflictDoNothing()
        .returning({ integrationId: schema.integrationConfig.integrationId }),
    );
}

/** Writes or deletes an integration's encrypted vault entry, provided the entry is
 * still the version it was read at (or still absent). */
export async function saveIntegrationSecretRow(
  tx: ConfigurationWriteTransaction,
  change: { integrationId: string; key: string; action: "set" | "delete" },
  desired: IntegrationRows,
  read: IntegrationRows,
): Promise<void> {
  const prior = read.integrationSecretRows.find(
    (row) => row.integrationId === change.integrationId && row.key === change.key,
  );
  const where =
    prior &&
    and(
      eq(schema.integrationSecret.integrationId, prior.integrationId),
      eq(schema.integrationSecret.key, prior.key),
      sql`xmin::text = ${rowVersion(prior)}`,
    );
  const returned = { key: schema.integrationSecret.key };
  if (change.action === "delete") {
    if (prior)
      exactlyOne(await tx.delete(schema.integrationSecret).where(where).returning(returned));
    return;
  }
  const row = guaranteed(
    desired.integrationSecretRows.find(
      (row) => row.integrationId === change.integrationId && row.key === change.key,
    ),
    "integration secret row",
  );
  if (prior)
    exactlyOne(
      await tx
        .update(schema.integrationSecret)
        .set({
          ciphertext: row.ciphertext,
          iv: row.iv,
          tag: row.tag,
          keyVersion: row.keyVersion,
          updatedAt: new Date(),
        })
        .where(where)
        .returning(returned),
    );
  else
    exactlyOne(
      await tx
        .insert(schema.integrationSecret)
        .values({
          ...row,
          ownerExtensionId: await ownerExtensionOf("integration", row.integrationId, tx),
        })
        .onConflictDoNothing()
        .returning(returned),
    );
}
