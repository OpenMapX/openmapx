import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalExtensionLocator,
  extensionLocatorSchema,
  extensionManifestSchema,
} from "@openmapx/extension-contracts/extension";
import { approvedGrantsSchema } from "@openmapx/extension-contracts/grants";
import z from "zod/v4";
import { extensionClaims, hostExtensionValues as values } from "../api/contracts/extension-host";
import { componentIdSchema } from "../component-id";
import { executionRefSchema } from "../ops/execution-ref";
import { atomicWrite, fsyncTrustedDirectory } from "../release-files";
import { agentStatePaths } from "./agent-state";
import { capabilitySecretKey, PLATFORM_CAPABILITY_CONSUMERS } from "./capability-endpoints";
import { readOwnedStateFile } from "./deployment";
import { roleGrantSchema } from "./extension-database-provisioning";
import { assertOwnDirectory } from "./integration-records";

const transactionId = z.string().regex(/^txn1_[a-f0-9]{24}$/);
const ids = z.array(componentIdSchema).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const names = z.array(z.string().min(1).max(256)).max(1024);
const decision = z.strictObject({
  transactionId,
  manifest: extensionManifestSchema,
  sourceTrust: z.enum(["community", "verified"]),
  sourceUrl: extensionLocatorSchema.optional(),
  catalogUrl: extensionLocatorSchema.optional(),
  approvedGrants: approvedGrantsSchema,
  state: z.enum(["enabled", "disabled", "retained"]),
  settingsRef: transactionId.nullable(),
  dormantGenerated: z.array(z.string().min(1).max(64)).max(256).optional(),
  // Sorted file lists are already recorded by the children. Pin their digest
  // and keep each child's original transaction after it settles.
  repositories: z.record(
    z.string().regex(/^[a-f0-9]{16}$/),
    z.strictObject({
      transactionId,
      commit: z.string().regex(/^[a-f0-9]{40}$/),
      digest,
    }),
  ),
  integrations: z.record(
    componentIdSchema,
    z.strictObject({
      transactionId: z.string().regex(/^itx1_[a-f0-9]{24}$/),
      digest,
    }),
  ),
  // Removal keeps source-bound names, including roles no longer in the checkout.
  retainedClaims: extensionClaims.optional(),
  retainedVolumes: names.optional(),
});
const recordSchema = z
  .strictObject({
    version: z.literal(1),
    id: componentIdSchema,
    previous: decision.nullable(),
    next: decision,
    pending: z
      .strictObject({
        transactionId,
        phase: z.enum(["prepared", "published"]),
        action: z.enum(["install", "update", "enable", "disable", "remove", "purge", "settings"]),
        selectionBefore: z.strictObject({ source: z.enum(["env", "file", "default"]), roots: ids }),
        addedRoots: ids,
        deselectedRoots: ids.optional(),
        runningBefore: ids,
        revisionBefore: z
          .string()
          .regex(/^cfg1_[A-Za-z0-9_-]{43}$/)
          .optional(),
        revision: z
          .string()
          .regex(/^cfg1_[A-Za-z0-9_-]{43}$/)
          .optional(),
        deltaRef: transactionId.optional(),
        superseded: transactionId.optional(),
        consumers: ids.optional(),
        consumerBaseline: z
          .string()
          .regex(/^cfg1_[A-Za-z0-9_-]{43}$/)
          .optional(),
        supersededConsumers: ids.optional(),
        changedServices: ids.optional(),
        dependencies: ids.optional(),
        fence: z
          .strictObject({
            id: z.uuid(),
            owner: executionRefSchema,
            phase: z.enum(["preparing", "prepared", "applied"]),
          })
          .optional(),
        roles: names.optional(),
        backup: z
          .strictObject({
            name: z.string().min(1).max(256),
            services: ids,
            complete: z.boolean(),
          })
          .optional(),
        resourcesBefore: z.strictObject({
          purgeInventory: z
            .record(z.string().max(280), z.union([digest, z.literal("absent")]))
            .optional(),
          volumes: names,
          networks: names,
          roles: names,
          schemas: names,
          grants: z.array(roleGrantSchema).max(1024).optional(),
          newSchemaGrants: z
            .array(roleGrantSchema.pick({ role: true, schemas: true }))
            .max(1024)
            .optional(),
        }),
      })
      .nullable(),
  })
  .refine(({ id, previous, next, pending }) => {
    if (next.manifest.id !== id || (previous && previous.manifest.id !== id)) return false;
    if (!pending) return previous === null;
    if (
      pending.transactionId !== next.transactionId ||
      previous?.transactionId === next.transactionId
    )
      return false;
    if (
      pending.deselectedRoots &&
      (pending.phase !== "published" ||
        !["disable", "remove"].includes(pending.action) ||
        pending.deselectedRoots.some((root) => !pending.selectionBefore.roots.includes(root)))
    )
      return false;
    if (
      pending.backup &&
      ((pending.action !== "update" && !(pending.superseded && pending.backup.complete)) ||
        (!pending.backup.complete && pending.phase !== "prepared"))
    )
      return false;
    if (
      pending.superseded &&
      (pending.action !== "disable" ||
        pending.phase !== "published" ||
        pending.superseded === next.transactionId)
    )
      return false;
    switch (pending.action) {
      case "purge":
        return previous?.state === "retained" && next.state === "retained";
      case "remove":
        return (
          next.state === "disabled" || (previous?.state === "disabled" && next.state === "retained")
        );
      case "disable":
        return next.state === "disabled";
      case "settings":
        return (
          previous !== null &&
          next.state !== "retained" &&
          isDeepStrictEqual(next, {
            ...previous,
            transactionId: next.transactionId,
            settingsRef: next.settingsRef,
          })
        );
      case "install":
        return (!previous || previous.state === "retained") && next.state === "enabled";
      case "enable":
        return previous?.state === "disabled" && next.state === "enabled";
      case "update":
        return !!previous && previous.state !== "retained" && next.state === "enabled";
    }
  });
