import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  encodeReleaseRecord,
  parseReleaseProgress,
  RELEASE_PROGRESS_MESSAGE_BYTES,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  releaseAttemptRecordSchema,
  releasePlanAttemptSchema,
  releasePlanRecordSchema,
  releaseProgressSchema,
  releaseUpdateRecordSchema,
  updateStatusFileSchema,
} from "../ops/release-helper-records";
import { atomicWrite, fsyncDirectory } from "../release-files";

/**
 * Release update records: `infra/docker/state/ops-agent/release-updates/<updateId>/`
 * holds `update.json`, one `attempt-<n>.json` per helper attempt, and the
 * helper's `progress.json`; plan-mode attempts live under `plans/`. Only the
 * agent's user may own the directories and files; anything else is refused.
 */
const RELEASE_UPDATES_DIRECTORY = "state/ops-agent/release-updates";
const RECORD_BYTES = 64 * 1024;
const RETAINED_UPDATES = 16;
const UPDATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ATTEMPT_FILE = /^attempt-([1-9][0-9]{0,5})\.json$/;

export function releaseUpdatesDirectory(infraDir: string): string {
  return join(infraDir, RELEASE_UPDATES_DIRECTORY);
}

export function releaseUpdateDirectory(infraDir: string, updateId: string): string {
  if (!UPDATE_ID.test(updateId)) throw new Error(`Invalid release update id ${updateId}`);
  return join(releaseUpdatesDirectory(infraDir), updateId);
}

/** `plans/<canonical hex>/`: where a plan's attempt and its `plan.json` live. */
export function releasePlanDirectory(infraDir: string, manifestDigest: string): string {
  const hex = manifestDigest.startsWith("sha256:")
    ? manifestDigest.slice("sha256:".length)
    : manifestDigest;
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error("Invalid release manifest digest");
  return join(releaseUpdatesDirectory(infraDir), "plans", hex);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function checkOwnerOnlyDirectory(path: string): void {
  const stats = lstatSync(path);
  const uid = process.geteuid?.();
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    (uid !== undefined && stats.uid !== uid) ||
    (stats.mode & 0o077) !== 0
  )
    throw new Error(`Unsafe release update directory: ${path}`);
}

/** One record, checked on its opened descriptor so it cannot be swapped meanwhile. */
function readRecordFile(path: string): unknown {
  checkOwnerOnlyDirectory(dirname(path));
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(descriptor);
    const uid = process.geteuid?.();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      (uid !== undefined && opened.uid !== uid) ||
      (opened.mode & 0o077) !== 0 ||
      opened.size < 1 ||
      opened.size > RECORD_BYTES
    )
      throw new Error(`${path} is not a release update record`);
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (count === 0) throw new Error(`${path} changed while it was read`);
      offset += count;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } finally {
    closeSync(descriptor);
  }
}

function recordSchemaFor(path: string) {
  const name = basename(path);
  if (name === "update.json") return releaseUpdateRecordSchema;
  if (ATTEMPT_FILE.test(name)) return releaseAttemptRecordSchema;
  if (name === "attempt.json") return releasePlanAttemptSchema;
  if (name === "plan.json") return releasePlanRecordSchema;
  if (name === "progress.json") return releaseProgressSchema;
  throw new Error(`${name} is not a release update record`);
}

/**
 * Writes a release update record by its file name: validated, bounds
 * included, with only the fields this release knows. Temporary file, fsync,
 * rename and directory fsync; the file is 0600 and a missing directory is
 * created owner-only.
 */
export function writeReleaseRecordAtomically(path: string, value: unknown): void {
  const contents = encodeReleaseRecord(recordSchemaFor(path), value);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkOwnerOnlyDirectory(directory);
  atomicWrite(path, contents, 0o600);
}

/**
 * Reads a release update record by its file name, as the agent's user wrote
 * it (owner-only directory and file, one link, bounded), and parses it with
 * that record's schema. Throws on anything else.
 */
export function readReleaseRecord(path: string): unknown {
  return recordSchemaFor(path).parse(readRecordFile(path));
}

export function readReleaseUpdate(infraDir: string, updateId: string): ReleaseUpdateRecord {
  const update = releaseUpdateRecordSchema.parse(
    readRecordFile(join(releaseUpdateDirectory(infraDir, updateId), "update.json")),
  );
  if (update.updateId !== updateId)
    throw new Error(`Release update ${updateId} holds the record of ${update.updateId}`);
  return update;
}

