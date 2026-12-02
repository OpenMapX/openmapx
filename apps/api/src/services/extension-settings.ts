/**
 * Extension settings: the values of an extension manifest's `config[]`. One
 * value is entered (or generated) once for the extension and reaches every
 * component key its entry targets, and every platform service that consumes a
 * capability it targets. Rows are stored with their targets, so the projection
 * needs nothing but the rows and the set of registered components.
 */
import { randomBytes } from "node:crypto";
import {
  type ExtensionConfigTarget,
  getProvidedCapabilityNames,
} from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { type ExtensionSettingRow, extensionSetting, installedExtension } from "../db/schema";
import { decrypt, encrypt, type SealedSecret, secretAad } from "./secrets";

/** Read through `getSecret`, which reaches an integration as `ctx.secrets.get`. */
export { managedIntegrationSecret } from "./secrets";

type ExtensionManifest = coreServices.ExtensionManifest;
type ExtensionConfigEntry = coreServices.ExtensionConfigEntry;
type ServiceManifest = coreServices.ServiceManifest;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const { GENERATED_SECRET_BYTES, PLATFORM_CAPABILITY_CONSUMERS, capabilitySecretKey } = coreServices;

export interface ExtensionSettingValue {
  key: string;
  value?: string;
  sealed?: SealedSecret;
}

interface FieldDefinition {
  type?: unknown;
  default?: unknown;
  "x-openmapx-secret"?: unknown;
}

function properties(schema: Record<string, unknown> | undefined): Record<string, FieldDefinition> {
  const declared = (schema?.properties ?? {}) as Record<string, FieldDefinition>;
  return declared && typeof declared === "object" ? declared : {};
}

