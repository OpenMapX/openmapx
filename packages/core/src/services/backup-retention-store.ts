/** Node-only migration of portable expiry ceilings under the backup-store lock. */
import { type Dir, opendirSync } from "node:fs";
import { join } from "node:path";
import { AnchoredDirectory, sameInode } from "../build-artifacts/filesystem";
import { BACKUP_INVENTORY_MAX_ENTRIES, BACKUP_STORE_MAX_ENTRIES } from "../ops/backup-prune";
import { BACKUP_FORMAT_VERSION } from "./backup-format";
import { BACKUP_MANIFEST_MAX_BYTES } from "./backup-manifest";
import { backupRetentionExpiry } from "./backup-retention";
import { withRecoverableLock } from "./recoverable-lock";

export { BACKUP_STORE_MAX_ENTRIES };

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BACKUP_STORE_LOCK_FILE = ".backup-store.lock";
const IMPORT_ENTRY = /^\.import-[a-f0-9]{16}$/;

/**
 * Refuses a new backup when the store already holds as many backups as its
 * inventories account for. Lock files, import leftovers and entries that are
 * not backup directories do not count. A store with more entries than it
 * accounts for at all is refused without reading further. The caller holds
 * the store lock, so two creates cannot both take the last place.
 */
export function assertBackupStoreHasRoom(infraDir: string): void {
  let directory: Dir;
  try {
    directory = opendirSync(join(infraDir, "backups"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    let entries = 0;
    let backups = 0;
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      entries += 1;
      if (entries > BACKUP_STORE_MAX_ENTRIES)
        throw Error(
          `The backup store holds more than ${BACKUP_STORE_MAX_ENTRIES} entries; remove what is not a backup first`,
        );
      if (entry.isDirectory() && namePattern.test(entry.name)) backups += 1;
      if (backups >= BACKUP_INVENTORY_MAX_ENTRIES)
        throw Error(
          `The backup store already holds ${BACKUP_INVENTORY_MAX_ENTRIES} backups; prune or delete backups first`,
        );
    }
  } finally {
    directory.closeSync();
  }
}

/** Whether a name in the backups directory is an import's extraction directory. */
export function isBackupImportEntry(name: string): boolean {
  return IMPORT_ENTRY.test(name);
}

/** The lock every backup create, restore, delete, prune and retention change holds. */
export function backupStoreLockPath(infraDir: string): string {
  return join(infraDir, "backups", BACKUP_STORE_LOCK_FILE);
}

/** Whether a name in the backups directory is the store lock or one of its reclaim files. */
export function isBackupStoreLockEntry(name: string): boolean {
  return name.startsWith(BACKUP_STORE_LOCK_FILE);
}

/**
 * Runs `run` holding the backup-store lock. It is held across a whole backup
 * effect, so a second one waits up to a minute and is then refused as busy. A
 * holder that died is reclaimed under the recoverable lock's rules.
 */
export function withBackupStoreLock<T>(
  infraDir: string,
  run: () => Promise<T> | T,
  signal?: AbortSignal,
  waitMs = 60_000,
): Promise<T> {
  return withRecoverableLock(
    backupStoreLockPath(infraDir),
    { purpose: "backup-store", waitMs, ...(signal ? { signal } : {}) },
    run,
  );
}
function retainEntryCeiling(root: AnchoredDirectory, name: string, retentionDays: number): void {
  const directory = root.directory(name);
  try {
    let bytes: Buffer;
    try {
      bytes = directory.read("manifest.json", BACKUP_MANIFEST_MAX_BYTES, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return;
    } // Corrupt entries remain separate from restorable archives.
    if (
      !manifest ||
      typeof manifest !== "object" ||
      Array.isArray(manifest) ||
      manifest.name !== name ||
      manifest.formatVersion !== BACKUP_FORMAT_VERSION ||
      typeof manifest.createdAt !== "string" ||
      !Array.isArray(manifest.services)
    )
      return;
    let expiresAt: string;
    try {
      expiresAt = backupRetentionExpiry(manifest.createdAt, retentionDays, manifest.expiresAt);
    } catch {
      return;
    } // Invalid expiry metadata is not a restorable manifest.
    if (expiresAt === manifest.expiresAt) return;
    const original = directory.fileIdentity("manifest.json", false);
    directory.write(
      "manifest.json",
      `${JSON.stringify({ ...manifest, expiresAt }, null, 2)}\n`,
      false,
      () => {
        if (
          !sameInode(original, directory.fileIdentity("manifest.json", false)) ||
          !directory.read("manifest.json", BACKUP_MANIFEST_MAX_BYTES, false).equals(bytes)
        )
          throw Error("Backup changed during expiry migration");
      },
    );
  } finally {
    directory.close();
  }
}

/**
 * Lowers every backup's stamped expiry to the ceiling `retentionDays` gives.
 * The lock and import leftovers are passed over; any other entry that has an
 * unsafe name, is not a directory, or cannot be read or rewritten is left as
 * it is and returned in `skipped`, so one bad entry stops no retention change.
 * Only a store root that cannot be trusted throws. The backups in `reading`
 * keep their manifest, since an off-host copy fails when it changes underneath.
 */
export function retainBackupExpiryCeilings(
  infraDir: string,
  retentionDays: number,
  reading: readonly (string | null)[] = [],
): { skipped: string[] } {
  backupRetentionExpiry(new Date(0).toISOString(), retentionDays);
  const infra = new AnchoredDirectory(infraDir);
  const skipped: string[] = [];
  let root: AnchoredDirectory | undefined;
  try {
    try {
      root = infra.directory("backups");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { skipped };
      throw error;
    }
    for (const name of root.listBounded(BACKUP_STORE_MAX_ENTRIES).sort()) {
      if (isBackupStoreLockEntry(name) || isBackupImportEntry(name)) continue;
      if (reading.includes(name)) continue;
      try {
        if (!namePattern.test(name)) throw Error("Backup entry name is unsafe");
        retainEntryCeiling(root, name, retentionDays);
      } catch {
        skipped.push(name);
      }
    }
    root.check();
    return { skipped };
  } finally {
    root?.close();
    infra.close();
  }
}

/** Caller already holds the configuration writer; lock order is writer→backup. */
export async function withBackupRetentionPolicyChange<T>(
  infraDir: string,
  oldDays: number,
  newDays: number,
  run: () => Promise<T>,
): Promise<T> {
  if (oldDays === newDays) return run();
  const infra = new AnchoredDirectory(infraDir);
  let root: AnchoredDirectory | undefined;
  try {
    try {
      root = infra.directory("backups");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return run();
      throw error;
    }
    // Use the actual store path while retaining its opened identity. Both remain
    // checked before and after the lock's critical section.
    const opened = root;
    return await withBackupStoreLock(infraDir, async () => {
      opened.check();
      retainBackupExpiryCeilings(infraDir, Math.min(oldDays, newDays));
      const value = await run();
      opened.check();
      return value;
    });
  } finally {
    root?.close();
    infra.close();
  }
}
