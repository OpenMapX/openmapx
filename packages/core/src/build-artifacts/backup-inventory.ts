import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES,
  OPS_MAX_BACKUP_ID_LENGTH,
  OPS_MAX_BACKUP_INVENTORY_ENTRIES,
  OPS_MAX_RESULT_BYTES,
  type OpsOperation,
  type OpsResultFor,
} from "../ops/contract";
import * as coreServices from "../services";
import {
  type DescriptorDirectoryEntry,
  listDescriptorAnchoredDirectory,
  readDescriptorAnchoredUtf8,
} from "./descriptor-file";

const MAX_BACKUP_VOLUMES = 4_096;
const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
type BackupInventoryEntry = OpsResultFor<"backup.list">["backups"][number];
interface ParsedBackupManifest {
  manifest: coreServices.BackupManifest;
  /** SHA-256 of the exact manifest bytes that were parsed. */
  manifestDigest: string;
  manifestWithoutExpirySha256: string;
}

/**
 * Backup reads are anchored here, at the directory rendering creates owner-only,
 * not at the checkout root: git leaves the checkout's own directories
 * group-writable under a umask of 002, and they hold no backup.
 */
export function backupRoot(rootDir: string): string {
  return join(rootDir, "infra", "docker", "backups");
}

export function assertBackupId(backupId: string): void {
  if (
    backupId.length < 1 ||
    backupId.length > OPS_MAX_BACKUP_ID_LENGTH ||
    !BACKUP_ID.test(backupId)
  ) {
    throw new Error("Backup authority rejected");
  }
}

function strictDirectory(path: string): ReturnType<typeof lstatSync> | null {
  try {
    const stats = lstatSync(path);
    if (!stats.isDirectory() || stats.isSymbolicLink())
      throw new Error("Backup authority rejected");
    return stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Backup authority rejected");
  }
}

function parseManifest(rootDir: string, backupId: string): ParsedBackupManifest {
  let candidate: unknown;
  let contents: string;
  try {
    contents = readDescriptorAnchoredUtf8(backupRoot(rootDir), [backupId, "manifest.json"], {
      minimumBytes: 1,
      maximumBytes: coreServices.BACKUP_MANIFEST_MAX_BYTES,
    });
    candidate = JSON.parse(contents);
  } catch {
    throw new Error("Backup authority rejected");
  }
  let manifest: coreServices.BackupManifest;
  try {
    manifest = coreServices.parseBackupManifest(candidate, `backup ${backupId}`);
  } catch {
    throw new Error("Backup authority rejected");
  }
  if (manifest.name !== backupId) throw new Error("Backup authority rejected");
  return {
    manifest,
    manifestDigest: createHash("sha256").update(contents).digest("hex"),
    manifestWithoutExpirySha256: coreServices.backupManifestWithoutExpirySha256(
      candidate as Record<string, unknown>,
    ),
  };
}

/**
 * The labels of a backup in the instance's backup directory, as its manifest
 * names them; null when the backup does not exist or its manifest is not one
 * this agent reads.
 */
export function readBackupLabels(rootDir: string, backupId: string): Record<string, string> | null {
  try {
    assertBackupId(backupId);
    return { ...parseManifest(rootDir, backupId).manifest.labels };
  } catch {
    return null;
  }
}

function corruptEntry(
  backupId: string,
  reason: "missing_manifest" | "invalid_manifest" | "unsafe_entry",
): BackupInventoryEntry {
  return {
    backupId,
    createdAt: new Date(0).toISOString(),
    serviceCount: 0,
    volumeCount: 0,
    totalBytes: 0,
    corrupt: true,
    corruptReason: reason,
  };
}

/** A recorded time as the result writes it, to the millisecond. */
function resultTime(at: string): string {
  return new Date(at).toISOString();
}