function requiredKeys(schema: Record<string, unknown> | undefined): string[] {
  return Array.isArray(schema?.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
}

/** A component target split into its kind, component id and key; null for a capability. */
function componentTarget(
  target: ExtensionConfigTarget,
): { kind: "service" | "integration"; id: string; key: string } | null {
  if ("capability" in target) return null;
  const separator = target.component.indexOf(":");
  return {
    kind: target.component.startsWith("service:") ? "service" : "integration",
    id: target.component.slice(separator + 1),
    key: target.key,
  };
}

const isSecretField = (definition: FieldDefinition | undefined) =>
  definition?.["x-openmapx-secret"] === true;

/** Problems of a manifest's config[] against the manifests of its components. Empty when installable. */
export function extensionSettingProblems(
  manifest: ExtensionManifest,
  services: ReadonlyMap<string, ServiceManifest>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
): string[] {
  const problems: string[] = [];
  const covered = new Map<string, Set<string>>();
  const declaredServices = (manifest.services ?? []).map((component) => component.service);
  for (const entry of manifest.config ?? []) {
    for (const target of entry.targets) {
      const component = componentTarget(target);
      if (!component) {
        const capability = (target as { capability: string }).capability;
        if (!Object.values(PLATFORM_CAPABILITY_CONSUMERS).some((list) => list.includes(capability)))
          problems.push(
            `config "${entry.key}" targets capability "${capability}", which no platform service consumes`,
          );
        else if (
          !declaredServices.some((id) =>
            getProvidedCapabilityNames(services.get(id)?.provides).includes(capability),
          )
        )
          problems.push(
            `config "${entry.key}" targets capability "${capability}", which no service of the extension provides`,
          );
        continue;
      }
      const label = `${component.kind} "${component.id}"`;
      const schema =
        component.kind === "service"
          ? (services.get(component.id)?.configSchema as Record<string, unknown> | undefined)
          : integrations.get(component.id)?.configSchema;
      const definition = properties(schema)[component.key];
      if (!definition) {
        problems.push(
          `config "${entry.key}" sets "${component.key}", which ${label} does not declare`,
        );
        continue;
      }
      if (isSecretField(definition) && entry.secret !== true) {
        problems.push(
          `config "${entry.key}" must be marked secret to set "${component.key}" of ${label}`,
        );
      } else if (!isSecretField(definition) && entry.secret === true) {
        problems.push(
          `config "${entry.key}" is marked secret, so it cannot set "${component.key}" of ${label}, which is not a secret field`,
        );
      } else if (
        !isSecretField(definition) &&
        definition.type !== undefined &&
        definition.type !== "string"
      ) {
        // Values are strings, and the agent validates saved values against the schema.
        problems.push(
          `config "${entry.key}" sets "${component.key}" of ${label}, which is not a string field`,
        );
      }
      if (component.kind === "service") {
        const keys = covered.get(component.id) ?? new Set<string>();
        keys.add(component.key);
        covered.set(component.id, keys);
      }
    }
  }
  // An optional service's uncovered keys are entered in its own settings
  // before it is enabled, where the ordinary required-settings gate applies.
  for (const component of manifest.services ?? []) {
    if (component.optional === true) continue;
    const schema = services.get(component.service)?.configSchema as
      | Record<string, unknown>
      | undefined;
    const defined = properties(schema);
    for (const key of requiredKeys(schema)) {
      if (covered.get(component.service)?.has(key) || defined[key]?.default !== undefined) continue;
      problems.push(
        `Service "${component.service}" requires "${key}", which no config entry of the extension sets`,
      );
    }
  }
  return problems;
}

/** Whether a human must enter a value: no generated or default value, and a non-optional service requires a target. */
function entryRequired(
  manifest: ExtensionManifest,
  entry: ExtensionConfigEntry,
  services: ReadonlyMap<string, ServiceManifest>,
): boolean {
  if (entry.generated === true || entry.default !== undefined) return false;
  const nonOptional = new Set(
    (manifest.services ?? [])
      .filter((component) => component.optional !== true)
      .map((component) => component.service),
  );
  return entry.targets.some((target) => {
    const component = componentTarget(target);
    return (
      component?.kind === "service" &&
      nonOptional.has(component.id) &&
      requiredKeys(services.get(component.id)?.configSchema as Record<string, unknown>).includes(
        component.key,
      )
    );
  });
}

/** What a human must or may enter, for the review. */
export function describeExtensionSettings(
  manifest: ExtensionManifest,
  services: ReadonlyMap<string, ServiceManifest>,
  _integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
  stored: ReadonlySet<string>,
): Array<{
  key: string;
  secret: boolean;
  generated: boolean;
  required: boolean;
  hasValue: boolean;
  targets: ExtensionConfigTarget[];
}> {
  return (manifest.config ?? []).map((entry) => ({
    key: entry.key,
    secret: entry.secret === true,
    generated: entry.generated === true,
    required: entryRequired(manifest, entry, services),
    hasValue: stored.has(entry.key),
    targets: entry.targets,
  }));
}

function configEntry(manifest: ExtensionManifest, key: string): ExtensionConfigEntry {
  const entry = (manifest.config ?? []).find((candidate) => candidate.key === key);
  if (!entry) throw new Error(`Extension "${manifest.id}" has no setting "${key}"`);
  return entry;
}

/** Encrypts secret values for the job payload. Values of non-secret entries stay plain. */
export function sealExtensionSettings(
  manifest: ExtensionManifest,
  values: Record<string, string>,
): ExtensionSettingValue[] {
  return Object.entries(values).map(([key, value]) =>
    configEntry(manifest, key).secret === true
      ? { key, sealed: encrypt(value, secretAad.extensionSetting(manifest.id, key)) }
      : { key, value },
  );
}

const PLAIN_COLUMNS = { ciphertext: null, iv: null, tag: null, keyVersion: null };

/** The stored columns of one value: plain, or sealed for its row. */
function valueColumns(
  extensionId: string,
  entry: ExtensionConfigEntry,
  supplied: ExtensionSettingValue,
) {
  if (entry.secret === true) {
    const sealed =
      supplied.sealed ??
      (supplied.value !== undefined
        ? encrypt(supplied.value, secretAad.extensionSetting(extensionId, entry.key))
        : undefined);
    if (!sealed) throw new Error(`Setting "${entry.key}" has no value`);
    // Opening it once proves it was sealed for this row before it is stored.
    decrypt(sealed, secretAad.extensionSetting(extensionId, entry.key));
    return {
      value: null,
      ciphertext: sealed.ciphertext,
      iv: sealed.iv,
      tag: sealed.tag,
      keyVersion: sealed.keyVersion,
    };
  }
  if (supplied.value === undefined) throw new Error(`Setting "${entry.key}" has no value`);
  return { value: supplied.value, ...PLAIN_COLUMNS };
}

/** Writes supplied values, creates missing generated ones, keeps existing rows. Returns the keys it inserted. */
export async function stageExtensionSettings(
  tx: Transaction,
  manifest: ExtensionManifest,
  supplied: readonly ExtensionSettingValue[],
): Promise<string[]> {
  const extensionId = manifest.id;
  const existing = new Set(
    (
      await tx
        .select({ key: extensionSetting.key })
        .from(extensionSetting)
        .where(eq(extensionSetting.extensionId, extensionId))
    ).map((row) => row.key),
  );
  const inserted = new Set<string>();
  const suppliedKeys = new Set<string>();
  for (const value of supplied) {
    const entry = configEntry(manifest, value.key);
    if (entry.generated === true) throw new Error(`Setting "${entry.key}" is generated`);
    suppliedKeys.add(entry.key);
    const columns = valueColumns(extensionId, entry, value);
    await tx
      .insert(extensionSetting)
      .values({ extensionId, key: entry.key, targets: entry.targets, generated: false, ...columns })
      .onConflictDoUpdate({
        target: [extensionSetting.extensionId, extensionSetting.key],
        set: { ...columns, targets: entry.targets, generated: false, updatedAt: new Date() },
      });
    if (!existing.has(entry.key)) inserted.add(entry.key);
  }
  for (const entry of manifest.config ?? []) {
    if (suppliedKeys.has(entry.key)) continue;
    if (existing.has(entry.key)) {
      // The value stays; the targets follow the manifest being installed.
      await tx
        .update(extensionSetting)
        .set({ targets: entry.targets })
        .where(
          and(eq(extensionSetting.extensionId, extensionId), eq(extensionSetting.key, entry.key)),
        );
      continue;
    }
    let columns: ReturnType<typeof valueColumns>;
    if (entry.generated === true) {
      // Created here, once: a retry or an update finds the row and keeps it, so
      // a service that sealed data with the value at first start keeps working.
      columns = valueColumns(extensionId, entry, {
        key: entry.key,
        value: randomBytes(GENERATED_SECRET_BYTES).toString("hex"),
      });
    } else if (entry.default !== undefined) {
      columns = valueColumns(extensionId, entry, { key: entry.key, value: entry.default });
    } else {
      continue;
    }
    const created = await tx
      .insert(extensionSetting)
      .values({
        extensionId,
        key: entry.key,
        targets: entry.targets,
        generated: entry.generated === true,
        ...columns,
      })
      .onConflictDoNothing()
      .returning({ key: extensionSetting.key });
    if (created.length > 0) inserted.add(entry.key);
  }
  return (manifest.config ?? []).map((entry) => entry.key).filter((key) => inserted.has(key));
}

export async function deleteExtensionSettings(
  tx: Pick<Transaction, "delete">,
  extensionId: string,
  keys?: readonly string[],
): Promise<void> {
  if (keys?.length === 0) return;
  await tx
    .delete(extensionSetting)
    .where(
      and(
        eq(extensionSetting.extensionId, extensionId),
        keys ? inArray(extensionSetting.key, [...keys]) : undefined,
      ),
    );
}

/** Every stored extension setting, for a reader without an administrative read context. */
export async function listExtensionSettingRows(database: typeof db = db) {
  return database.select().from(extensionSetting);
}

/** One extension's stored settings. */
export async function readExtensionSettingRows(extensionId: string, database: typeof db = db) {
  return database
    .select()
    .from(extensionSetting)
    .where(eq(extensionSetting.extensionId, extensionId));
}

/** Stores the values an administrator entered for an installed extension, in one transaction. */
export async function saveExtensionSettings(
  manifest: ExtensionManifest,
  supplied: readonly ExtensionSettingValue[],
): Promise<string[]> {
  return db.transaction((tx) => stageExtensionSettings(tx, manifest, supplied));
}

/** The manifest an installed extension was installed with, or null when it is not installed. */
export async function installedExtensionManifest(
  extensionId: string,
): Promise<ExtensionManifest | null> {
  const [row] = await db
    .select({ manifest: installedExtension.manifest })
    .from(installedExtension)
    .where(eq(installedExtension.id, extensionId))
    .limit(1);
  const parsed = coreServices.extensionManifestSchema.safeParse(row?.manifest);
  return parsed.success && parsed.data.id === extensionId ? parsed.data : null;
}

/** "service:<id>:<key>" or "integration:<id>:<key>" to the extension setting that manages it. */
export function managedSettingTargets(
  rows: readonly ExtensionSettingRow[],
): Map<string, { extensionId: string; key: string }> {
  const managed = new Map<string, { extensionId: string; key: string }>();
  for (const row of rows) {
    for (const target of row.targets) {
      if ("capability" in target) continue;
      managed.set(`${target.component}:${target.key}`, {
        extensionId: row.extensionId,
        key: row.key,
      });
    }
  }
  return managed;
}

const isSecretRow = (row: ExtensionSettingRow) => row.ciphertext !== null;

/** A row's value, opened when it is sealed. */
function rowValue(row: ExtensionSettingRow): string {
  if (!isSecretRow(row)) return row.value ?? "";
  return decrypt(
    {
      ciphertext: row.ciphertext as string,
      iv: row.iv as string,
      tag: row.tag as string,
      keyVersion: row.keyVersion as number,
    },
    secretAad.extensionSetting(row.extensionId, row.key),
  );
}

/**
 * The managed values of one component: its non-secret values or its secrets.
 * Only the rows that reach it are opened.
 */
export function managedComponentValues(
  rows: readonly ExtensionSettingRow[],
  component: `service:${string}` | `integration:${string}`,
  secret: boolean,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of rows) {
    if (isSecretRow(row) !== secret) continue;
    for (const target of row.targets) {
      if ("capability" in target || target.component !== component) continue;
      values[target.key] = rowValue(row);
    }
  }
  return values;
}

