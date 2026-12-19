/**
 * The agent's record of each backup's checks, of its last ceiling prune and
 * of its recent restore tests, `infra/docker/state/ops-agent/backup-status/backup-checks.json`.
 * Version 1 is a contract between agent releases: a later agent reads what an
 * earlier one wrote, so the reader ignores every field it does not know. A
 * malformed check, prune problem or restore test drops only itself; an entry
 * is dropped only when its component list is malformed, and the prune record
 * only when its time or outcome is. A restore test's `skipped` or `reason`
 * that a later release added reads as `other`.
 */
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { BoundedRegularFileSizeError, readBoundedRegularFile } from "../bounded-regular-file";
import { coreLog } from "../diagnostics/coreLog";
import {
  BACKUP_PRUNE_MAX_PROBLEMS,
  BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH,
  BACKUP_RESTORE_TESTS_MAX,
  type BackupRestoreTestReason,
  type BackupRestoreTestSkip,
  receivedBackupRestoreTestReasonSchema,
  receivedBackupRestoreTestSkipSchema,
} from "../ops/backup-prune";
import { atomicWrite, fsyncDirectory } from "../release-files";
import { BACKUP_MAX_COMPONENTS, type BackupManifest } from "./backup-manifest";
import { withRecoverableLock } from "./recoverable-lock";

export {
  BACKUP_PRUNE_MAX_PROBLEMS,
  BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH,
  BACKUP_RESTORE_TESTS_MAX,
};

/** Relative to `infra/docker`. */
const LEGACY_CHECKS_FILE = "state/ops-agent/backup-checks.json";
export const BACKUP_CHECKS_FILE = "state/ops-agent/backup-status/backup-checks.json";
/**
 * Relative to `infra/docker`: the lock one restore test holds for its whole
 * run, from the agent or the host CLI. It lies beside the check record, not
 * in the backup store, so the store's readers never see it.
 */
export const BACKUP_RESTORE_TEST_LOCK_FILE = "state/ops-agent/backup-restore-test.lock";

/**
 * The read bound. A record of 512 backups at every maximum (128-character
 * names, 1,024 component digests, 64-character timestamps) is about 40 MB;
 * this leaves room for that to grow. A later release may raise it, never
 * lower it, and the writer refuses a record above it.
 */
export const BACKUP_CHECKS_MAX_BYTES = 64 * 1024 * 1024;
const BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface BackupCheckEntry {
  components: string[];
  integrity: { at: string; ok: boolean } | null;
  restoreTest: {
    at: string;
    ok: boolean;
    durationMs: number;
    skipped: BackupRestoreTestSkip | null;
  } | null;
}

export interface BackupPruneRecord {
  at: string;
  ok: boolean;
  /** At most sixteen backup names, or "unlisted entry" for a name outside the backup-name pattern. */
  problems?: string[];
}

/** One restore test of a backup's platform database dump. */
export interface RestoreTestResult {
  at: string;
  backup: string;
  ok: boolean;
  durationMs: number;
  /**
   * Why the test did not run; a skipped test is not ok. A cause a later
   * release added reads as `other`.
   */
  skipped: BackupRestoreTestSkip | null;
  /** A note on the outcome, at most `BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH` characters. */
  message: string | null;
  /**
   * Why a failed test failed. Absent from a passed or skipped test and from
   * one recorded before reasons were; a value a later release added reads as `other`.
   */
  reason?: BackupRestoreTestReason;
}

export interface BackupCheckRecord {
  version: 1;
  backups: Record<string, BackupCheckEntry>;
  lastPrune: BackupPruneRecord | null;
  /**
   * Local restore tests only, newest first, at most `BACKUP_RESTORE_TESTS_MAX`.
   * They outlive the backups they tested, so
   * deleting a tested backup does not make it look untested this week.
   */
  restoreTests: RestoreTestResult[];
}