/** The listing of the store's root, and what it left out. */
interface BackupStoreListing {
  /** Every directory with a backup's name, in code-unit order. */
  names: string[];
  /** Every link, file or other entry with a backup's name, in code-unit order, up to the bound. */
  unsafeNames: string[];
  importLeftovers: string[];
  /** Entries left out other than the store lock and import leftovers, up to the bound. */
  strays: number;
}

/** Code-unit order, the same on every host whatever its locale. */
function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Lists the backups in the store's root: the directories with a backup's
 * name. A link, file or other entry with a backup's name is listed apart as
 * unsafe. The store lock, which exists for the whole of every backup
 * operation, import leftovers and every other entry (a name outside the
 * backup-name pattern) are left out, and none of them fails the listing; more
 * backups than the store's bound does.
 */
function listBackupStore(rootDir: string): BackupStoreListing {
  const importLeftovers: string[] = [];
  const unsafeNames: string[] = [];
  let strays = 0;
  const entries = listDescriptorAnchoredDirectory(backupRoot(rootDir), [], {
    maximumEntries: coreServices.BACKUP_STORE_MAX_ENTRIES,
    skip: (name, type) => {
      if (coreServices.isBackupStoreLockEntry(name)) return true;
      if (coreServices.isBackupImportEntry(name)) {
        if (importLeftovers.length < BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS)
          importLeftovers.push(name);
        return true;
      }
      if (BACKUP_ID.test(name) && name.length <= OPS_MAX_BACKUP_ID_LENGTH) {
        if (type === "directory") return false;
        if (unsafeNames.length < coreServices.BACKUP_STORE_MAX_ENTRIES) {
          unsafeNames.push(name);
          return true;
        }
      }
      strays = Math.min(strays + 1, coreServices.BACKUP_STORE_MAX_ENTRIES);
      return true;
    },
  });
  importLeftovers.sort(codeUnitOrder);
  unsafeNames.sort(codeUnitOrder);
  return {
    names: entries.map(({ name }) => name).sort(codeUnitOrder),
    unsafeNames,
    importLeftovers,
    strays,
  };
}

