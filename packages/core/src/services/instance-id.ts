import { randomBytes, randomUUID } from "node:crypto";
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
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BoundedRegularFileLinkCountError, readBoundedRegularFile } from "../bounded-regular-file";

/** This instance's identity on a shared backup target, relative to `infra/docker`. */
export const INSTANCE_ID_FILE = "state/instance-id";

/** An instance id: one lower-case UUID. */
export const INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEMPORARY_FILE = /^\.instance-id\.[0-9a-f]{32}\.tmp$/;
const PUBLICATION_ATTEMPTS = 25;

/** The id in an `instance-id` file's text: one lowercase UUID, an optional final newline. */
export function parseInstanceId(text: string): string | null {
  const value = text.endsWith("\n") ? text.slice(0, -1) : text;
  const id = value.toLowerCase();
  return INSTANCE_ID_PATTERN.test(id) ? id : null;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * The instance's id, or null before the first render wrote one. A file that
 * is a link, has more than one link or holds no UUID is refused.
 */
export function readInstanceId(infraDir: string): string | null {
  let bytes: Buffer;
  try {
    bytes = readBoundedRegularFile(join(infraDir, INSTANCE_ID_FILE), {
      maxBytes: 64,
      label: "The instance id file",
    }).bytes;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  const id = parseInstanceId(bytes.toString("utf8"));
  if (id === null) throw new Error(`${INSTANCE_ID_FILE} does not hold an instance id`);
  return id;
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

function waitForPublication(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}

/**
 * Removes the temporary files that are still linked to the published id: a
 * render that stopped between publishing and removing its temporary file.
 * Returns whether one was removed.
 */
function removeLeftoverTemporaryFiles(path: string): boolean {
  let published: ReturnType<typeof lstatSync>;
  try {
    published = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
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
  return removed;
}

/**
 * The published id. While another render is between publishing its id and
 * removing its temporary file, the id has two links; the read waits for that.
 * A temporary file still linked after the wait was left by a render that
 * stopped there, and is removed.
 */
function readPublishedInstanceId(infraDir: string): string | null {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return readInstanceId(infraDir);
    } catch (error) {
      if (!(error instanceof BoundedRegularFileLinkCountError)) throw error;
      if (attempt < PUBLICATION_ATTEMPTS) {
        waitForPublication();
        continue;
      }
      if (!removeLeftoverTemporaryFiles(join(infraDir, INSTANCE_ID_FILE))) throw error;
      return readInstanceId(infraDir);
    }
  }
}

/**
 * Writes a random id when none exists and returns the instance's id. The id
 * is written to a temporary file, synced and published without replacing an
 * id another render published first.
 */
export function ensureInstanceId(infraDir: string): string {
  const existing = readPublishedInstanceId(infraDir);
  if (existing !== null) return existing;
  const path = join(infraDir, INSTANCE_ID_FILE);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.instance-id.${randomBytes(16).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${randomUUID()}\n`);
    fchmodSync(fd, 0o644);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temporary);
    throw error;
  }
  closeSync(fd);
  try {
    linkSync(temporary, path);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      unlinkSync(temporary);
      throw error;
    }
  }
  // A concurrent render may already have removed it as a leftover.
  unlinkIfPresent(temporary);
  fsyncDirectory(directory);
  const id = readPublishedInstanceId(infraDir);
  if (id === null) throw new Error(`${INSTANCE_ID_FILE} disappeared after it was written`);
  return id;
}