/** The provider tokens a platform consumer holds, under each provider's derived key. */
export function managedCapabilityTokens(
  rows: readonly ExtensionSettingRow[],
  consumerId: string,
): Record<string, string> {
  const consumed = PLATFORM_CAPABILITY_CONSUMERS[consumerId] ?? [];
  const tokens: Record<string, string> = {};
  for (const row of rows) {
    for (const target of row.targets) {
      if (!("capability" in target) || !consumed.includes(target.capability)) continue;
      tokens[capabilitySecretKey(target.capability, row.extensionId)] = rowValue(row);
    }
  }
  return tokens;
}

export function projectExtensionSettings(
  rows: readonly ExtensionSettingRow[],
  registered: { serviceIds: ReadonlySet<string>; integrationIds: ReadonlySet<string> },
): {
  serviceValues: Map<string, Record<string, string>>;
  serviceSecrets: Map<string, Record<string, string>>;
  integrationValues: Map<string, Record<string, string>>;
  integrationSecrets: Map<string, Record<string, string>>;
} {
  const projection = {
    serviceValues: new Map<string, Record<string, string>>(),
    serviceSecrets: new Map<string, Record<string, string>>(),
    integrationValues: new Map<string, Record<string, string>>(),
    integrationSecrets: new Map<string, Record<string, string>>(),
  };
  const put = (map: Map<string, Record<string, string>>, id: string, key: string, value: string) =>
    map.set(id, { ...map.get(id), [key]: value });
  for (const row of rows) {
    const secret = isSecretRow(row);
    let value: string | undefined;
    const read = () => {
      value ??= rowValue(row);
      return value;
    };
    for (const target of row.targets) {
      if ("capability" in target) {
        for (const [consumerId, consumed] of Object.entries(PLATFORM_CAPABILITY_CONSUMERS)) {
          if (!consumed.includes(target.capability) || !registered.serviceIds.has(consumerId))
            continue;
          put(
            projection.serviceSecrets,
            consumerId,
            capabilitySecretKey(target.capability, row.extensionId),
            read(),
          );
        }
        continue;
      }
      const component = componentTarget(target);
      if (!component) continue;
      if (component.kind === "service") {
        if (!registered.serviceIds.has(component.id)) continue;
        put(
          secret ? projection.serviceSecrets : projection.serviceValues,
          component.id,
          component.key,
          read(),
        );
      } else {
        if (!registered.integrationIds.has(component.id)) continue;
        put(
          secret ? projection.integrationSecrets : projection.integrationValues,
          component.id,
          component.key,
          read(),
        );
      }
    }
  }
  return projection;
}