function updateIds(infraDir: string): string[] {
  const directory = releaseUpdatesDirectory(infraDir);
  try {
    checkOwnerOnlyDirectory(directory);
    return readdirSync(directory).filter((name) => UPDATE_ID.test(name));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** An update directory whose `update.json` cannot be read; it may hold the newest update. */
export class ReleaseUpdateUnreadableError extends Error {
  constructor(readonly updateIds: readonly string[]) {
    super(`The record of release update ${updateIds.join(", ")} cannot be read`);
    this.name = "ReleaseUpdateUnreadableError";
  }
}

/** True when the directory holds no record at all: it was created and nothing was written to it yet. */
function nothingRecorded(infraDir: string, updateId: string): boolean {
  try {
    return readdirSync(releaseUpdateDirectory(infraDir, updateId)).every(
      (name) => name !== "update.json" && name !== "progress.json" && !ATTEMPT_FILE.test(name),
    );
  } catch {
    return false;
  }
}

/** The readable updates, newest `createdAt` first, and the ids of those whose record cannot be read. */
function scanReleaseUpdates(infraDir: string): {
  updates: ReleaseUpdateRecord[];
  unreadable: string[];
} {
  const updates: ReleaseUpdateRecord[] = [];
  const unreadable: string[] = [];
  for (const updateId of updateIds(infraDir)) {
    try {
      updates.push(readReleaseUpdate(infraDir, updateId));
    } catch {
      if (!nothingRecorded(infraDir, updateId)) unreadable.push(updateId);
    }
  }
  updates.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || a.updateId.localeCompare(b.updateId),
  );
  return { updates, unreadable: unreadable.sort() };
}

/** Every readable update, newest `createdAt` first; an unreadable record is skipped. */
export function listReleaseUpdates(infraDir: string): ReleaseUpdateRecord[] {
  return scanReleaseUpdates(infraDir).updates;
}

/**
 * The update a release maintenance wrote, or null when it wrote none. Throws
 * {@link ReleaseUpdateUnreadableError} when no readable update is the
 * maintenance's and an update's `update.json` cannot be read: that one may be
 * the maintenance's, so a caller that decides "no update" refuses instead.
 */
export function releaseUpdateOfMaintenance(infraDir: string, maintenanceId: string): string | null {
  const { updates, unreadable } = scanReleaseUpdates(infraDir);
  const found = updates.find((update) => update.maintenanceId === maintenanceId);
  if (found) return found.updateId;
  if (unreadable.length > 0) throw new ReleaseUpdateUnreadableError(unreadable);
  return null;
}

function attemptNumbers(infraDir: string, updateId: string): number[] {
  const directory = releaseUpdateDirectory(infraDir, updateId);
  try {
    checkOwnerOnlyDirectory(directory);
    return readdirSync(directory)
      .map((name) => ATTEMPT_FILE.exec(name)?.[1])
      .filter((number): number is string => number !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function readAttempt(infraDir: string, updateId: string, number: number): ReleaseAttemptRecord {
  const attempt = releaseAttemptRecordSchema.parse(
    readRecordFile(join(releaseUpdateDirectory(infraDir, updateId), `attempt-${number}.json`)),
  );
  if (attempt.updateId !== updateId)
    throw new Error(`Attempt ${number} of release update ${updateId} names another update`);
  return attempt;
}

export function newestReleaseAttempt(
  infraDir: string,
  updateId: string,
): ReleaseAttemptRecord | null {
  const newest = attemptNumbers(infraDir, updateId).at(-1);
  return newest === undefined ? null : readAttempt(infraDir, updateId, newest);
}

/** Every attempt of the update, oldest first. Throws when one cannot be read. */
export function listReleaseAttempts(infraDir: string, updateId: string): ReleaseAttemptRecord[] {
  return attemptNumbers(infraDir, updateId).map((number) =>
    readAttempt(infraDir, updateId, number),
  );
}

/**
 * Whether a release helper container in this Docker state counts as running:
 * `running`, and `restarting`, which runs again.
 */
export function releaseHelperContainerRunning(state: string): boolean {
  return state === "running" || state === "restarting";
}

/**
 * Whether a helper of the update runs: one of `runningAttemptIds`, the
 * `openmapx.release-helper` label values of containers that count as running
 * ({@link releaseHelperContainerRunning}), is the
 * `attemptId` of one of the update's attempt files. A plan-mode helper names
 * no attempt of an update, so it never counts. Throws when an attempt cannot
 * be read, so a caller that fences on it refuses.
 */
export function releaseHelperRunning(
  infraDir: string,
  updateId: string,
  runningAttemptIds: Iterable<string>,
): boolean {
  const running = new Set(runningAttemptIds);
  if (running.size === 0) return false;
  return listReleaseAttempts(infraDir, updateId).some((attempt) => running.has(attempt.attemptId));
}

export function nextAttemptNumber(infraDir: string, updateId: string): number {
  return (attemptNumbers(infraDir, updateId).at(-1) ?? 0) + 1;
}

export function readReleaseProgress(infraDir: string, updateId: string): ReleaseProgress | null {
  let raw: unknown;
  try {
    raw = readRecordFile(join(releaseUpdateDirectory(infraDir, updateId), "progress.json"));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const progress = parseReleaseProgress(raw);
  if (progress.updateId !== updateId)
    throw new Error(`The progress of release update ${updateId} names another update`);
  return progress;
}

function truncateUtf8(text: string, bytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= bytes) return text;
  let end = bytes;
  // Back off to the start of a character so none is cut in half.
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
}

export type RevertStep = 1 | 2 | 3 | 4 | 5 | 6;

/** A revert's phases, each mapped to the first step not yet done when it is the last one recorded. */
const REVERT_STEPS: Readonly<Record<string, RevertStep>> = {
  reverting: 1,
  "revert-engines": 2,
  "revert-restore": 3,
  "revert-restored": 4,
  "revert-release-services": 4,
  "revert-start": 5,
  soaking: 6,
};

/** The first revert step not yet done after a revert recorded `phase`; null for any other phase. */
function revertStepAfter(phase: string | null): RevertStep | null {
  return phase !== null && Object.hasOwn(REVERT_STEPS, phase)
    ? (REVERT_STEPS[phase] ?? null)
    : null;
}

/**
 * The phase the update's revert reached, from the progress an earlier
 * attempt left: a phase only a revert records counts as it is; `soaking`,
 * which an apply or finish records too, counts when the attempt that
 * recorded it was a revert, or a `resolve` of one; null otherwise. Throws
 * when the attempt files cannot be read.
 */
export function revertPhaseOf(
  infraDir: string,
  updateId: string,
  progress: Readonly<ReleaseProgress> | null,
): string | null {
  if (progress === null || revertStepAfter(progress.phase) === null) return null;
  if (progress.phase !== "soaking") return progress.phase;
  const attempts = listReleaseAttempts(infraDir, updateId);
  const owner = attempts.findIndex((attempt) => attempt.attemptId === progress.attemptId);
  if (owner < 0) throw Error("The soaking attempt is missing");
  const source = attempts
    .slice(0, owner + 1)
    .reverse()
    .find((attempt) => attempt.mode !== "resolve");
  if (!source) throw Error("The soaking attempt has no original attempt");
  return source.mode === "revert" ? progress.phase : null;
}

/**
 * The first step the update's revert has not done, from the progress an
 * earlier attempt left (see `revertPhaseOf`); step 1 when no revert recorded
 * it. Throws when the attempt files cannot be read.
 */
export function earlierRevertStep(
  infraDir: string,
  updateId: string,
  progress: Readonly<ReleaseProgress> | null,
): RevertStep {
  return revertStepAfter(revertPhaseOf(infraDir, updateId, progress)) ?? 1;
}

/** Once a revert advanced beyond its initial phase, only revert may resume it. */
export function releaseRevertRequired(
  infraDir: string,
  updateId: string,
  progress: ReleaseProgress | null,
): boolean {
  const phase = revertPhaseOf(infraDir, updateId, progress);
  return phase !== null && phase !== "reverting";
}

/** Keep the checkpoint until recovery proves containment or identifies the committed generation. */
export function preCommitPhase(progress: Readonly<ReleaseProgress> | null): string | null {
  return progress?.committedRevisionId === null &&
    (progress.phase === "verifying" || progress.phase === "rendering")
    ? progress.phase
    : null;
}

export function assertCurrentReleaseAttempt(infraDir: string, updateId: string, attemptId: string) {
  const { updates, unreadable } = scanReleaseUpdates(infraDir);
  if (unreadable.length) throw new ReleaseUpdateUnreadableError(unreadable);
  const update = updates[0];
  const attempt = newestReleaseAttempt(infraDir, updateId);
  if (update?.updateId !== updateId || attempt?.attemptId !== attemptId)
    throw Error("Only the newest release attempt can publish its outcome");
  return { update, attempt };
}

/**
 * Write progress.json for an attempt that left no outcome. Keep a recorded
 * revert phase for an unknown outcome and preserve any precommit checkpoint. Only an
 * apply known to have changed nothing is contained.
 */
export function writeLauncherOutcome(
  infraDir: string,
  input: {
    updateId: string;
    attemptId: string;
    outcome: "contained" | "unknown";
    message: string;
  },
): void {
  const { updateId, attemptId } = input;
  const { update, attempt } = assertCurrentReleaseAttempt(infraDir, updateId, attemptId);
  let previous: ReleaseProgress | null = null;
  try {
    previous = readReleaseProgress(infraDir, updateId);
  } catch {
    // What an unreadable progress file recorded is lost either way.
  }
  // The new attempt owns this record. Disambiguate a soak before changing its owner.
  const phase = input.outcome === "unknown" ? revertPhaseOf(infraDir, updateId, previous) : null;
  const progress: ReleaseProgress = {
    version: attempt.version,
    updateId,
    attemptId,
    outcome: input.outcome,
    phase: phase ?? preCommitPhase(previous) ?? "launcher",
    fingerprintBefore: previous?.fingerprintBefore ?? null,
    committedRevisionId: previous?.committedRevisionId ?? null,
    failedService: previous?.failedService ?? null,
    message: truncateUtf8(input.message, RELEASE_PROGRESS_MESSAGE_BYTES),
    services: previous?.services ?? [],
    updatedAt: new Date().toISOString(),
  };
  writeReleaseRecordAtomically(
    join(releaseUpdateDirectory(infraDir, updateId), "progress.json"),
    progress,
  );
  writeUpdateStatus(infraDir, update, input.outcome, progress.updatedAt);
}

export function updateStatusPath(infraDir: string): string {
  return join(infraDir, "state", "web", "update-status.json");
}

/** Publish only the public status fields, readable by the web service under any umask. */
export function writeUpdateStatus(
  infraDir: string,
  update: ReleaseUpdateRecord,
  outcome: ReleaseOutcome | null,
  updatedAt: string,
): void {
  const path = updateStatusPath(infraDir);
  mkdirSync(dirname(path), { recursive: true });
  chmodSync(dirname(path), 0o755);
  const contents = encodeReleaseRecord(updateStatusFileSchema, {
    version: 1,
    state:
      outcome === null
        ? "updating"
        : outcome === "partial" || outcome === "unknown"
          ? "failed"
          : "none",
    fromRelease: update.from.releaseId,
    toRelease: update.to.releaseId,
    outcome,
    updatedAt,
  });
  // An observer may revisit the same terminal record on every tick.
  if (outcome !== null && statusMatches(path, contents)) return;
  atomicWrite(path, contents, 0o644);
}

function statusMatches(path: string, contents: string): boolean {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        (file.mode & 0o777) !== 0o644 ||
        file.size !== Buffer.byteLength(contents)
      )
        return false;
      const bytes = Buffer.alloc(file.size);
      return readSync(fd, bytes) === file.size && bytes.toString("utf8") === contents;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export interface OpenReleaseUpdate {
  update: ReleaseUpdateRecord;
  progress: ReleaseProgress | null;
  reason: "partial" | "unknown" | "no-outcome";
}

/** Why `update` is open, or null when its newest attempt ended with any other outcome or its helper still runs. */
function openReason(
  infraDir: string,
  update: ReleaseUpdateRecord,
  helperRunning: ((updateId: string) => boolean) | undefined,
): { progress: ReleaseProgress | null; reason: OpenReleaseUpdate["reason"] } | null {
  const attempt = newestReleaseAttempt(infraDir, update.updateId);
  const progress = readReleaseProgress(infraDir, update.updateId);
  const outcome: ReleaseOutcome | null =
    attempt !== null && progress?.attemptId === attempt.attemptId ? progress.outcome : null;
  if (outcome === "partial" || outcome === "unknown") return { progress, reason: outcome };
  if (outcome !== null) return null;
  if (helperRunning?.(update.updateId)) return null;
  return { progress, reason: "no-outcome" };
}

/**
 * The open update, read from files only: the newest update's newest attempt
 * ended `partial` or `unknown`, or has no outcome while no helper of the
 * update runs (an absent `helperRunning` counts as not running). Progress is
 * the newest attempt's outcome only when it names that attempt.
 *
 * Throws {@link ReleaseUpdateUnreadableError} when any update's `update.json`
 * cannot be read, since that update may be the newest and open, and throws
 * when the newest update's attempt or progress cannot be read: a caller that
 * fences on an open update refuses instead of proceeding. A directory in which
 * nothing was recorded yet is ignored.
 */
export function openReleaseUpdate(
  infraDir: string,
  options: { helperRunning?: (updateId: string) => boolean } = {},
): OpenReleaseUpdate | null {
  const { updates, unreadable } = scanReleaseUpdates(infraDir);
  if (unreadable.length > 0) throw new ReleaseUpdateUnreadableError(unreadable);
  const update = updates[0];
  if (!update) return null;
  const open = openReason(infraDir, update, options.helperRunning);
  return open ? { update, ...open } : null;
}

/** The one backup still needed after finish is fenced and before restore completes. */
export function requiredRevertBackup(infraDir: string): string | null {
  const open = openReleaseUpdate(infraDir);
  const phase = open?.progress?.phase;
  return open && (phase === "revert-engines" || phase === "revert-restore")
    ? open.update.backupId
    : null;
}

/**
 * The configuration generations the newest readable update may return to or
 * continue from: its `from` generation and any committed one its progress
 * names, while it is open or its attempt or progress cannot be read. None when
 * there is no update, it is closed, or its attempt and progress cannot be read;
 * never throws. Null when an update's `update.json`, or the updates
 * directory, cannot be read: that update may be the newest and open, so
 * retention keeps every generation (and {@link openReleaseUpdate} refuses).
 */
export function releaseUpdateGenerations(infraDir: string): string[] | null {
  let update: ReleaseUpdateRecord | undefined;
  try {
    const { updates, unreadable } = scanReleaseUpdates(infraDir);
    if (unreadable.length > 0) return null;
    update = updates[0];
  } catch {
    return null;
  }
  if (!update) return [];
  let committed: string | null = null;
  try {
    const open = openReason(infraDir, update, undefined);
    if (!open) return [];
    committed = open.progress?.committedRevisionId ?? null;
  } catch {
    try {
      committed = readReleaseProgress(infraDir, update.updateId)?.committedRevisionId ?? null;
    } catch {
      committed = null;
    }
  }
  const from = update.from.revisionId;
  return committed && committed !== from ? [from, committed] : [from];
}

/**
 * The last update check and the last update. `lastCheck.outcome` may gain
 * values in a later release; a reader treats one it does not know as
 * unknown, and accepts fields it does not know.
 */
export interface UpdateSummary {
  lastCheck: {
    at: string;
    outcome: "succeeded" | "failed" | "checking";
    selector: string;
    releaseId: string | null;
    lastSuccessAt: string | null;
    error: string | null;
  } | null;
  lastUpdate: {
    updateId: string;
    fromRelease: string;
    toRelease: string;
    outcome: ReleaseOutcome | null;
    phase: string | null;
    at: string;
  } | null;
}

/** The newest update for the offline report; its attempt or progress being unreadable leaves the outcome unknown. */
export function readLastReleaseUpdate(infraDir: string): UpdateSummary["lastUpdate"] {
  const update = listReleaseUpdates(infraDir)[0];
  if (!update) return null;
  let progress: ReleaseProgress | null = null;
  try {
    const attempt = newestReleaseAttempt(infraDir, update.updateId);
    const recorded = readReleaseProgress(infraDir, update.updateId);
    if (attempt !== null && recorded?.attemptId === attempt.attemptId) progress = recorded;
  } catch {
    progress = null;
  }
  return {
    updateId: update.updateId,
    fromRelease: update.from.releaseId,
    toRelease: update.to.releaseId,
    outcome: progress?.outcome ?? null,
    phase: progress?.phase ?? null,
    at: progress?.updatedAt ?? update.createdAt,
  };
}

/** Keeps the newest 16 updates and every open one; an update that cannot be read is kept. */
export function pruneReleaseUpdates(infraDir: string): void {
  const removable = listReleaseUpdates(infraDir)
    .slice(RETAINED_UPDATES)
    .filter((update) => {
      try {
        return openReason(infraDir, update, undefined) === null;
      } catch {
        return false;
      }
    });
  if (removable.length === 0) return;
  for (const update of removable)
    rmSync(releaseUpdateDirectory(infraDir, update.updateId), { recursive: true });
  fsyncDirectory(releaseUpdatesDirectory(infraDir));
}