export type ExtensionRecord = z.infer<typeof recordSchema>;
export type ExtensionDecision = ExtensionRecord["next"];
const maxBytes = 4 * 1024 * 1024;
const invalid = () => new Error("Invalid extension record");
function recordPath(infraDir: string, id: string) {
  return join(agentStatePaths(infraDir).extensions, `${componentIdSchema.parse(id)}.json`);
}
function ensureDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertOwnDirectory(directory, process.geteuid?.() ?? 0);
  fsyncTrustedDirectory(dirname(directory));
}

/** Called by the host under the extension lease. The rename is the decision point. */
export function writeExtensionRecord(infraDir: string, record: ExtensionRecord) {
  const value = recordSchema.parse(record);
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > maxBytes) throw invalid();
  ensureDirectory(agentStatePaths(infraDir).extensions);
  atomicWrite(recordPath(infraDir, value.id), bytes, 0o600);
}

export function readExtensionRecord(infraDir: string, id: string): ExtensionRecord | null {
  const path = recordPath(infraDir, id);
  const dir = agentStatePaths(infraDir).extensions;
  if (!existsSync(dir)) return null;
  assertOwnDirectory(dir, process.geteuid?.() ?? 0);
  const bytes = readOwnedStateFile(path, maxBytes, () => true);
  if (!bytes) return null;
  const parsed = recordSchema.safeParse(
    JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
  );
  if (!parsed.success || parsed.data.id !== id) throw invalid();
  return parsed.data;
}

export function extensionRecords(infraDir: string) {
  const dir = agentStatePaths(infraDir).extensions;
  if (!existsSync(dir)) return [];
  assertOwnDirectory(dir, process.geteuid?.() ?? 0);
  const files = readdirSync(dir)
    .filter((name) => !name.includes(".json.tmp-"))
    .sort();
  if (files.length > 512) throw invalid();
  return files.map((name) => {
    if (!name.endsWith(".json")) throw invalid();
    const record = readExtensionRecord(infraDir, name.slice(0, -5));
    if (!record) throw invalid();
    return record;
  });
}

/** Nothing in flight, including an already published decision waiting for reload, can be backed up. */
export function stableExtensionRecords(infraDir: string) {
  return extensionRecords(infraDir).map((record) => {
    if (record.pending)
      throw new Error(
        "Extension change in progress. Finish recovery before backing up or changing services.",
      );
    return record.next;
  });
}

// The API never mounts these files. Only the settings for the referenced
// transaction enter the private recovery kit; orphaned staged files do not.
export const EXTENSION_SETTINGS_KIT_PATH = "extension-settings.json";
function privateDirectory(infraDir: string, id: string) {
  return join(infraDir, "state", "extension-settings", componentIdSchema.parse(id));
}
function privatePath(infraDir: string, id: string, ref: string) {
  return join(privateDirectory(infraDir, id), `${transactionId.parse(ref)}.json`);
}
/** Only integration targets are projected into SQL, even for a shared key. */
export function integrationSettingProjection(manifest: ExtensionDecision["manifest"]) {
  const config = (manifest.config ?? []).flatMap((entry) => {
    const targets = entry.targets.filter(
      (t) => "component" in t && t.component.startsWith("integration:"),
    );
    return targets.length ? [{ ...entry, targets }] : [];
  });
  return { ...manifest, services: [], config };
}