/** Whether nothing at all, not even a stray file, has this name in the store's root. */
function storeEntryAbsent(rootDir: string, name: string): boolean {
  try {
    lstatSync(join(backupRoot(rootDir), name));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Whether each component file is listed in the backup's directory as a
 * regular file with its recorded size. Nothing is read.
 */
function componentFilesPresent(
  rootDir: string,
  backupId: string,
  manifest: coreServices.BackupManifest,
  children: readonly DescriptorDirectoryEntry[],
): boolean {
  const files = new Set(children.filter((child) => child.type === "file").map(({ name }) => name));
  const directory = join(backupRoot(rootDir), backupId);
  for (const component of [...manifest.components, ...manifest.foreignComponents]) {
    if (!files.has(component.file)) return false;
    try {
      const stats = lstatSync(join(directory, component.file));
      if (!stats.isFile() || stats.size !== component.sizeBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inventoryComponents(
  manifest: coreServices.BackupManifest,
): NonNullable<BackupInventoryEntry["components"]> {
  const byFile = new Map<
    string,
    coreServices.BackupComponent | coreServices.ForeignBackupComponent
  >();
  for (const component of [...manifest.components, ...manifest.foreignComponents])
    byFile.set(component.file, component);
  return manifest.componentOrder.flatMap((file) => {
    const component = byFile.get(file);
    if (!component) return [];
    const ids =
      component.kind === "database" || component.kind === "volume"
        ? {
            serviceId: (component as coreServices.BackupDatabaseComponent).service,
            volumeId: (component as coreServices.BackupDatabaseComponent).volume,
          }
        : {};
    return [
      {
        kind: component.kind,
        ...ids,
        sizeBytes: component.sizeBytes,
        sha256: component.sha256,
      },
    ];
  });
}

function inventoryChecks(
  record: coreServices.BackupCheckRecord,
  manifest: coreServices.BackupManifest,
): NonNullable<BackupInventoryEntry["checks"]> {
  const checks = coreServices.checksFor(record, manifest);
  return {
    integrity: checks?.integrity
      ? { at: resultTime(checks.integrity.at), ok: checks.integrity.ok }
      : null,
    restoreTest: checks?.restoreTest
      ? {
          at: resultTime(checks.restoreTest.at),
          ok: checks.restoreTest.ok,
          durationMs: checks.restoreTest.durationMs,
          skipped: checks.restoreTest.skipped,
        }
      : null,
  };
}

function lastPruneOf(
  record: coreServices.BackupCheckRecord,
): OpsResultFor<"backup.list">["lastPrune"] {
  const prune = record.lastPrune;
  if (!prune) return null;
  return {
    at: resultTime(prune.at),
    ok: prune.ok,
    ...(prune.problems ? { problems: [...prune.problems] } : {}),
  };
}

/** One backup as the inventory lists it, from its directory listing and manifest. */
function inventoryEntry(
  rootDir: string,
  backupId: string,
  record: coreServices.BackupCheckRecord,
  instanceId: string | null,
  keys: coreServices.BackupManifest["keys"] | null,
): BackupInventoryEntry | null {
  let parsed: ParsedBackupManifest;
  let children: DescriptorDirectoryEntry[];
  try {
    children = listDescriptorAnchoredDirectory(backupRoot(rootDir), [backupId], {
      maximumEntries: MAX_BACKUP_VOLUMES + 1,
    });
    if (!children.some((child) => child.name === "manifest.json" && child.type === "file"))
      return corruptEntry(backupId, "missing_manifest");
    parsed = parseManifest(rootDir, backupId);
  } catch {
    if (storeEntryAbsent(rootDir, backupId)) return null;
    return corruptEntry(backupId, "invalid_manifest");
  }
  const { manifest } = parsed;
  const files = [...manifest.components, ...manifest.foreignComponents];
  const present = componentFilesPresent(rootDir, backupId, manifest, children);
  return {
    backupId,
    createdAt: resultTime(manifest.createdAt),
    expiresAt: resultTime(manifest.expiresAt),
    release: manifest.release?.release ?? null,
    manifestDigest: parsed.manifestDigest,
    manifestWithoutExpirySha256: parsed.manifestWithoutExpirySha256,
    formatVersion: manifest.formatVersion,
    scope: manifest.scope,
    labels: { ...manifest.labels },
    components: inventoryComponents(manifest),
    extensions: manifest.components.flatMap((component) =>
      component.kind === "extension-state"
        ? component.extensions.map(({ id, version }) => ({ id, version }))
        : [],
    ),
    checks: inventoryChecks(record, manifest),
    restorable: coreServices.fullRestoreRefusal(manifest) === null,
    ...coreServices.backupOwnership(manifest, instanceId, keys),
    serviceCount: manifest.services.length,
    volumeCount: manifest.components.filter(
      (component) => component.kind === "database" || component.kind === "volume",
    ).length,
    totalBytes: files.reduce((total, component) => total + component.sizeBytes, 0),
    ...(present ? {} : { corrupt: true, corruptReason: "missing_file" as const }),
  };
}

/**
 * One page of the inventory: the backups named after the cursor, in
 * code-unit order, while the page stays within its limit and, with the
 * envelope reserve, within the result budget. A page always carries at least
 * one backup when any follows the cursor; the contract's bounds guarantee
 * that one entry fits. The store-wide fields come from the whole root
 * listing and the check record, so every page carries the same.
 */
export function inspectBackupInventory(
  rootDir: string,
  page: Pick<Extract<OpsOperation, { kind: "backup.list" }>, "cursor" | "limit">,
  metadata: BackupMetadata | null,
): OpsResultFor<"backup.list"> {
  const record = coreServices.readBackupChecks(join(rootDir, "infra", "docker"));
  const keys = metadata?.keys ?? null;
  const store = {
    retentionDays: metadata?.retentionDays ?? null,
    ...(metadata?.recipients ? { recipients: metadata.recipients } : {}),
    verifying: metadata?.verifying ?? false,
    restoreTests: record.restoreTests.map((test) => ({ ...test, at: resultTime(test.at) })),
    instanceId: metadata?.instanceId ?? null,
    lastPrune: lastPruneOf(record),
  };
  const root = backupRoot(rootDir);
  if (!strictDirectory(root))
    return { backups: [], nextCursor: null, warningCount: 0, importLeftovers: [], ...store };
  const { names, unsafeNames, importLeftovers, strays } = listBackupStore(rootDir);
  const unsafe = new Set(unsafeNames);
  const listed = [...names, ...unsafeNames].sort(codeUnitOrder);
  const { cursor } = page;
  const following = cursor === undefined ? listed : listed.filter((name) => name > cursor);
  const limit = page.limit ?? OPS_MAX_BACKUP_INVENTORY_ENTRIES;
  const backups: BackupInventoryEntry[] = [];
  let more = false;
  let entryBytes = 0;
  for (const name of following) {
    if (backups.length >= limit) {
      more = true;
      break;
    }
    const entry = unsafe.has(name)
      ? corruptEntry(name, "unsafe_entry")
      : inventoryEntry(rootDir, name, record, store.instanceId, keys);
    if (!entry) continue;
    // The entry and, after the first, the comma that separates it.
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (backups.length > 0 ? 1 : 0);
    if (
      backups.length > 0 &&
      entryBytes + bytes + OPS_BACKUP_LIST_ENVELOPE_RESERVE_BYTES > OPS_MAX_RESULT_BYTES
    ) {
      more = true;
      break;
    }
    backups.push(entry);
    entryBytes += bytes;
  }
  const last = backups.at(-1);
  return {
    backups,
    nextCursor: more && last ? last.backupId : null,
    warningCount: strays,
    importLeftovers,
    ...store,
  };
}

export async function inspectBackupAuthority(
  rootDir: string,
  kind: "backup.export.open",
  backupId: string,
): Promise<boolean> {
  try {
    assertBackupId(backupId);
    if (!strictDirectory(backupRoot(rootDir))) return false;
    if (!listBackupStore(rootDir).names.includes(backupId)) return false;
    // An export reads the backup, so its manifest must parse.
    parseManifest(rootDir, backupId);
    return kind === "backup.export.open";
  } catch {
    return false;
  }
}

function readInstanceIdOrNull(infraDir: string): string | null {
  try {
    return coreServices.readInstanceId(infraDir);
  } catch {
    return null;
  }
}

/** The applied retention ceiling, or null when the host setting is invalid. */
function readRetentionDaysOrNull(): number | null {
  try {
    return coreServices.hostBackupRetentionDays();
  } catch {
    return null;
  }
}

/** The operator's current recipients, or undefined if the file or keys cannot be read. */
function readRecipientsOrUndefined(infraDir: string): string[] | undefined {
  try {
    return coreServices.readHostBackupRecipients(infraDir);
  } catch {
    return undefined;
  }
}

import { BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS } from "../ops/backup-prune";
export type BackupMetadata = Omit<Awaited<ReturnType<typeof backupMetadata>>, "recipients"> & {
  recipients?: string[];
};
export async function backupMetadata(infraDir: string) {
  let keys: coreServices.BackupManifest["keys"] | null = null;
  try {
    keys = coreServices.readBackupKeyFingerprints(infraDir);
  } catch {
    /* No automatic use without ownership evidence. */
  }
  return {
    keys,
    recipients: readRecipientsOrUndefined(infraDir),
    instanceId: readInstanceIdOrNull(infraDir),
    retentionDays: readRetentionDaysOrNull(),
    verifying: await coreServices.recoverableLockHeld(
      join(infraDir, coreServices.BACKUP_RESTORE_TEST_LOCK_FILE),
    ),
  };
}
