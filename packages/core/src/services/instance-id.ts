import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readBoundedRegularFile } from "../bounded-regular-file";

/** This instance's identity on a shared backup target, relative to `infra/docker`. */
export const INSTANCE_ID_FILE = "state/instance-id";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The id in an `instance-id` file's text: one lowercase UUID, an optional final newline. */
export function parseInstanceId(text: string): string | null {
  const value = text.endsWith("\n") ? text.slice(0, -1) : text;
  const id = value.toLowerCase();
  return UUID.test(id) ? id : null;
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

/**
 * Writes a random id when none exists and returns the instance's id. The id
 * is written to a temporary file, synced and published without replacing an
 * id another render published first.
 */
export function ensureInstanceId(infraDir: string): string {
  const existing = readInstanceId(infraDir);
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
  unlinkSync(temporary);
  fsyncDirectory(directory);
  const id = readInstanceId(infraDir);
  if (id === null) throw new Error(`${INSTANCE_ID_FILE} disappeared after it was written`);
  return id;
}
