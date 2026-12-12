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
import { and, eq, inArray, or } from "drizzle-orm";
import { db } from "../db";
import { type ExtensionSettingRow, extensionSetting, installedExtension } from "../db/schema";
import { validateConfigBody } from "../utils/validate-config-body";
import { ExtensionPreflightError } from "./extension-errors";
import { readCurrentExtensionSettingRows } from "./extension-setting-rows";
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

/**
 * A non-secret, non-generated entry with `default: ""` is optional: left unset
 * it stores no row and is not projected onto its targets, so each target's own
 * default applies.
 */
export function isOptionalConfigEntry(entry: ExtensionConfigEntry): boolean {
  return entry.secret !== true && entry.generated !== true && entry.default === "";
}

function hasDefaultValue(
  entry: ExtensionConfigEntry,
): entry is ExtensionConfigEntry & { default: string } {
  return entry.default !== undefined && entry.default !== "";
}

type ComponentSchemas = {
  services: ReadonlyMap<string, ServiceManifest>;
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>;
};

function targetSchema(
  component: { kind: "service" | "integration"; id: string },
  { services, integrations }: ComponentSchemas,
): Record<string, unknown> | undefined {
  return component.kind === "service"
    ? (services.get(component.id)?.configSchema as Record<string, unknown> | undefined)
    : integrations.get(component.id)?.configSchema;
}

/**
 * Why the field `key` of a component refuses a non-secret value, with the
 * validator the component's own settings routes use; null when it accepts it.
 */
