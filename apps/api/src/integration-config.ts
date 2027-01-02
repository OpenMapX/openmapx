import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { onlineIntegrationEntries } from "@openmapx/core/services/online-integrations";
import {
  defaultGeocodingOrder,
  type IntegrationManifest,
  integrationEnvVarName,
} from "@openmapx/integration-framework";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { type ExtensionSettingRow, integrationConfig } from "./db/schema";
import { readIntegrationFile } from "./integration-files";
import { processLogger } from "./process-logger";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
  recordAdministrativeConfigurationFile,
  warnIgnoredConfiguration,
} from "./services/administrative-configuration-context";
import { listExtensionSettingRows, managedComponentValues } from "./services/extension-settings";
import {
  decryptVaultSecretRows,
  type IntegrationSecretRow,
  loadAllVaultSecretRows,
  resolveIntegrationVaultSecretsStrict,
  resolveVaultSecrets,
} from "./services/secrets";

export type ConfigSource = "default" | "database" | "extension" | "vault" | "config.json" | "env";

export interface ConfigValueWithSource {
  value: unknown;
  source: ConfigSource;
}

/**
 * Bulk-loaded database snapshot shared across every integration resolved in a
 * single boot or reload generation. A `null` layer means its query failed, so
 * per-integration resolution preserves the exact fail-closed semantics of
 * independent layer reads.
 */
export interface GenerationConfigSnapshot {
  integrationConfigs: ReadonlyMap<string, Record<string, unknown>> | null;
  extensionSettingsByComponent: ReadonlyMap<string, ExtensionSettingRow[]> | null;
  vaultSecretRowsByIntegration: ReadonlyMap<string, IntegrationSecretRow[]> | null;
}

function indexExtensionSettingsByComponent(
  rows: readonly ExtensionSettingRow[],
): Map<string, ExtensionSettingRow[]> {
  const byComponent = new Map<string, ExtensionSettingRow[]>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (const target of row.targets) {
      if ("capability" in target || seen.has(target.component)) continue;
      seen.add(target.component);
      const list = byComponent.get(target.component);
      if (list) list.push(row);
      else byComponent.set(target.component, [row]);
    }
  }
  return byComponent;
}

async function loadAllIntegrationConfigs(): Promise<Map<string, Record<string, unknown>>> {
  const rows = await db
    .select({
      integrationId: integrationConfig.integrationId,
      config: integrationConfig.config,
    })
    .from(integrationConfig);
  if (!Array.isArray(rows)) {
    throw new Error("Unexpected integration_config query result");
  }
  const byIntegration = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (row?.config && typeof row.config === "object") {
      byIntegration.set(row.integrationId, row.config as Record<string, unknown>);
    }
  }
  return byIntegration;
}

/**
 * Prefetches `integration_config`, reconciled `extension_setting` rows (with
 * `installed_extension` manifests parsed once), and `integration_secret` rows
 * in parallel for one generation. Each layer is isolated via `Promise.allSettled`
 * so a failure in one table cannot affect the others.
 */
export async function loadGenerationConfigSnapshot(): Promise<GenerationConfigSnapshot> {
  const [configsResult, settingsResult, secretsResult] = await Promise.allSettled([
    loadAllIntegrationConfigs(),
    listExtensionSettingRows().then((rows) => {
      if (!Array.isArray(rows)) {
        throw new Error("Unexpected extension_setting query result");
      }
      return indexExtensionSettingsByComponent(rows);
    }),
    loadAllVaultSecretRows(),
  ]);

  if (secretsResult.status === "rejected") {
    processLogger.warn(
      { component: "secrets", err: secretsResult.reason },
      "Failed to query vault secrets",
    );
  }

  return {
    integrationConfigs: configsResult.status === "fulfilled" ? configsResult.value : null,
    extensionSettingsByComponent:
      settingsResult.status === "fulfilled" ? settingsResult.value : null,
    vaultSecretRowsByIntegration: secretsResult.status === "fulfilled" ? secretsResult.value : null,
  };
}

