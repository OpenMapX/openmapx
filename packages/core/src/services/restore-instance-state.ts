/**
 * The progress file of `openmapx backup restore-instance`,
 * `infra/docker/state/restore-instance.json`, and the start guard it holds.
 *
 * Only the release that wrote the file resumes it, so the whole record is
 * read strictly. The start guard is different: every later release reads it
 * on every render and start, so it reads `version` and `completedAt` alone
 * and ignores everything else. An unparseable file, or one without a
 * `completedAt` key, still counts as a restore in progress.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readBoundedRegularFile } from "../bounded-regular-file";
import { OPS_MAX_BACKUP_ID_LENGTH } from "../ops/contract";
import { atomicWrite } from "../release-files";
import { BACKUP_DIGEST_PATTERN, BACKUP_NAME_PATTERN } from "./backup-manifest";

/** Relative to `infra/docker`. */
export const RESTORE_INSTANCE_STATE_FILE = "state/restore-instance.json";
/** Relative to `infra/docker`: the kit's `platform.json`, which the first render reads. */
export const RESTORE_INSTANCE_PLATFORM_FILE = "state/restore-instance-platform.json";
/**
 * Relative to `infra/docker`: the kit's `configuration.json`, with secrets,
 * which both renders read. The second render's generation holds it, so that
 * render removes it.
 */
export const RESTORE_INSTANCE_CONFIGURATION_FILE = "state/restore-instance-configuration.json";
export const RESTORE_INSTANCE_STEPS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export type RestoreInstanceStep = `${(typeof RESTORE_INSTANCE_STEPS)[number]}`;

/**
 * The read bound of the progress file. A later release may raise it, never
 * lower it: the start guard of every later release reads this file. The
 * writer refuses a record above it.
 */
export const RESTORE_INSTANCE_STATE_MAX_BYTES = 4 * 1024 * 1024;

/** The longest `problem` a step record holds. */
export const RESTORE_INSTANCE_PROBLEM_MAX_LENGTH = 500;

/**
 * One finished step. `failedChecks` (step 9 only) holds the ids of the checks
 * that failed; a release that does not record them leaves it out. `problem`
 * (step 9 only) is the one-line reason the checks could not run. Unknown
 * fields of a step record are ignored.
 */
export interface RestoreInstanceStepRecord {
  at: string;
  failedChecks?: string[];
  problem?: string;
}

export interface RestoreInstanceState {
  version: 1;
  runId: string;
  backup: string;
  manifestSha256: string;
  cliRelease: string | null;
  startedAt: string;
  steps: Partial<Record<RestoreInstanceStep, RestoreInstanceStepRecord>>;
  /** Paths appended (and the file fsynced) before each is created in step 2. */
  wrote: string[];
  /**
   * The host lease, written right after admission and before the first
   * effect under it. Before the admission, the run's launcher container is
   * written with a null `leaseId` and `operationKey`, so a lease admitted and
   * not yet recorded can still be taken over.
   */
  lease: {
    leaseId: string | null;
    operationKey: string | null;
    launcherContainerId: string | null;
  } | null;
  completedAt: string | null;
}

/**
 * The start guard's refusal, naming the command that resumes the run. The
 * backup is filled in when the open run's record gives a valid name.
 */
export function restoreInProgressMessage(backup: string | null): string {
  return `A restore is in progress; run \`openmapx backup restore-instance ${backup ?? "<name>"} --resume\`, or reset.`;
}

/** The refusal when the open run's backup cannot be read. */
export const RESTORE_IN_PROGRESS_MESSAGE = restoreInProgressMessage(null);

function readableBackupName(value: unknown): string | null {
  return typeof value === "string" &&
    value.length <= OPS_MAX_BACKUP_ID_LENGTH &&
    BACKUP_NAME_PATTERN.test(value)
    ? value
    : null;
}

