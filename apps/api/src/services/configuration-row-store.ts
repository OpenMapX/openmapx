import { and, eq, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import {
  type AdministrativeConfigurationWriter,
  administrativeConfigurationState,
  type ConfigurationWriteTransaction,
} from "./administrative-configuration-writer";
import {
  type CandidateState,
  guaranteed,
  type ValidatedConfigurationCandidate,
  validatedConfigurationCandidateState,
} from "./configuration-candidate";
import {
  isStagedMigrationParticipant,
  stagedMigrationPatch,
} from "./configuration-migration/participant";
import { assertRowReceiptBudget, rowVersion, savedRowIntents } from "./configuration-row-plan";
import type { ConfigurationSavedRow } from "./configuration-saved-rows";
import { ownerExtensionOf } from "./extension-component-ownership";
import { readCurrentExtensionSettingRows } from "./extension-setting-rows";
import { credentialRefusal } from "./service-credential-policy";
import { PLATFORM_CONFIGURATION_SETTING } from "./setting-defs";

async function readSavedRowVersions(
  tx: ConfigurationWriteTransaction,
  state: CandidateState,
): Promise<ConfigurationSavedRow[]> {
  // Same transaction/physical connection as the writes. No values or secret
  // hashes enter the checkpoint; versions belong to this actual SQL outcome.
  // Each row is identified by its natural key: the owner, and for a secret its key.
  const serviceRows = await tx
    .select({
      ownerId: schema.serviceConfig.serviceId,
      rowVersion: sql<string>`xmin::text`,
    })
    .from(schema.serviceConfig);
  const integrationRows = await tx
    .select({
      ownerId: schema.integrationConfig.integrationId,
      rowVersion: sql<string>`xmin::text`,
    })
    .from(schema.integrationConfig);
  const serviceSecrets = await tx
    .select({
      ownerId: schema.serviceSecret.serviceId,
      key: schema.serviceSecret.key,
      rowVersion: sql<string>`xmin::text`,
    })
    .from(schema.serviceSecret);
  const integrationSecrets = await tx
    .select({
      ownerId: schema.integrationSecret.integrationId,
      key: schema.integrationSecret.key,
      rowVersion: sql<string>`xmin::text`,
    })
    .from(schema.integrationSecret);
  const intents = savedRowIntents(state);
  const platformRows = intents.some((row) => row.kind === "platform")
    ? await tx
        .select({
          ownerId: sql<string>`'platform'`,
          rowVersion: sql<string>`xmin::text`,
        })
        .from(schema.systemSetting)
        .where(eq(schema.systemSetting.key, PLATFORM_CONFIGURATION_SETTING))
    : [];
  const receipts = intents.map((intent) => {
    const rows =
      intent.kind === "platform"
        ? platformRows
        : intent.kind === "service-config"
          ? serviceRows
          : intent.kind === "integration-config"
            ? integrationRows
            : intent.kind === "service-secret"
              ? serviceSecrets
              : integrationSecrets;
    const key = intent.key;
    const matches = rows.filter(
      (row) => row.ownerId === intent.ownerId && (!key || ("key" in row && row.key === key)),
    );
    if (intent.state === "absent") {
      if (matches.length) throw Error("Configuration deletion receipt conflict");
      return { ...intent, rowVersion: null };
    }
    const [match] = matches;
    if (matches.length !== 1 || !match || !/^\d{1,10}$/.test(match.rowVersion))
      throw Error("Configuration saved row receipt conflict");
    return { ...intent, rowVersion: match.rowVersion };
  });
  assertRowReceiptBudget(receipts);
  return receipts;
}

export async function persistOverlay(
  tx: ConfigurationWriteTransaction,
  candidate: ValidatedConfigurationCandidate,
) {
  const state = validatedConfigurationCandidateState(candidate);
  const writer = administrativeConfigurationState(state.writer);
  const context = writer.transactionContext;
  if (!context || writer.connection !== tx || writer.transactionMode !== "write")
    throw Error("Configuration write transaction unavailable");
  if (!state.rows || !state.sourceRows) throw Error("Original prospective desired state required");
  if (state.overlay.purpose === "service-secret") {
    // An extension setting can be inserted under a different request lock.
    // Close the read/insert gap for the short SQL save only. Fail on contention
    // instead of waiting with maintenance held. No host calls run under these locks.
    await tx.execute(
      sql`LOCK TABLE ${schema.installedExtension}, ${schema.installedExtensionComponent}, ${schema.extensionSetting} IN SHARE MODE NOWAIT`,
    );
    const settings = await readCurrentExtensionSettingRows(tx);
    for (const change of state.overlay.changes) {
      if (change.kind !== "service-secret") throw Error("Expected service credential");
      const service = context.services.find((entry) => entry.manifest.id === change.serviceId);
      if (!service || (await credentialRefusal(service, change.key, settings)))
        throw Error("Managed credential cannot be changed directly");
      if (change.action === "delete") {
        const prior = context.serviceSecretRows.find(
          (row) => row.serviceId === change.serviceId && row.key === change.key,
        );
        if (
          prior &&
          prior.ownerExtensionId !== (await ownerExtensionOf("service", change.serviceId, tx))
        )
          throw Error("Service credential ownership changed");
      }
    }
  }
  const one = (rows: unknown[]) => {
    if (rows.length !== 1) throw Error("Configuration row ownership conflict");
  };
  const touched = new Set<string>();
  for (const change of state.overlay.changes) {
    if (change.kind === "service-config") {
      const row = guaranteed(
        state.rows.serviceRows.find((row) => row.serviceId === change.serviceId),
        "service row",
      );
      if (touched.has(`s:${row.serviceId}`)) continue;
      touched.add(`s:${row.serviceId}`);
      const prior = state.sourceRows.serviceRows.find((item) => item.serviceId === row.serviceId);
      if (prior)
        one(
          await tx
            .update(schema.serviceConfig)
            .set({ config: row.config, updatedAt: new Date() })
            .where(
              and(
                eq(schema.serviceConfig.serviceId, prior.serviceId),
                sql`xmin::text = ${rowVersion(prior)}`,
              ),
            )
            .returning({ serviceId: schema.serviceConfig.serviceId }),
        );
      else
        one(
          await tx
            .insert(schema.serviceConfig)
            .values({
              serviceId: row.serviceId,
              config: row.config,
              ownerExtensionId: await ownerExtensionOf("service", row.serviceId, tx),
            })
            .onConflictDoNothing()
            .returning({ serviceId: schema.serviceConfig.serviceId }),
        );
    } else if (change.kind === "integration-config") {
      if (touched.has(`i:${change.integrationId}`)) continue;
      touched.add(`i:${change.integrationId}`);
      await saveIntegrationConfigRow(tx, change, state.rows, state.sourceRows);
    } else if (change.kind === "service-secret") {
      const owner = administrativeConfigurationState(state.writer);
      if (
        owner.participant?.managedServiceSecretKeys.some(
          (entry) => entry.serviceId === change.serviceId && entry.key === change.key,
        )
      ) {
        const { transitParticipantPatch } = await import("./transit-feed-credential-participant");
        await persistPreparedFeedCredentialPatch({
          patch: isStagedMigrationParticipant(owner.participant, state.writer)
            ? stagedMigrationPatch(state.writer)
            : transitParticipantPatch(owner.participant, state.writer),
          candidate,
          writer: state.writer,
        });
        continue;
      }
      const prior = state.sourceRows.serviceSecretRows.find(
        (row) => row.serviceId === change.serviceId && row.key === change.key,
      );
      const where =
        prior &&
        and(
          eq(schema.serviceSecret.serviceId, prior.serviceId),
          eq(schema.serviceSecret.key, prior.key),
          sql`xmin::text = ${rowVersion(prior)}`,
        );
      const returned = { key: schema.serviceSecret.key };
      if (change.action === "delete") {
        if (prior) one(await tx.delete(schema.serviceSecret).where(where).returning(returned));
      } else {
        const row = guaranteed(
          state.rows.serviceSecretRows.find(
            (row) => row.serviceId === change.serviceId && row.key === change.key,
          ),
          "service secret row",
        );
        if (prior)
          one(
            await tx
              .update(schema.serviceSecret)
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
          one(
            await tx
              .insert(schema.serviceSecret)
              .values({
                ...row,
                ownerExtensionId: await ownerExtensionOf("service", row.serviceId, tx),
              })
              .onConflictDoNothing()
              .returning(returned),
          );
      }
    } else if (change.kind === "integration-secret") {
      await saveIntegrationSecretRow(tx, change, state.rows, state.sourceRows);
    }
  }
  return readSavedRowVersions(tx, state);
}

type IntegrationRows = Pick<
  NonNullable<CandidateState["sourceRows"]>,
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

/** Fixed managed-key dispatch over THIS producer's nominal candidate, inside its original transaction. */
async function persistPreparedFeedCredentialPatch(input: {
  patch: import("./transit-feed-credential-participant").PreparedFeedCredentialPatch;
  candidate: ValidatedConfigurationCandidate;
  writer: AdministrativeConfigurationWriter;
}): Promise<{ credentialsRevision: string }> {
  const state = validatedConfigurationCandidateState(input.candidate);
  if (state.writer !== input.writer) throw Error("Original transit credential candidate required");
  const { persistPreparedFeedCredentialRow } = await import(
    "./transit-feed-credential-participant"
  );
  return persistPreparedFeedCredentialRow({ ...input, candidateState: state });
}
