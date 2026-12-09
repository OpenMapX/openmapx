/**
 * The agent's record of each backup's checks and of its last ceiling prune,
 * `infra/docker/state/ops-agent/backup-checks.json`. Version 1 is a contract
 * between agent releases: a later agent reads what an earlier one wrote, so
 * the reader ignores every field it does not know, and an entry is only
 * dropped when a field it knows is malformed.
 */
import { mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readBoundedRegularFile } from "../bounded-regular-file";
import { atomicWrite } from "../release-files";
import type { BackupManifest } from "./backup-manifest";
import { withRecoverableLock } from "./recoverable-lock";

/** Relative to `infra/docker`. */
export const BACKUP_CHECKS_FILE = "state/ops-agent/backup-checks.json";

/** A prune records at most this many problems. */
export const BACKUP_PRUNE_MAX_PROBLEMS = 16;

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface BackupCheckEntry {
  components: string[];
  integrity: { at: string; ok: boolean } | null;
  restoreTest: { at: string; ok: boolean; durationMs: number; skipped: "disk" | null } | null;
}

export interface BackupPruneRecord {
  at: string;
  ok: boolean;
  /** At most sixteen backup names, or "unlisted entry" for a name outside the backup-name pattern. */
  problems?: string[];
}

export interface BackupCheckRecord {
  version: 1;
  backups: Record<string, BackupCheckEntry>;
  lastPrune: BackupPruneRecord | null;
}

const timestamp = z.iso.datetime();
const integritySchema = z.object({ at: timestamp, ok: z.boolean() });
const restoreTestSchema = z.object({
  at: timestamp,
  ok: z.boolean(),
  durationMs: z.number().int().min(0).safe(),
  skipped: z.enum(["disk"]).nullable(),
});
const entrySchema = z.object({
  components: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(4096),
  integrity: integritySchema.nullable(),
  restoreTest: restoreTestSchema.nullable(),
});
const pruneSchema = z.object({
  at: timestamp,
  ok: z.boolean(),
  problems: z.array(z.string().min(1).max(128)).optional(),
});

const empty = (): BackupCheckRecord => ({ version: 1, backups: {}, lastPrune: null });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function entryOf(value: unknown): BackupCheckEntry | null {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) return null;
  const { components, integrity, restoreTest } = parsed.data;
  return {
    components: [...components],
    integrity: integrity && { at: integrity.at, ok: integrity.ok },
    restoreTest: restoreTest && {
      at: restoreTest.at,
      ok: restoreTest.ok,
      durationMs: restoreTest.durationMs,
      skipped: restoreTest.skipped,
    },
  };
}

function pruneOf(value: unknown): BackupPruneRecord | null {
  const parsed = pruneSchema.safeParse(value);
  if (!parsed.success) return null;
  const { at, ok, problems } = parsed.data;
  return {
    at,
    ok,
    ...(problems ? { problems: problems.slice(0, BACKUP_PRUNE_MAX_PROBLEMS) } : {}),
  };
}

function parse(raw: unknown): BackupCheckRecord {
  if (!isRecord(raw) || raw.version !== 1) return empty();
  const record = empty();
  if (isRecord(raw.backups))
    for (const [name, value] of Object.entries(raw.backups)) {
      if (!BACKUP_NAME.test(name)) continue;
      const entry = entryOf(value);
      if (entry) record.backups[name] = entry;
    }
  record.lastPrune = pruneOf(raw.lastPrune);
  return record;
}

/**
 * The record, ignoring unknown fields at every level. A missing file, one
 * that cannot be read or parsed, and one of another version give an empty
 * record; this never throws.
 */
export function readBackupChecks(infraDir: string): BackupCheckRecord {
  try {
    const { bytes } = readBoundedRegularFile(join(infraDir, BACKUP_CHECKS_FILE), {
      maxBytes: MAX_FILE_BYTES,
      label: "The backup check record",
    });
    return parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return empty();
  }
}

/**
 * The SHA-256 of every component, known or foreign, in `componentOrder`, so
 * releases that know different component kinds compute the same list.
 */
export function componentDigests(manifest: BackupManifest): string[] {
  const byFile = new Map<string, string>();
  for (const component of [...manifest.components, ...manifest.foreignComponents])
    byFile.set(component.file, component.sha256);
  return manifest.componentOrder.map((file) => {
    const digest = byFile.get(file);
    if (digest === undefined) throw Error(`Backup component ${file} has no digest`);
    return digest;
  });
}

/**
 * The recorded checks of a backup, or null unless the record's component
 * digests match the manifest's. A manifest rewritten with an earlier expiry
 * keeps its checks; one whose files changed does not.
 */
export function checksFor(
  record: BackupCheckRecord,
  manifest: BackupManifest,
): Omit<BackupCheckEntry, "components"> | null {
  const entry = Object.hasOwn(record.backups, manifest.name)
    ? record.backups[manifest.name]
    : undefined;
  if (!entry) return null;
  let digests: string[];
  try {
    digests = componentDigests(manifest);
  } catch {
    return null;
  }
  if (
    digests.length !== entry.components.length ||
    digests.some((digest, index) => digest !== entry.components[index])
  )
    return null;
  return { integrity: entry.integrity, restoreTest: entry.restoreTest };
}

function existingBackups(infraDir: string): Set<string> {
  try {
    return new Set(readdirSync(join(infraDir, "backups")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

function serialize(record: BackupCheckRecord, keep: Set<string>): string {
  const backups: Record<string, BackupCheckEntry> = {};
  for (const [name, value] of Object.entries(record.backups)) {
    if (!BACKUP_NAME.test(name) || !keep.has(name)) continue;
    const entry = entryOf(value);
    if (!entry) throw Error(`Backup check entry ${name} is malformed`);
    backups[name] = entry;
  }
  let lastPrune: BackupPruneRecord | null = null;
  if (record.lastPrune !== null) {
    lastPrune = pruneOf(record.lastPrune);
    if (!lastPrune) throw Error("Backup prune record is malformed");
  }
  return `${JSON.stringify({ version: 1, backups, lastPrune }, null, 2)}\n`;
}

/**
 * Reads the record, lets `change` edit it and writes it back by
 * write-then-rename with mode 0600, serialized by a lock file beside it.
 * Only known fields are written, and entries of backups no longer in the
 * store are dropped.
 */
export async function updateBackupChecks(
  infraDir: string,
  change: (record: BackupCheckRecord) => void,
): Promise<void> {
  const path = join(infraDir, BACKUP_CHECKS_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await withRecoverableLock(`${path}.lock`, { purpose: "backup-checks" }, () => {
    const record = readBackupChecks(infraDir);
    change(record);
    atomicWrite(path, serialize(record, existingBackups(infraDir)), 0o600);
  });
}