/**
 * Env vars are always strings, but `configSchema` keys can be typed (integer,
 * number, boolean, array). Coerce the raw string to the declared type so
 * numeric/boolean knobs set via `INTEGRATION_<ID>_<KEY>` reach integrations as
 * the right type, otherwise consumers that type-check (e.g. `typeof === "number"`)
 * silently drop the override and fall back to defaults. Unknown/`string` types
 * pass through unchanged; values that can't be coerced fall back to the raw string.
 */
export function coerceEnvValue(raw: string, type: string | undefined): unknown {
  switch (type) {
    case "integer":
    case "number": {
      const n = Number(raw);
      return Number.isFinite(n) ? n : raw;
    }
    case "boolean": {
      const v = raw.trim().toLowerCase();
      if (v === "true" || v === "1" || v === "yes") return true;
      if (v === "false" || v === "0" || v === "no") return false;
      return raw;
    }
    case "array": {
      const t = raw.trim();
      if (t.startsWith("[")) {
        try {
          return JSON.parse(t);
        } catch {
          // not JSON: fall back to comma-separated parsing
        }
      }
      return t
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
    default:
      return raw;
  }
}

/**
 * Whether a raw `process.env[...]` read should be treated as an override.
 * Compose's `${VAR:-}` convention (used throughout this repo's generated
 * compose file) injects an empty string when a var is unset, rather than
 * leaving it undefined. Without this check, that empty string would win the
 * env layer's "highest priority" and blank out a lower-priority vault or
 * database value instead of leaving it alone, matching how
 * `apps/api/src/routes/admin.ts` already treats an empty env var as absent
 * when computing credential-source status.
 */
export function isEnvValuePresent(raw: string | undefined): raw is string {
  return raw !== undefined && raw !== "";
}

/** The manifest's default, unless the guided setup switched this integration or option on. */
function configDefault(
  id: string,
  key: string,
  value: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConfigValueWithSource {
  if (value === false && onlineIntegrationEntries(env).has(key === "enabled" ? id : `${id}.${key}`))
    return { value: true, source: "default" };
  return {
    value: id === "geocoding" && key === "providerOrder" ? defaultGeocodingOrder() : value,
    source: "default",
  };
}

export async function resolveConfigWithSources(
  manifest: IntegrationManifest,
  directory: string,
  snapshot?: GenerationConfigSnapshot,
): Promise<Record<string, ConfigValueWithSource>> {
  const result: Record<string, ConfigValueWithSource> = {};
  const schema = manifest.configSchema as Record<string, unknown> | undefined;
  const knownKeys = new Set<string>(["enabled"]);
  // Canonical key → JSON-schema declared type. Used to coerce env-string values
  // to the type the integration expects (env vars are always strings).
  const keyTypes = new Map<string, string>([["enabled", "boolean"]]);

  if (schema) {
    const props = (schema.properties ?? schema) as Record<
      string,
      { default?: unknown; type?: unknown }
    >;
    for (const [key, def] of Object.entries(props)) {
      if (key === "type" || key === "properties") continue;
      knownKeys.add(key);
      if (def && typeof def === "object" && typeof def.type === "string") {
        keyTypes.set(key, def.type);
      }
      if (def && typeof def === "object" && "default" in def && def.default !== undefined) {
        result[key] = configDefault(manifest.id, key, def.default);
      }
    }
  }

  if (knownKeys.size === 0) return result;

  // An unreadable layer might hold an opt-out. Keep the usual cascade for
  // other settings, but require an explicit higher layer to re-enable hosting.
  const unavailable = () => {
    if (manifest.id === "transit-motis") delete result.hostedPrimary;
  };

  if (snapshot) {
    if (snapshot.integrationConfigs === null) {
      unavailable();
    } else {
      const config = snapshot.integrationConfigs.get(manifest.id);
      if (config && typeof config === "object") {
        for (const [key, value] of Object.entries(config)) {
          if (knownKeys.has(key)) result[key] = { value, source: "database" };
        }
      }
    }
  } else {
    try {
      const [row] = await db
        .select({ config: integrationConfig.config })
        .from(integrationConfig)
        .where(eq(integrationConfig.integrationId, manifest.id))
        .limit(1);
      if (row?.config && typeof row.config === "object") {
        for (const [key, value] of Object.entries(row.config as Record<string, unknown>)) {
          if (knownKeys.has(key)) result[key] = { value, source: "database" };
        }
      }
    } catch {
      unavailable();
    }
  }

  let settings: readonly ExtensionSettingRow[] = [];
  if (snapshot) {
    if (snapshot.extensionSettingsByComponent === null) {
      unavailable();
    } else {
      settings = snapshot.extensionSettingsByComponent.get(`integration:${manifest.id}`) ?? [];
    }
  } else {
    try {
      settings = await listExtensionSettingRows();
    } catch {
      unavailable();
    }
  }
  const managed = (secret: boolean) => {
    if (settings.length === 0) return;
    try {
      for (const [key, value] of Object.entries(
        managedComponentValues(settings, `integration:${manifest.id}`, secret, schema ?? {}),
      ))
        if (knownKeys.has(key)) result[key] = { value, source: "extension" };
    } catch {
      // A sealed setting that cannot be opened is left out, like a vault secret.
    }
  };
  managed(false);

  // 3. Apply vault secrets
  try {
    let vaultSecrets: Record<string, string>;
    if (snapshot) {
      const secretRows = snapshot.vaultSecretRowsByIntegration?.get(manifest.id);
      vaultSecrets =
        secretRows && secretRows.length > 0 ? decryptVaultSecretRows(manifest.id, secretRows) : {};
    } else {
      vaultSecrets = await resolveVaultSecrets(manifest.id);
    }
    for (const [key, value] of Object.entries(vaultSecrets)) {
      if (knownKeys.has(key)) result[key] = { value, source: "vault" };
    }
  } catch {
    // vault unavailable
  }
  managed(true);

  // Read through the verifier: in an installed directory the operations agent
  // owns, only a config.json it installed is used.
  const configJson = readIntegrationFile(directory, "config.json");
  if (configJson) {
    try {
      const fileConfig = JSON.parse(configJson.toString("utf-8"));
      if (typeof fileConfig === "object" && fileConfig !== null && !Array.isArray(fileConfig)) {
        for (const [key, value] of Object.entries(fileConfig as Record<string, unknown>)) {
          if (knownKeys.has(key)) result[key] = { value, source: "config.json" };
        }
      } else unavailable();
    } catch {
      unavailable();
    }
  } else if (manifest.id === "transit-motis") {
    // The verifier returns null for missing and unreadable files alike.
    try {
      await lstat(join(directory, "config.json"));
      unavailable();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unavailable();
    }
  }

  // Env layer: highest priority. Pattern: `INTEGRATION_<ID>_<KEY>` via the
  // shared `integrationEnvVarName` helper, which splits the lowerCamel key's
  // words (`apiKey` → `INTEGRATION_<ID>_API_KEY`).
  for (const key of knownKeys) {
    const envVal = process.env[integrationEnvVarName(manifest.id, key)];
    if (!isEnvValuePresent(envVal)) continue;
    result[key] = { value: coerceEnvValue(envVal, keyTypes.get(key)), source: "env" };
  }

  return result;
}

/** Strict administrative cascade. ENOENT alone means an absent config file. */
export async function resolveIntegrationConfigWithSourcesStrict(
  manifest: IntegrationManifest,
  directory: string,
  context: AdministrativeConfigurationReadContext,
): Promise<Record<string, ConfigValueWithSource>> {
  try {
    assertAdministrativeConfigurationRead(context);
    if (context.integrationReloadSnapshot) {
      const retained = context.integrationReloadSnapshot[manifest.id];
      if (!retained) throw Error("Captured integration configuration unavailable");
      return structuredClone(retained);
    }
    const declared = (manifest.configSchema?.properties ?? manifest.configSchema ?? {}) as Record<
      string,
      { default?: unknown; type?: string }
    >;
    // The switch keeps a declared default, as at cold start: an integration
    // off by default stays off when any configuration is applied.
    const properties: Record<string, { default?: unknown; type?: string }> = {
      ...declared,
      enabled: { ...declared.enabled, type: "boolean" },
    };
    const result: Record<string, ConfigValueWithSource> = {};
    for (const [key, definition] of Object.entries(properties)) {
      if (definition && typeof definition === "object" && definition.default !== undefined)
        result[key] = configDefault(manifest.id, key, definition.default, context.env);
    }
    const rows = context.integrationRows.filter((row) => row.integrationId === manifest.id);
    if (rows.length > 1) throw new Error("duplicate config");
    const overlay = (values: unknown, source: ConfigSource) => {
      if (!values || typeof values !== "object" || Array.isArray(values))
        throw new Error("malformed config");
      for (const [key, value] of Object.entries(values)) {
        if (!Object.hasOwn(properties, key)) {
          if (source !== "database" && source !== "vault") throw new Error("undeclared config");
          warnIgnoredConfiguration(context, "integration", manifest.id, key);
          continue;
        }
        if (key === "enabled" && typeof value !== "boolean") throw new Error("malformed enabled");
        result[key] = { value, source };
      }
    };
    overlay(rows[0]?.config ?? {}, "database");
    // Managed keys: plain values above what is saved, secrets above the vault.
    // A key the manifest no longer declares, or a value its field refuses, is
    // left out, so a retained or outdated row never blocks a configuration apply.
    const settings = context.extensionSettingRows ?? [];
    const schema = (manifest.configSchema ?? {}) as Record<string, unknown>;
    overlay(
      managedComponentValues(settings, `integration:${manifest.id}`, false, schema),
      "extension",
    );
    overlay(await resolveIntegrationVaultSecretsStrict(manifest.id, context), "vault");
    overlay(
      managedComponentValues(settings, `integration:${manifest.id}`, true, schema),
      "extension",
    );
    const path = join(directory, "config.json");
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 524288)
        throw new Error("unsafe config");
      const bytes = await handle.readFile();
      const after = await handle.stat();
      const current = await lstat(path);
      if (
        stat.dev !== current.dev ||
        stat.ino !== current.ino ||
        stat.size !== after.size ||
        stat.mtimeMs !== after.mtimeMs ||
        stat.ctimeMs !== after.ctimeMs
      )
        throw new Error("changed config");
      recordAdministrativeConfigurationFile(context, path, {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtime: stat.mtimeMs,
        ctime: stat.ctimeMs,
      });
      const verified = readIntegrationFile(directory, "config.json");
      if (!verified || !verified.equals(bytes)) throw new Error("unverified config");
      overlay(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), "config.json");
    } catch (error) {
      if (handle !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      recordAdministrativeConfigurationFile(context, path, null);
    } finally {
      await handle?.close();
    }
    for (const [key, definition] of Object.entries(properties)) {
      const value = context.env[integrationEnvVarName(manifest.id, key)];
      if (isEnvValuePresent(value))
        result[key] = { value: coerceEnvValue(value, definition?.type), source: "env" };
    }
    for (const [key, entry] of Object.entries(result)) {
      // This is acquisition/type validation. Writability/secret ownership is
      // checked separately against the original definition by the overlay.
      const valueSchema = Object.fromEntries(
        Object.entries(properties[key] ?? {}).filter(
          ([annotation]) => annotation !== "readOnly" && annotation !== "x-openmapx-secret",
        ),
      );
      if (
        !coreServices.validateTrustedConfigurationValues(
          { [key]: entry.value },
          { type: "object", properties: { [key]: valueSchema } },
        )
      )
        throw Error("Malformed integration configuration value");
    }
    return result;
  } catch {
    throw new Error("Configuration acquisition unavailable");
  }
}

/**
 * Emits advisory warnings for required/enum config keys that violate the
 * manifest's `configSchema`. Never blocks load. Shared by cold start and reload.
 */
export function warnInvalidConfig(
  manifest: IntegrationManifest,
  config: Record<string, unknown>,
  id: string,
  warn: (msg: string) => void,
): void {
  const configSchema = manifest.configSchema as Record<string, unknown> | undefined;
  if (!configSchema?.properties) return;
  const props = configSchema.properties as Record<
    string,
    { type?: string; enum?: unknown[]; required?: boolean }
  >;
  for (const [key, def] of Object.entries(props)) {
    if (def.required && config[key] === undefined) {
      warn(`Integration ${id}: missing required config key "${key}"`);
    }
    if (def.enum && config[key] !== undefined && !def.enum.includes(config[key])) {
      // Values and enum members can both contain credentials. Diagnostics
      // identify only the field, including for ordinary provider settings.
      warn(`Integration ${id}: config "${key}" is not an allowed value`);
    }
  }
}
