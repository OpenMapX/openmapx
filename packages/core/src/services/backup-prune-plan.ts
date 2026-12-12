/** Read-only, descriptor-anchored prune inventory. Caller owns the backup-store lock. */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { AnchoredDirectory, type FileIdentity, identity } from "../build-artifacts/filesystem";
import { canonicalJson } from "../ops/canonical-json";
import { BACKUP_FORMAT_VERSION } from "./backup-format";
import { BACKUP_MANIFEST_MAX_BYTES } from "./backup-manifest";
import { backupRetentionExpiry } from "./backup-retention";
import {
  BACKUP_STORE_MAX_ENTRIES,
  isBackupImportEntry,
  isBackupStoreLockEntry,
} from "./backup-retention-store";
import { requiredRevertBackup } from "./release-updates";

const BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface BackupPruneCandidate {
  backupId: string;
  createdAt: string;
  expiresAt: string;
  totalBytes: number;
  corrupt: boolean;
}

export type BackupPruneSkipReason =
  | "unsafe_name"
  | "not_directory"
  | "unsafe_member"
  | "unreadable";

/** An entry the inventory cannot trust: reported, never a candidate. */
export interface BackupPruneSkipped {
  /** Null for a name outside the backup-name pattern. */
  backupId: string | null;
  reason: BackupPruneSkipReason;
}

class SkippedEntry extends Error {
  constructor(readonly reason: BackupPruneSkipReason) {
    super(`Backup entry skipped: ${reason}`);
  }
}

/**
 * The prune inventory of the backups directory. The lock is passed over and
 * import leftovers are listed in `importLeftovers`. Every other entry is
 * inspected on its own: one with an unsafe name, one that is not a directory,
 * holds an unsafe member or cannot be read becomes a `skipped` record, bound
 * into the inventory digest, and is never a candidate. Refuse an unreadable
 * update history, an unsafe store or more than `BACKUP_STORE_MAX_ENTRIES`
 * entries.
 */
export function backupPruneInventory(infraDir: string, retentionDays: number, at = new Date()) {
  backupRetentionExpiry(new Date(0).toISOString(), retentionDays);
  if (!Number.isFinite(at.getTime())) throw Error("Prune observation time is invalid");
  const infra = new AnchoredDirectory(infraDir),
    candidates: BackupPruneCandidate[] = [],
    corruptBackups: string[] = [],
    skipped: BackupPruneSkipped[] = [],
    importLeftovers: string[] = [],
    records: unknown[] = [];
  let root: AnchoredDirectory | undefined,
    retainedCount = 0;
  const candidateIdentities: Record<string, FileIdentity> = {};
  try {
    try {
      root = infra.directory("backups");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (root) {
      const store = root;
      const required = requiredRevertBackup(infraDir);
      records.push({ root: identity(store.stat), required });
      for (const name of store.listBounded(BACKUP_STORE_MAX_ENTRIES).sort()) {
        if (isBackupStoreLockEntry(name)) continue;
        if (isBackupImportEntry(name)) {
          importLeftovers.push(name);
          continue;
        }
        let inspected: ReturnType<typeof inspectEntry>;
        try {
          inspected = inspectEntry(store, name, retentionDays, at);
        } catch (error) {
          const reason = error instanceof SkippedEntry ? error.reason : "unreadable";
          const entry = { backupId: BACKUP_NAME.test(name) ? name : null, reason };
          skipped.push(entry);
          records.push({ skipped: name, reason });
          continue;
        }
        const { record, corrupt, directory } = inspected;
        if (corrupt) corruptBackups.push(name);
        records.push(inspected.digestRecord);
        if (name !== required && Date.parse(record.expiresAt) < at.getTime()) {
          candidates.push(record);
          candidateIdentities[name] = directory;
        } else retainedCount++;
      }
      store.check();
    }
    return {
      inventoryDigest: createHash("sha256")
        .update("openmapx-backup-prune-inventory-v1\0")
        .update(canonicalJson(records))
        .digest("hex"),
      candidates,
      retainedCount,
      corruptBackups,
      candidateIdentities,
      skipped,
      importLeftovers,
    };
  } finally {
    root?.close();
    infra.close();
  }
}

function inspectEntry(root: AnchoredDirectory, name: string, retentionDays: number, at: Date) {
  if (!BACKUP_NAME.test(name)) throw new SkippedEntry("unsafe_name");
  const entry = lstatSync(root.name(name), { bigint: true });
  if (!entry.isDirectory()) throw new SkippedEntry("not_directory");
  const directory = root.directory(name);
  try {
    const membersSnapshot = () =>
      directory
        .listBounded(1025)
        .sort()
        .map((file) => {
          const stat = lstatSync(directory.name(file), { bigint: true });
          if (
            !stat.isFile() ||
            stat.nlink !== 1n ||
            stat.uid !== BigInt(process.getuid?.() ?? -1) ||
            (stat.mode & 0o022n) !== 0n
          )
            throw new SkippedEntry("unsafe_member");
          return {
            file,
            ...identity(stat),
            size: String(stat.size),
            modified: String(stat.mtimeNs),
            changed: String(stat.ctimeNs),
          };
        });
    const members = membersSnapshot();
    let createdAt = new Date(Number(directory.stat.mtimeMs)).toISOString(),
      stamped: unknown,
      corrupt = false,
      manifestDigest: string | null = null;
    try {
      const bytes = directory.read("manifest.json", BACKUP_MANIFEST_MAX_BYTES, false);
      manifestDigest = createHash("sha256").update(bytes).digest("hex");
      const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (
        manifest?.formatVersion !== BACKUP_FORMAT_VERSION ||
        manifest.name !== name ||
        typeof manifest.createdAt !== "string" ||
        !Array.isArray(manifest.services) ||
        !Number.isFinite(Date.parse(manifest.createdAt)) ||
        Date.parse(manifest.createdAt) > at.getTime()
      )
        throw Error("Invalid backup expiry metadata");
      backupRetentionExpiry(manifest.createdAt, retentionDays, manifest.expiresAt);
      createdAt = new Date(manifest.createdAt).toISOString();
      stamped = manifest.expiresAt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP")
        throw new SkippedEntry("unsafe_member");
      corrupt = true;
    }
    const observed = lstatSync(directory.path, { bigint: true });
    if (
      observed.mtimeNs !== directory.stat.mtimeNs ||
      observed.ctimeNs !== directory.stat.ctimeNs ||
      canonicalJson(membersSnapshot()) !== canonicalJson(members)
    )
      throw Error("Backup inventory changed during observation");
    const expiresAt = backupRetentionExpiry(createdAt, retentionDays, stamped),
      totalBytes = members.reduce((sum, member) => sum + Number(member.size), 0);
    if (!Number.isSafeInteger(totalBytes)) throw Error("Backup inventory size exceeds its limit");
    const record: BackupPruneCandidate = {
      backupId: name,
      createdAt,
      expiresAt,
      totalBytes,
      corrupt,
    };
    directory.check();
    return {
      record,
      corrupt,
      directory: identity(directory.stat),
      digestRecord: {
        ...record,
        directory: identity(directory.stat),
        modified: String(directory.stat.mtimeNs),
        changed: String(directory.stat.ctimeNs),
        manifestDigest,
        members,
      },
    };
  } finally {
    directory.close();
  }
}
