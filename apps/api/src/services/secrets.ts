import { services as shared } from "@openmapx/core/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "../db";
import { extensionSetting, integrationSecret } from "../db/schema";
import { processLogger } from "../process-logger";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
} from "./administrative-configuration-context";
import { currentExtensionSettingRows } from "./extension-setting-rows";
import { readGeneratedKeyFile } from "./generated-key-file";

export const { SECRETS_KEY_VERSION, SecretDecryptionError } = shared;
export type SealedSecret = shared.SealedSecret;

const KEY_FILE_VARIABLE = "OPENMAPX_SECRETS_KEY_FILE";
const KEY_UID_VARIABLE = "OPENMAPX_SECRETS_KEY_UID";
const KEY_VARIABLE = "OPENMAPX_SECRETS_KEY";
const KEY_FORMAT =
  "32 random bytes as 43 base64url characters, the format `openmapx compose render` " +
  "generates; the former 64-character hex format is not accepted";

/** The secrets key is absent, unreadable or not in the one accepted format. */
export class SecretsKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretsKeyError";
  }
}

function decodeSecretsKey(value: string, origin: string): Buffer {
  const decoded = Buffer.from(value, "base64url");
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(value) ||
    decoded.length !== 32 ||
    decoded.toString("base64url") !== value
  ) {
    throw new SecretsKeyError(`${origin} must hold ${KEY_FORMAT}`);
  }
  return decoded;
}

let cachedKey: { source: string; key: Buffer } | undefined;

/**
 * The API's secrets key. A rendered deployment mounts the file
 * `openmapx compose render` generated and names it in
 * OPENMAPX_SECRETS_KEY_FILE; development without a render may put the same
 * value in OPENMAPX_SECRETS_KEY. The key is read once per source.
 */
function getSecretsKey(): Buffer {
  const path = process.env[KEY_FILE_VARIABLE]?.trim() ?? "";
  const inline = process.env[KEY_VARIABLE]?.trim() ?? "";
  if (path && inline) {
    throw new SecretsKeyError(
      `Set either ${KEY_FILE_VARIABLE} or ${KEY_VARIABLE}, not both; a rendered deployment uses the key file`,
    );
  }
  if (!path && !inline) {
    throw new SecretsKeyError(
      `The secrets key is not configured: run \`openmapx compose render\`, which generates it and gives the api service ${KEY_FILE_VARIABLE}`,
    );
  }
  const source = path ? `file:${path}` : `env:${inline}`;
  if (cachedKey?.source === source) return cachedKey.key;
  let key: Buffer;
  if (path) {
    // The render's own rule: exact bytes, one link, mode 0444, the deployment's owner.
    try {
      key = readGeneratedKeyFile(path, "Secrets key file", process.env[KEY_UID_VARIABLE]);
    } catch (error) {
      throw new SecretsKeyError(
        `${(error as Error).message} (${KEY_FILE_VARIABLE}). It must hold ${KEY_FORMAT}, with no newline; restore it byte for byte or run \`openmapx compose render\` to generate it`,
      );
    }
  } else {
    key = decodeSecretsKey(inline, KEY_VARIABLE);
  }
  cachedKey = { source, key };
  return key;
}

/**
 * Why the secrets key cannot be used, or null when it can: the variable or
 * file rule that failed and how to fix it. Never includes key material.
 */
export function secretsKeyProblem(): string | null {
  try {
    getSecretsKey();
    return null;
  } catch (error) {
    return error instanceof SecretsKeyError ? error.message : "The secrets key cannot be read";
  }
}

export function isSecretsConfigured(): boolean {
  return secretsKeyProblem() === null;
}

/** Throws the reason the secrets key cannot be used, or returns. */
export function assertSecretsConfigured(): void {
  getSecretsKey();
}

/**
 * The additional authenticated data that binds a sealed value to the row that
 * holds it: `<table>:<row natural key>`. A ciphertext copied into another row
 * then fails to decrypt.
 */
export const secretAad = {
  remoteBinding: (key: string, generation: string) => `remote_binding_secret:${key}:${generation}`,
  systemSecret: (key: string) => `system_secret:${key}`,
  integrationSecret: (integrationId: string, key: string) =>
    `integration_secret:${integrationId}:${key}`,
  extensionSetting: shared.extensionSettingAad,
  personalTimelineConnection: (userId: string) => `personal_timeline_connection:${userId}`,
  configurationMigrationPreview: (id: string) => `configuration_migration_preview:${id}`,
  dataSubjectRequestLocator: (id: string) => `data_subject_request:${id}:locator`,
} as const;

export function encrypt(plaintext: string, aad: string) {
  return shared.sealSecret(getSecretsKey(), plaintext, aad);
}
export function decrypt(sealed: SealedSecret, aad: string) {
  if (sealed.keyVersion !== SECRETS_KEY_VERSION) throw new SecretDecryptionError();
  return shared.openSecret(getSecretsKey(), sealed, aad);
}