/** The extension setting that manages a component key, or null. */
export async function managedSettingFor(
  component: `service:${string}` | `integration:${string}`,
  key: string,
  database: typeof db = db,
): Promise<{ extensionId: string; key: string } | null> {
  const [row] = await database
    .select({ extensionId: extensionSetting.extensionId, key: extensionSetting.key })
    .from(extensionSetting)
    .where(sql`${extensionSetting.targets} @> ${JSON.stringify([{ component, key }])}::jsonb`)
    .limit(1);
  return row ?? null;
}

/** The extension whose capability token a consumer holds under `key`, or null. */
export async function managedCapabilityTokenFor(
  consumerId: string,
  key: string,
  database: typeof db = db,
): Promise<{ extensionId: string; key: string } | null> {
  const consumed = PLATFORM_CAPABILITY_CONSUMERS[consumerId] ?? [];
  const rows = await database
    .select({
      extensionId: extensionSetting.extensionId,
      key: extensionSetting.key,
      targets: extensionSetting.targets,
    })
    .from(extensionSetting)
    .where(sql`jsonb_path_exists(${extensionSetting.targets}, '$[*].capability')`);
  for (const row of rows) {
    for (const target of row.targets) {
      if (
        "capability" in target &&
        consumed.includes(target.capability) &&
        capabilitySecretKey(target.capability, row.extensionId) === key
      )
        return { extensionId: row.extensionId, key: row.key };
    }
  }
  return null;
}

export const EXTENSION_SETTING_MANAGED_CODE = "MANAGED_BY_EXTENSION_SETTING" as const;