/** A restore-instance run is open, or its progress file cannot be read. */
export class RestoreInProgressError extends Error {
  constructor(message = RESTORE_IN_PROGRESS_MESSAGE, options?: ErrorOptions) {
    super(message, options);
    this.name = "RestoreInProgressError";
  }
}

const TEMPORARY_PREFIX = ".restore-instance.";
const TEMPORARY_FILE = /^\.restore-instance\.[0-9a-f]{32}\.tmp$/;
const timestamp = z.iso.datetime().max(64);
const stepRecordSchema = z.object({
  at: timestamp,
  failedChecks: z.array(z.string().min(1).max(256)).max(1024).optional(),
  problem: z.string().min(1).max(RESTORE_INSTANCE_PROBLEM_MAX_LENGTH).optional(),
});
const stateSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1).max(128),
  backup: z.string().max(OPS_MAX_BACKUP_ID_LENGTH).regex(BACKUP_NAME_PATTERN),
  manifestSha256: z.string().regex(BACKUP_DIGEST_PATTERN),
  cliRelease: z.string().min(1).max(256).nullable(),
  startedAt: timestamp,
  steps: z.object(
    Object.fromEntries(
      RESTORE_INSTANCE_STEPS.map((step) => [String(step), stepRecordSchema.optional()]),
    ) as Record<RestoreInstanceStep, z.ZodOptional<typeof stepRecordSchema>>,
  ),
  wrote: z.array(z.string().min(1).max(4096)).max(4096),
  lease: z
    .object({
      leaseId: z.string().min(1).max(256).nullable(),
      operationKey: z.string().min(1).max(1024).nullable(),
      launcherContainerId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
    })
    .nullable(),
  completedAt: timestamp.nullable(),
});

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/** The file's text, or null when there is none. */
function readStateText(infraDir: string): string | null {
  try {
    return readBoundedRegularFile(join(infraDir, RESTORE_INSTANCE_STATE_FILE), {
      maxBytes: RESTORE_INSTANCE_STATE_MAX_BYTES,
      label: "The restore-instance progress file",
    }).bytes.toString("utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function dropUndefinedSteps(state: z.infer<typeof stateSchema>): RestoreInstanceState {
  const steps: Partial<Record<RestoreInstanceStep, RestoreInstanceStepRecord>> = {};
  for (const step of RESTORE_INSTANCE_STEPS) {
    const record = state.steps[String(step) as RestoreInstanceStep];
    if (record === undefined) continue;
    steps[String(step) as RestoreInstanceStep] = {
      at: record.at,
      ...(record.failedChecks === undefined ? {} : { failedChecks: [...record.failedChecks] }),
      ...(record.problem === undefined ? {} : { problem: record.problem }),
    };
  }
  return { ...state, steps };
}

/**
 * Removes the temporary files still linked to the progress file: an
 * exclusive creation that stopped between linking the file and removing its
 * temporary name, which leaves the file with a second link.
 */
function removeLeftoverTemporaryFiles(infraDir: string): void {
  const path = join(infraDir, RESTORE_INSTANCE_STATE_FILE);
  let published: ReturnType<typeof lstatSync>;
  try {
    published = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  const directory = dirname(path);
  let removed = false;
  for (const name of readdirSync(directory)) {
    if (!TEMPORARY_FILE.test(name)) continue;
    const candidate = join(directory, name);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (stats.isFile() && stats.dev === published.dev && stats.ino === published.ino) {
      unlinkIfPresent(candidate);
      removed = true;
    }
  }
  if (removed) fsyncDirectory(directory);
}

/**
 * The progress file, or null when there is none. This release's own record
 * only: a file it cannot parse is refused, since only the release that wrote
 * a run resumes it.
 */
export function readRestoreInstanceState(infraDir: string): RestoreInstanceState | null {
  removeLeftoverTemporaryFiles(infraDir);
  const text = readStateText(infraDir);
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${RESTORE_INSTANCE_STATE_FILE} is not valid JSON`);
  }
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${RESTORE_INSTANCE_STATE_FILE} is not a progress file this release wrote: ${parsed.error.issues[0]?.path.join(".") || "record"}`,
    );
  }
  return dropUndefinedSteps(parsed.data);
}

function serialize(state: RestoreInstanceState): string {
  const parsed = stateSchema.safeParse(state);
  if (!parsed.success) {
    throw new Error(
      `Refusing to write an invalid restore-instance progress file: ${parsed.error.issues[0]?.path.join(".") || "record"}`,
    );
  }
  const text = `${JSON.stringify(dropUndefinedSteps(parsed.data), null, 2)}\n`;
  if (Buffer.byteLength(text) > RESTORE_INSTANCE_STATE_MAX_BYTES) {
    throw new Error("The restore-instance progress file exceeds the size limit");
  }
  return text;
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/**
 * Creates the file only when none exists: a fully written and synced
 * temporary file is linked onto the final name, which fails when the name
 * exists, so of two runs started together only one passes.
 */
function createExclusively(path: string, text: string): void {
  const directory = dirname(path);
  const temporary = join(directory, `${TEMPORARY_PREFIX}${randomBytes(16).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkIfPresent(temporary);
    throw error;
  }
  closeSync(fd);
  try {
    linkSync(temporary, path);
  } catch (error) {
    unlinkIfPresent(temporary);
    if (errorCode(error) === "EEXIST") throw new RestoreInProgressError();
    throw error;
  }
  unlinkIfPresent(temporary);
  fsyncDirectory(directory);
}

/**
 * Writes the progress file: write-then-rename, `0600`, the file and its
 * directory synced. `exclusive` creates the file and refuses with
 * `RestoreInProgressError` when one exists.
 */
export function writeRestoreInstanceState(
  infraDir: string,
  state: RestoreInstanceState,
  options: { exclusive?: boolean } = {},
): void {
  const text = serialize(state);
  const path = join(infraDir, RESTORE_INSTANCE_STATE_FILE);
  const created = mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Each new directory's own entry must be durable before the file in it.
  if (created !== undefined) {
    for (let directory = dirname(path); ; directory = dirname(directory)) {
      fsyncDirectory(dirname(directory));
      if (directory === created || directory === dirname(directory)) break;
    }
  }
  if (options.exclusive) createExclusively(path, text);
  else atomicWrite(path, text, 0o600);
}

/**
 * Throws `RestoreInProgressError` while a progress file without a completion
 * time exists, unless `runId` names its run. Every later release reads this:
 * only `version` (a positive integer), `completedAt` (a time or null) and,
 * with `runId`, the run's id decide, and unknown fields are ignored. The
 * `backup` field, when it is a valid backup name, only fills in the message.
 * A file that cannot be read or parsed, or lacks `completedAt`, counts as a
 * restore in progress.
 *
 * Frozen rule: for any version, a non-empty string `completedAt` means the
 * run is complete. A later format that needs another blocking rule uses a
 * new file name, never a new version of this one.
 */
export function assertNoRestoreInProgress(
  infraDir: string,
  options: { runId?: string } = {},
): void {
  let raw: unknown;
  try {
    const text = readStateText(infraDir);
    if (text === null) return;
    raw = JSON.parse(text);
  } catch (error) {
    throw new RestoreInProgressError(RESTORE_IN_PROGRESS_MESSAGE, { cause: error });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RestoreInProgressError();
  }
  const record = raw as Record<string, unknown>;
  const { version } = record;
  const versionReadable =
    typeof version === "number" && Number.isSafeInteger(version) && version >= 1;
  const completedAt = Object.hasOwn(record, "completedAt") ? record.completedAt : undefined;
  if (versionReadable && typeof completedAt === "string" && completedAt.length > 0) return;
  if (
    versionReadable &&
    completedAt === null &&
    options.runId !== undefined &&
    record.runId === options.runId
  )
    return;
  throw new RestoreInProgressError(restoreInProgressMessage(readableBackupName(record.backup)));
}