const timestamp = z.iso.datetime().max(64);
const integritySchema = z.object({ at: timestamp, ok: z.boolean() });
const restoreTestSchema = z.object({
  at: timestamp,
  ok: z.boolean(),
  durationMs: z.number().int().min(0).safe(),
  skipped: receivedBackupRestoreTestSkipSchema,
});
const entrySchema = z.object({
  components: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(BACKUP_MAX_COMPONENTS),
  integrity: integritySchema.nullable(),
  restoreTest: restoreTestSchema.nullable(),
});
const problemSchema = z.string().min(1).max(128);
const pruneSchema = z.object({
  at: timestamp,
  ok: z.boolean(),
  problems: z.array(problemSchema).optional(),
});
const pruneHeadSchema = z.object({ at: timestamp, ok: z.boolean() });
const restoreTestResultSchema = z.object({
  at: timestamp,
  backup: z.string().regex(BACKUP_NAME),
  ok: z.boolean(),
  durationMs: z.number().int().min(0).safe(),
  skipped: receivedBackupRestoreTestSkipSchema,
  message: z.string().max(BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH).nullable(),
  reason: receivedBackupRestoreTestReasonSchema,
});

const empty = (): BackupCheckRecord => ({
  version: 1,
  backups: {},
  lastPrune: null,
  restoreTests: [],
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function copyEntry(
  components: string[],
  integrity: z.infer<typeof integritySchema> | null,
  restoreTest: z.infer<typeof restoreTestSchema> | null,
): BackupCheckEntry {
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

/** A written entry, every known field well formed. */
function strictEntryOf(value: unknown): BackupCheckEntry | null {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) return null;
  return copyEntry(parsed.data.components, parsed.data.integrity, parsed.data.restoreTest);
}

/**
 * A read entry. Its checks are read one by one, so a value a later release
 * added to a closed set drops only that check, not the entry.
 */
function entryOf(value: unknown): BackupCheckEntry | null {
  if (!isRecord(value)) return null;
  const components = entrySchema.shape.components.safeParse(value.components);
  if (!components.success) return null;
  const integrity = integritySchema.safeParse(value.integrity);
  const restoreTest = restoreTestSchema.safeParse(value.restoreTest);
  return copyEntry(
    components.data,
    integrity.success ? integrity.data : null,
    restoreTest.success ? restoreTest.data : null,
  );
}

function strictPruneOf(value: unknown): BackupPruneRecord | null {
  const parsed = pruneSchema.safeParse(value);
  if (!parsed.success) return null;
  const { at, ok, problems } = parsed.data;
  return {
    at,
    ok,
    ...(problems ? { problems: problems.slice(0, BACKUP_PRUNE_MAX_PROBLEMS) } : {}),
  };
}

/** A read prune record; a problem it cannot hold is dropped alone. */
function pruneOf(value: unknown): BackupPruneRecord | null {
  if (!isRecord(value)) return null;
  const head = pruneHeadSchema.safeParse(value);
  if (!head.success) return null;
  const { at, ok } = head.data;
  if (!Array.isArray(value.problems)) return { at, ok };
  const problems = value.problems
    .filter((problem): problem is string => problemSchema.safeParse(problem).success)
    .slice(0, BACKUP_PRUNE_MAX_PROBLEMS);
  return { at, ok, problems };
}

function restoreTestOf(value: unknown): RestoreTestResult | null {
  const parsed = restoreTestResultSchema.safeParse(value);
  if (!parsed.success) return null;
  const { at, backup, ok, durationMs, skipped, message, reason } = parsed.data;
  return {
    at,
    backup,
    ok,
    durationMs,
    skipped,
    message,
    ...(reason ? { reason } : {}),
  };
}

/** The read restore tests, in their order; one this release cannot hold is dropped alone. */
function restoreTestsOf(value: unknown): RestoreTestResult[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(restoreTestOf)
    .filter((test): test is RestoreTestResult => test !== null)
    .slice(0, BACKUP_RESTORE_TESTS_MAX);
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
  record.restoreTests = restoreTestsOf(raw.restoreTests);
  return record;
}

let warnedDirectory: string | undefined;

function readFileRecord(infraDir: string, file: string, writing: boolean): BackupCheckRecord {
  try {
    const { bytes } = readBoundedRegularFile(join(infraDir, file), {
      maxBytes: BACKUP_CHECKS_MAX_BYTES,
      label: "The backup check record",
    });
    if (warnedDirectory === infraDir) warnedDirectory = undefined;
    return parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch (error) {
    if (error instanceof BoundedRegularFileSizeError) {
      const message = `The backup check record holds ${error.size} bytes, more than the ${BACKUP_CHECKS_MAX_BYTES} it may; every backup's integrity is unknown until it is removed`;
      if (writing) throw Error(message);
      if (warnedDirectory !== infraDir) coreLog.warn(message);
      warnedDirectory = infraDir;
    }
    return empty();
  }
}

// Read the old file first. A writer publishes the merged record before
// removing the old one, so even a lock-free listing sees the old checks.
function readRecord(infraDir: string, writing = false): BackupCheckRecord {
  const prior = readFileRecord(infraDir, LEGACY_CHECKS_FILE, writing);
  const current = readFileRecord(infraDir, BACKUP_CHECKS_FILE, writing);
  current.backups = { ...prior.backups, ...current.backups };
  current.lastPrune ??= prior.lastPrune;
  if (prior.restoreTests.length) {
    const tests = [...current.restoreTests, ...prior.restoreTests];
    current.restoreTests = tests
      .filter(
        (test, index) =>
          tests.findIndex((other) => other.at === test.at && other.backup === test.backup) ===
          index,
      )
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, BACKUP_RESTORE_TESTS_MAX);
  }
  return current;
}

/** Prepare the read-only mount even on an upgrade without a pre-update backup. */
export async function migrateBackupChecks(infraDir: string): Promise<void> {
  if (lstatSync(join(infraDir, LEGACY_CHECKS_FILE), { throwIfNoEntry: false }))
    await writeChecks(infraDir);
}

/**
 * The record, ignoring unknown fields at every level. A missing file, one
 * that cannot be read or parsed, and one of another version give an empty
 * record. A record above the read bound is logged and read as holding no
 * checks, so every backup's integrity is unknown; `updateBackupChecks`
 * refuses to replace it. This never throws.
 */
export function readBackupChecks(infraDir: string): BackupCheckRecord {
  return readRecord(infraDir);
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
    const entry = strictEntryOf(value);
    if (!entry) throw Error(`Backup check entry ${name} is malformed`);
    backups[name] = entry;
  }
  let lastPrune: BackupPruneRecord | null = null;
  if (record.lastPrune !== null) {
    lastPrune = strictPruneOf(record.lastPrune);
    if (!lastPrune) throw Error("Backup prune record is malformed");
  }
  const checkedTest = (value: RestoreTestResult) => {
    const test = restoreTestOf(value);
    if (!test) throw Error("Restore test record is malformed");
    return test;
  };
  const restoreTests = record.restoreTests.slice(0, BACKUP_RESTORE_TESTS_MAX).map(checkedTest);
  const text = `${JSON.stringify({ version: 1, backups, lastPrune, restoreTests }, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > BACKUP_CHECKS_MAX_BYTES)
    throw Error(`The backup check record would exceed ${BACKUP_CHECKS_MAX_BYTES} bytes`);
  return text;
}

/**
 * Reads the record, lets `change` edit it and writes it back by
 * write-then-rename with mode 0600, serialized by the original writer lock.
 * Only known fields are written, and entries of backups no longer in the
 * store are dropped. A record above the read bound is refused rather than
 * replaced by one that lost every check.
 */
export async function updateBackupChecks(
  infraDir: string,
  change: (record: BackupCheckRecord) => void,
): Promise<void> {
  await writeChecks(infraDir, change);
}

async function writeChecks(infraDir: string, change?: (record: BackupCheckRecord) => void) {
  const legacy = join(infraDir, LEGACY_CHECKS_FILE);
  const path = join(infraDir, BACKUP_CHECKS_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await withRecoverableLock(`${legacy}.lock`, { purpose: "backup-checks" }, () => {
    const old = lstatSync(legacy, { throwIfNoEntry: false });
    if (old && (!old.isFile() || old.uid !== (process.geteuid?.() ?? 0)))
      throw Error(`Unsafe backup check record at ${legacy}`);
    if (!change && !old) return;
    if (!change && !lstatSync(path, { throwIfNoEntry: false })) {
      renameSync(legacy, path);
      fsyncDirectory(dirname(path));
    } else {
      const record = readRecord(infraDir, true);
      change?.(record);
      const keep = change ? existingBackups(infraDir) : new Set(Object.keys(record.backups));
      atomicWrite(path, serialize(record, keep), 0o600);
      if (old) unlinkSync(legacy);
    }
    if (old) fsyncDirectory(dirname(legacy));
  });
}