/**
 * The secret an extension setting holds for `key` of the integration, or null
 * when none manages it: the `extension_setting` row whose targets contain
 * `{ component: "integration:<id>", key }`. Re-exported by `extension-settings`;
 * it lives here so the vault's reader needs nothing from that module.
 */
export async function managedIntegrationSecret(
  integrationId: string,
  key: string,
): Promise<string | null> {
  // Every sealed row is a candidate: the stored targets lag behind an update
  // until its rows are staged again, and only what the installed manifest
  // declares now, as a secret, reaches the integration, as in the projection.
  const candidates = await db
    .select()
    .from(extensionSetting)
    .where(isNotNull(extensionSetting.ciphertext));
  const row = (await currentExtensionSettingRows(candidates)).find((current) =>
    current.targets.some(
      (target) =>
        "component" in target &&
        target.component === `integration:${integrationId}` &&
        target.key === key,
    ),
  );
  if (!row?.ciphertext || !row.iv || !row.tag || row.keyVersion === null) return null;
  return decrypt(
    { ciphertext: row.ciphertext, iv: row.iv, tag: row.tag, keyVersion: row.keyVersion },
    secretAad.extensionSetting(row.extensionId, row.key),
  );
}

export async function getSecret(integrationId: string, key: string): Promise<string | null> {
  try {
    // A key an extension setting manages is read from it, never from the vault.
    const managed = await managedIntegrationSecret(integrationId, key);
    if (managed !== null) return managed;
    const [row] = await db
      .select()
      .from(integrationSecret)
      .where(
        and(eq(integrationSecret.integrationId, integrationId), eq(integrationSecret.key, key)),
      )
      .limit(1);
    if (!row) return null;
    return decrypt(row, secretAad.integrationSecret(integrationId, key));
  } catch (err) {
    processLogger.warn(
      { component: "secrets", err, integrationId, secretKey: key },
      "Failed to retrieve a secret",
    );
    return null;
  }
}

export type IntegrationSecretRow = typeof integrationSecret.$inferSelect;

/** Decrypts a set of raw `integration_secret` rows for one integration, omitting corrupted rows. */
export function decryptVaultSecretRows(
  integrationId: string,
  rows: readonly Pick<IntegrationSecretRow, "key" | "ciphertext" | "iv" | "tag" | "keyVersion">[],
): Record<string, string> {
  if (rows.length === 0 || !isSecretsConfigured()) return {};
  const result: Record<string, string> = {};
  for (const row of rows) {
    try {
      result[row.key] = decrypt(row, secretAad.integrationSecret(integrationId, row.key));
    } catch (err) {
      processLogger.warn(
        { component: "secrets", err, integrationId, secretKey: row.key },
        "Failed to decrypt a secret",
      );
    }
  }
  return result;
}

/**
 * Bulk-loads all `integration_secret` rows grouped by integration id for
 * generation-wide config resolution. Returns an empty map without querying the
 * database when the secrets key is not configured.
 */
export async function loadAllVaultSecretRows(): Promise<Map<string, IntegrationSecretRow[]>> {
  if (!isSecretsConfigured()) return new Map();
  const rows = await db.select().from(integrationSecret);
  if (!Array.isArray(rows)) {
    throw new Error("Unexpected integration_secret query result");
  }
  const byIntegration = new Map<string, IntegrationSecretRow[]>();
  for (const row of rows) {
    const list = byIntegration.get(row.integrationId);
    if (list) list.push(row);
    else byIntegration.set(row.integrationId, [row]);
  }
  return byIntegration;
}

/** Resolve all decrypted vault secrets for an integration in a single DB query. */
export async function resolveVaultSecrets(integrationId: string): Promise<Record<string, string>> {
  if (!isSecretsConfigured()) return {};
  try {
    const rows = await db
      .select()
      .from(integrationSecret)
      .where(eq(integrationSecret.integrationId, integrationId));
    return decryptVaultSecretRows(integrationId, rows);
  } catch (err) {
    processLogger.warn(
      { component: "secrets", err, integrationId },
      "Failed to query vault secrets",
    );
    return {};
  }
}

export async function listAllSecrets(): Promise<
  Array<{ integrationId: string; key: string; updatedAt: Date; updatedBy: string | null }>
> {
  return db
    .select({
      integrationId: integrationSecret.integrationId,
      key: integrationSecret.key,
      updatedAt: integrationSecret.updatedAt,
      updatedBy: integrationSecret.updatedByUserId,
    })
    .from(integrationSecret);
}

export async function resolveIntegrationVaultSecretsStrict(
  integrationId: string,
  context: AdministrativeConfigurationReadContext,
): Promise<Record<string, string>> {
  try {
    assertAdministrativeConfigurationRead(context);
    const result: Record<string, string> = {};
    for (const row of context.integrationSecretRows.filter(
      (row) => row.integrationId === integrationId,
    )) {
      if (Object.hasOwn(result, row.key)) throw new Error("duplicate secret");
      result[row.key] = decrypt(row, secretAad.integrationSecret(row.integrationId, row.key));
    }
    return result;
  } catch {
    throw new Error("Configuration acquisition unavailable");
  }
}