function fieldRefusal(
  schema: Record<string, unknown> | undefined,
  key: string,
  value: string,
): string | null {
  const { errors } = validateConfigBody({ [key]: value }, schema, {
    rejectEnabled: false,
    rejectSecrets: true,
  });
  return errors.length > 0 ? errors.join("; ") : null;
}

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
      const schema = targetSchema(component, { services, integrations });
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
      } else if (entry.secret !== true && hasDefaultValue(entry)) {
        const refusal = fieldRefusal(schema, component.key, entry.default);
        if (refusal)
          problems.push(
            `config "${entry.key}" has a default that "${component.key}" of ${label} refuses: ${refusal}`,
          );
      }
      if (component.kind === "service" && !isOptionalConfigEntry(entry)) {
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
      const hasSchemaDefault = defined[key]?.default !== undefined && defined[key]?.default !== "";
      if (covered.get(component.service)?.has(key) || hasSchemaDefault) continue;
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

/**
 * Why values an administrator entered cannot be stored, one problem per key.
 * A non-secret value must satisfy the field of every component it is
 * projected onto, as that component's own settings route would require. An
 * empty value is refused for a required entry; for any other it means "unset"
 * and is not checked here.
 */
export function extensionSettingValueProblems(
  manifest: ExtensionManifest,
  values: Record<string, string>,
  services: ReadonlyMap<string, ServiceManifest>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
): Array<{ key: string; reason: string }> {
  const problems: Array<{ key: string; reason: string }> = [];
  for (const [key, value] of Object.entries(values)) {
    const entry = configEntry(manifest, key);
    if (value === "") {
      if (entryRequired(manifest, entry, services))
        problems.push({ key, reason: "a value is required" });
      continue;
    }
    if (entry.secret === true) continue;
    const reasons: string[] = [];
    for (const target of entry.targets) {
      const component = componentTarget(target);
      if (!component) continue;
      const schema = targetSchema(component, { services, integrations });
      // A component that is not registered has no field to check against;
      // it checks the value itself when it is registered again.
      if (!schema) continue;
      const refusal = fieldRefusal(schema, component.key, value);
      if (refusal) reasons.push(`${component.kind} "${component.id}" refuses it: ${refusal}`);
    }
    if (reasons.length > 0) problems.push({ key, reason: reasons.join("; ") });
  }
  return problems;
}

function configEntry(manifest: ExtensionManifest, key: string): ExtensionConfigEntry {
  const entry = (manifest.config ?? []).find((candidate) => candidate.key === key);
  if (!entry)
    throw new ExtensionPreflightError(`Extension "${manifest.id}" has no setting "${key}"`);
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
      (supplied.value
        ? encrypt(supplied.value, secretAad.extensionSetting(extensionId, entry.key))
        : undefined);
    if (!sealed) throw new ExtensionPreflightError(`Setting "${entry.key}" has no value`);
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
  if (supplied.value === undefined || supplied.value === "")
    throw new ExtensionPreflightError(`Setting "${entry.key}" has no value`);
  return { value: supplied.value, ...PLAIN_COLUMNS };
}

/**
 * Brings the stored rows in line with `manifest` and writes supplied values,
 * in the caller's transaction: an update's bookkeeping transaction, or the
 * settings route's. Creates missing generated and default values and keeps
 * existing ones. A row whose entry the manifest dropped is deleted, except a
 * generated one: it stays, reaching nothing, until the extension's data is
 * removed, so a later version that declares the entry again gets the value a
 * service may have sealed its data with. A row whose entry became secret is
 * sealed. A row whose entry is no longer secret keeps its sealed value and
 * reaches nothing: opening it into clear storage is not done silently, so an
 * administrator enters the value again. Returns the keys it inserted.
 *
 * With `reconcile: false` (an install or update staging values before its
 * commit point, over rows an installed version or a kept-data uninstall left)
 * it only inserts rows: missing generated and default values, and the
 * supplied values of keys that have no row. It changes and deletes nothing,
 * so deleting the keys it returns undoes it; the caller holds back the other
 * supplied values until its commit point.
 */
export async function stageExtensionSettings(
  tx: Transaction,
  manifest: ExtensionManifest,
  supplied: readonly ExtensionSettingValue[],
  options: { reconcile?: boolean } = {},
): Promise<string[]> {
  const reconcile = options.reconcile ?? true;
  const extensionId = manifest.id;
  const stored = new Map(
    (
      await tx.select().from(extensionSetting).where(eq(extensionSetting.extensionId, extensionId))
    ).map((row) => [row.key, row]),
  );
  const declared = new Set((manifest.config ?? []).map((entry) => entry.key));
  if (reconcile)
    await deleteExtensionSettings(
      tx,
      extensionId,
      [...stored.entries()]
        .filter(([key, row]) => !declared.has(key) && !row.generated)
        .map(([key]) => key),
    );
  const existing = new Set([...stored.keys()].filter((key) => declared.has(key)));
  const inserted = new Set<string>();
  const suppliedKeys = new Set<string>();
  for (const value of supplied) {
    const entry = configEntry(manifest, value.key);
    if (entry.generated === true)
      throw new ExtensionPreflightError(`Setting "${entry.key}" is generated`);
    suppliedKeys.add(entry.key);
    if (!reconcile && stored.has(entry.key)) continue;
    if (value.value === "" && isOptionalConfigEntry(entry)) {
      if (reconcile && stored.has(entry.key))
        await deleteExtensionSettings(tx, extensionId, [entry.key]);
      continue;
    }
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
    const row = stored.get(entry.key);
    if (row && existing.has(entry.key)) {
      if (!reconcile) continue;
      // The value stays; the targets follow the manifest being installed.
      const plainButSecret = entry.secret === true && row.ciphertext === null;
      await tx
        .update(extensionSetting)
        .set({
          targets: entry.targets,
          generated: row.generated && entry.generated === true,
          ...(plainButSecret && row.value
            ? valueColumns(extensionId, entry, { key: entry.key, value: row.value })
            : {}),
        })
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
    } else if (hasDefaultValue(entry)) {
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

/**
 * The rows an install job writes at its commit point, for its own reads before
 * then: the `supplied` values it holds back, and the stored plain value of an
 * entry that became secret, sealed, as the commit point's reconcile seals it.
 */
export async function pendingExtensionSettingRows(
  manifest: ExtensionManifest,
  supplied: readonly ExtensionSettingValue[],
  database: typeof db = db,
): Promise<ExtensionSettingRow[]> {
  const stored = new Map(
    (await readExtensionSettingRows(manifest.id, database)).map((row) => [row.key, row]),
  );
  const now = new Date();
  const rows: ExtensionSettingRow[] = [];
  for (const value of supplied) {
    const entry = configEntry(manifest, value.key);
    if (value.value === "" && isOptionalConfigEntry(entry)) continue;
    rows.push({
      extensionId: manifest.id,
      key: entry.key,
      targets: entry.targets,
      generated: false,
      createdAt: stored.get(entry.key)?.createdAt ?? now,
      updatedAt: now,
      ...valueColumns(manifest.id, entry, value),
    });
  }
  const suppliedKeys = new Set(supplied.map((value) => value.key));
  for (const entry of manifest.config ?? []) {
    const row = stored.get(entry.key);
    if (suppliedKeys.has(entry.key) || entry.secret !== true || !row?.value) continue;
    rows.push({
      ...row,
      targets: entry.targets,
      ...valueColumns(manifest.id, entry, { key: entry.key, value: row.value }),
    });
  }
  return rows;
}

/**
 * Deletes the extension's rows of `keys` (every row when omitted). With
 * `keepGeneratedExcept`, the rule for a failed update: a generated row stays
 * unless its key is one of those, the keys the installed version declares.
 * The installed version never reads a key it does not declare, and a later
 * attempt of the update finds the same value for the data its services set up
 * with it, as the volumes they made are removed with the update's rollback.
 */
export async function deleteExtensionSettings(
  tx: Pick<Transaction, "delete">,
  extensionId: string,
  keys?: readonly string[],
  options: { keepGeneratedExcept?: readonly string[] } = {},
): Promise<void> {
  if (keys?.length === 0) return;
  const declared = options.keepGeneratedExcept;
  await tx
    .delete(extensionSetting)
    .where(
      and(
        eq(extensionSetting.extensionId, extensionId),
        keys ? inArray(extensionSetting.key, [...keys]) : undefined,
        declared
          ? or(
              eq(extensionSetting.generated, false),
              declared.length > 0 ? inArray(extensionSetting.key, [...declared]) : undefined,
            )
          : undefined,
      ),
    );
}

/**
 * Every stored extension setting as the installed manifests define it, for a
 * reader without an administrative read context.
 */
export async function listExtensionSettingRows(database: typeof db = db) {
  return readCurrentExtensionSettingRows(database);
}

/** One extension's stored settings. */
export async function readExtensionSettingRows(extensionId: string, database: typeof db = db) {
  return database
    .select()
    .from(extensionSetting)
    .where(eq(extensionSetting.extensionId, extensionId));
}

/**
 * Stores the values an administrator entered for an installed extension and
 * removes the ones they cleared, in one transaction: the caller's when it
 * gives one. A cleared entry with a non-empty default gets its default again;
 * an optional entry (`default: ""`) stays unset.
 */
export async function saveExtensionSettings(
  manifest: ExtensionManifest,
  supplied: readonly ExtensionSettingValue[],
  cleared: readonly string[] = [],
  transaction?: Transaction,
): Promise<string[]> {
  const save = async (tx: Transaction) => {
    await deleteExtensionSettings(tx, manifest.id, cleared);
    return stageExtensionSettings(tx, manifest, supplied);
  };
  return transaction ? save(transaction) : db.transaction(save);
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

/** The identity of the source an installed extension came from, or null when it is not installed. */
export async function installedExtensionSource(
  extensionId: string,
): Promise<{ trust: "built-in" | "verified" | "community"; url?: string } | null> {
  const [row] = await db
    .select({ sourceTrust: installedExtension.sourceTrust, url: installedExtension.sourceUrl })
    .from(installedExtension)
    .where(eq(installedExtension.id, extensionId))
    .limit(1);
  const trust = row?.sourceTrust;
  return trust === "built-in" || trust === "verified" || trust === "community"
    ? { trust, url: row?.url ?? undefined }
    : null;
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
 * Whether a stored value may reach the field `key` of a component with this
 * schema: the field is declared, is a secret field exactly when the value is
 * stored sealed, and a non-secret value satisfies it the way the render checks
 * saved values. A value that does not is left out rather than failing every
 * configuration apply of the instance.
 */
function projectable(
  schema: Record<string, unknown> | undefined,
  key: string,
  value: string,
  secret: boolean,
): boolean {
  const definition = properties(schema)[key];
  if (!definition || isSecretField(definition) !== secret || value === "") return false;
  return secret || coreServices.validateTrustedConfigurationValues({ [key]: value }, schema);
}

/**
 * The managed values of one component: its non-secret values or its secrets.
 * Only the rows that reach it are opened. With the component's schema, values
 * its fields do not accept are left out.
 */
export function managedComponentValues(
  rows: readonly ExtensionSettingRow[],
  component: `service:${string}` | `integration:${string}`,
  secret: boolean,
  configSchema?: Record<string, unknown>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of rows) {
    if (isSecretRow(row) !== secret) continue;
    for (const target of row.targets) {
      if ("capability" in target || target.component !== component) continue;
      const value = rowValue(row);
      if (configSchema && !projectable(configSchema, target.key, value, secret)) continue;
      values[target.key] = value;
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

export interface ExtensionSettingAttention {
  code: "value-refused" | "value-must-be-entered-again";
  message: string;
}

/**
 * Why a stored value no longer reaches its targets under the installed
 * manifest, for the settings read; undefined when it does. Such a value is left
 * out of every projection until an administrator enters a new one.
 */
export function storedSettingAttention(
  manifest: ExtensionManifest,
  row: Pick<ExtensionSettingRow, "key" | "value" | "ciphertext">,
  services: ReadonlyMap<string, ServiceManifest>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
): ExtensionSettingAttention | undefined {
  const entry = (manifest.config ?? []).find((candidate) => candidate.key === row.key);
  if (!entry) return undefined;
  if ((row.ciphertext !== null) !== (entry.secret === true))
    return {
      code: "value-must-be-entered-again",
      message:
        entry.secret === true
          ? "The setting became secret and its value is still stored in clear text; enter it again so it is stored encrypted."
          : "The setting is no longer secret and its value is stored encrypted; it is not moved into clear storage, so enter it again.",
    };
  if (row.value === null) return undefined;
  const reasons: string[] = [];
  for (const target of entry.targets) {
    const component = componentTarget(target);
    if (!component) continue;
    const schema = targetSchema(component, { services, integrations });
    if (!schema || projectable(schema, component.key, row.value, false)) continue;
    const refusal =
      fieldRefusal(schema, component.key, row.value) ?? `"${component.key}" does not accept it`;
    reasons.push(`${component.kind} "${component.id}" refuses it: ${refusal}`);
  }
  return reasons.length > 0
    ? {
        code: "value-refused",
        message: `The stored value no longer reaches its targets; enter a new one. ${reasons.join("; ")}`,
      }
    : undefined;
}

/** The extension setting that manages a component key, or null. */
export async function managedSettingFor(
  component: `service:${string}` | `integration:${string}`,
  key: string,
  database: typeof db = db,
): Promise<{ extensionId: string; key: string } | null> {
  return (await managedSettingsFor(component, [key], database)).get(key) ?? null;
}

/** The extension settings that manage any of a component's `keys`, by key, with one read. */
export async function managedSettingsFor(
  component: `service:${string}` | `integration:${string}`,
  keys: readonly string[],
  database: typeof db = db,
): Promise<Map<string, { extensionId: string; key: string }>> {
  const managed = new Map<string, { extensionId: string; key: string }>();
  if (keys.length === 0) return managed;
  // Matched on the installed manifest's targets, as the projection is: the
  // stored targets lag behind an update until its rows are staged again.
  const targets = managedSettingTargets(await readCurrentExtensionSettingRows(database));
  for (const key of keys) {
    const setting = targets.get(`${component}:${key}`);
    if (setting) managed.set(key, setting);
  }
  return managed;
}

/** The extension whose capability token a consumer holds under `key`, or null. */
export async function managedCapabilityTokenFor(
  consumerId: string,
  key: string,
  database: typeof db = db,
): Promise<{ extensionId: string; key: string } | null> {
  const consumed = PLATFORM_CAPABILITY_CONSUMERS[consumerId] ?? [];
  // On the installed manifest's targets, like the projection.
  const rows = await readCurrentExtensionSettingRows(database);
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