/** Catalogs may move a manifest between releases. Direct installs have only the manifest URL. */
export function publisherKey(sourceUrl?: string, catalogUrl?: string): string {
  if (catalogUrl !== undefined) return `catalog:${canonicalExtensionLocator(catalogUrl)}`;
  return sourceUrl === undefined ? "local" : canonicalExtensionLocator(sourceUrl);
}

/** Active updates can redirect a setting. A kept secret is bound to the
 * publisher and to the exact recipients it had before it went out of use. */
export function keptGeneratedSettingProblem(
  previous: ExtensionDecision,
  next: Pick<ExtensionDecision, "manifest" | "sourceUrl" | "catalogUrl"> & {
    sourceTrust: ExtensionDecision["sourceTrust"] | "built-in";
  },
  stored: readonly { key: string; generated: boolean; targets: readonly unknown[] }[] = [],
) {
  const sameSource =
    previous.sourceTrust === next.sourceTrust &&
    publisherKey(previous.sourceUrl, previous.catalogUrl) ===
      publisherKey(next.sourceUrl, next.catalogUrl);
  const declared = new Map(previous.manifest.config?.map((entry) => [entry.key, entry]));
  const kept = new Map(
    stored
      .filter(
        (row) =>
          row.generated && !declared.has(row.key) && !previous.dormantGenerated?.includes(row.key),
      )
      .map((row) => [row.key, row.targets]),
  );
  for (const entry of declared.values())
    if (entry.generated && (previous.state === "retained" || !sameSource))
      kept.set(entry.key, entry.targets);
  for (const [key, targets] of kept) {
    const entry = next.manifest.config?.find((item) => item.key === key);
    if (
      !sameSource ||
      (entry && (!entry.generated || !isDeepStrictEqual(new Set(targets), new Set(entry.targets))))
    )
      return {
        key,
        message: `The kept generated secret "${key}" cannot be reused. Use a release from the same source with the original recipients, or purge the extension's data.`,
      };
  }
  return null;
}

// Dormant secrets stay in the same private transaction, even if a later
// manifest uses the name for an unrelated active setting.
const privateValues = z
  .array(
    z.union([
      values.element,
      values.element.options[1].extend({
        dormant: z.literal(true),
        publisher: z.string().min(1).max(8192),
        trust: decision.shape.sourceTrust,
        targets: extensionManifestSchema.shape.config.unwrap().element.shape.targets,
      }),
    ]),
  )
  .max(512);

function checkedValues(
  manifest: ExtensionDecision["manifest"],
  input: unknown,
  dormant: readonly string[] = [],
) {
  const parsed = privateValues.parse(input);
  const keys = new Set<string>();
  for (const item of parsed) {
    const definition = manifest.config?.find((entry) => entry.key === item.key);
    const sealed = "sealed" in item;
    const hidden = "dormant" in item;
    const slot = hidden ? `dormant:${item.key}` : item.key;
    if (
      keys.has(slot) ||
      (hidden
        ? !dormant.includes(item.key)
        : !definition || (definition.secret === true) !== sealed)
    )
      throw new Error("Extension settings do not match the manifest");
    keys.add(slot);
  }
  if (dormant.some((key) => !keys.has(`dormant:${key}`))) throw invalid();
  return parsed;
}

export function writeExtensionValues(
  infraDir: string,
  manifest: ExtensionDecision["manifest"],
  ref: string,
  input: z.infer<typeof privateValues>,
  dormant?: readonly string[],
) {
  const path = privatePath(infraDir, manifest.id, ref);
  const bytes = JSON.stringify(checkedValues(manifest, input, dormant));
  if (Buffer.byteLength(bytes) > maxBytes) throw invalid();
  ensureDirectory(dirname(dirname(path)));
  ensureDirectory(dirname(path));
  const old = readOwnedStateFile(path, maxBytes, () => true);
  if (old && !old.equals(Buffer.from(bytes)))
    throw new Error("Extension settings differ from the saved transaction");
  if (!old) atomicWrite(path, bytes, 0o600);
}
export function readExtensionValues(
  infraDir: string,
  { manifest, settingsRef, dormantGenerated }: ExtensionDecision,
  includeDormant = false,
) {
  if (!settingsRef) return [];
  const path = privatePath(infraDir, manifest.id, settingsRef);
  assertOwnDirectory(dirname(dirname(path)), process.geteuid?.() ?? 0);
  assertOwnDirectory(dirname(path), process.geteuid?.() ?? 0);
  const bytes = readOwnedStateFile(path, maxBytes, () => true);
  if (!bytes) throw new Error("Missing private extension settings");
  return checkedValues(manifest, JSON.parse(bytes.toString("utf8")), dormantGenerated).filter(
    (item) => includeDormant || !("dormant" in item),
  );
}

export function extensionSettingsEntry(infraDir: string) {
  const rows = stableExtensionRecords(infraDir)
    .filter((x) => x.settingsRef)
    .map((x) => ({
      id: x.manifest.id,
      ref: x.settingsRef,
      values: readExtensionValues(infraDir, x, true),
    }));
  if (!rows.length) return null;
  const bytes = Buffer.from(JSON.stringify(rows));
  if (bytes.length > 64 * 1024 * 1024) throw invalid();
  return { path: EXTENSION_SETTINGS_KIT_PATH, mode: 0o600, bytes };
}
export function restoreExtensionValues(
  infraDir: string,
  entries: ReadonlyMap<string, { bytes: Buffer }>,
) {
  const entry = entries.get(EXTENSION_SETTINGS_KIT_PATH);
  const rows = entry
    ? z
        .array(z.strictObject({ id: componentIdSchema, ref: transactionId, values: privateValues }))
        .max(512)
        .parse(JSON.parse(entry.bytes.toString("utf8")))
    : [];
  const required = stableExtensionRecords(infraDir).filter((x) => x.settingsRef);
  if (
    required.length !== rows.length ||
    required.some((x, i) => x.manifest.id !== rows[i]?.id || x.settingsRef !== rows[i]?.ref)
  )
    throw new Error("Extension settings do not match the restored records");
  for (const [i, record] of required.entries()) {
    const row = rows[i];
    if (!row) throw invalid();
    writeExtensionValues(infraDir, record.manifest, row.ref, row.values, record.dormantGenerated);
  }
}

/** Forget a completed purge or an undone fresh install under the writer's lease. */
export function deleteExtensionRecord(infraDir: string, id: string, expected: string) {
  const record = readExtensionRecord(infraDir, id);
  if (!record?.pending || record.pending.transactionId !== expected) throw invalid();
  const file = recordPath(infraDir, id);
  rmSync(file);
  fsyncTrustedDirectory(dirname(file));
}

/** Only a completed purge or an undone fresh install can discard every value. */
export function sweepExtensionValues(infraDir: string, id: string, discardedTransaction?: string) {
  const record = readExtensionRecord(infraDir, id);
  // A missing parent is not proof that surviving private values are obsolete.
  if (!record) return;
  const { pending, previous, next } = record;
  if (
    discardedTransaction &&
    (pending?.transactionId !== discardedTransaction ||
      !(
        pending.action === "purge" ||
        (pending.action === "install" && pending.phase === "prepared" && !previous)
      ))
  )
    throw invalid();
  const directory = privateDirectory(infraDir, id);
  if (!existsSync(directory)) return;
  assertOwnDirectory(dirname(directory), process.geteuid?.() ?? 0);
  assertOwnDirectory(directory, process.geteuid?.() ?? 0);
  const live = discardedTransaction
    ? []
    : [previous?.settingsRef, next.settingsRef, pending?.deltaRef];
  for (const file of readdirSync(directory)) {
    const match = /^(txn1_[a-f0-9]{24})\.json(\.tmp-\d+-[a-f0-9-]+)?$/.exec(file);
    if (match && (match[2] || !live.includes(match[1])))
      rmSync(join(directory, file), { force: true });
  }
  fsyncTrustedDirectory(directory);
}

export function settingServiceTargets(
  extensionId: string,
  targets: NonNullable<ExtensionDecision["manifest"]["config"]>[number]["targets"],
) {
  return targets.flatMap((t) => {
    if ("capability" in t)
      return Object.entries(PLATFORM_CAPABILITY_CONSUMERS).flatMap(([serviceId, consumed]) =>
        consumed.includes(t.capability)
          ? [{ serviceId, key: capabilitySecretKey(t.capability, extensionId) }]
          : [],
      );
    return t.component.startsWith("service:")
      ? [{ serviceId: t.component.slice(8), key: t.key }]
      : [];
  });
}
