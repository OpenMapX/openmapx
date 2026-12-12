import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export interface BoundedRegularFileOptions {
  maxBytes: number;
  /** Names the file in every refusal, for example "Erasure journal key". */
  label: string;
  /** Permission bits the file must have, when it must have exact ones. */
  expectedMode?: number;
  /** Owner the file must have, when it must have one. */
  expectedUid?: number;
  /** Builds the error for a file that changed while it was read. */
  changed?: (message: string) => Error;
}

export interface BoundedRegularFile {
  bytes: Buffer;
  /** The permission bits, as read through the open descriptor. */
  mode: number;
}

/** A file with more than one link; a writer that publishes by link may still be finishing. */
export class BoundedRegularFileLinkCountError extends Error {
  constructor(label: string) {
    super(`${label} must have exactly one link`);
    this.name = "BoundedRegularFileLinkCountError";
  }
}

export class BoundedRegularFileSizeError extends Error {
  constructor(
    label: string,
    readonly size: number,
  ) {
    super(`${label} exceeds the size limit`);
  }
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Reads a small file that holds key or state material without trusting the
 * path: opened without following a symbolic link, checked through the open
 * descriptor to be a non-empty regular file with exactly one link and at most
 * `maxBytes`, and read through that same descriptor. A file that changes
 * while it is read is refused. A missing file throws the `ENOENT` error.
 */
export function readBoundedRegularFile(
  path: string,
  options: BoundedRegularFileOptions,
): BoundedRegularFile {
  const { maxBytes, label, expectedMode, expectedUid } = options;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw new Error(`${label} must be a regular file`);
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${label} must be a regular file`);
    if (stats.nlink !== 1) throw new BoundedRegularFileLinkCountError(label);
    if (expectedUid !== undefined && stats.uid !== expectedUid) {
      throw new Error(`${label} has an unexpected owner`);
    }
    if (expectedMode !== undefined && (stats.mode & 0o7777) !== expectedMode) {
      throw new Error(
        `${label} must have ${expectedMode.toString(8).padStart(4, "0")} permissions`,
      );
    }
    if (stats.size < 1) throw new Error(`${label} file is empty`);
    if (stats.size > maxBytes) throw new BoundedRegularFileSizeError(label, stats.size);
    // One byte past the size it had, so growth while it is read is seen.
    const bytes = Buffer.alloc(stats.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const count = readSync(fd, bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead > maxBytes) throw new BoundedRegularFileSizeError(label, bytesRead);
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      after.uid !== stats.uid ||
      (after.mode & 0o7777) !== (stats.mode & 0o7777) ||
      after.size !== stats.size ||
      after.mtimeMs !== stats.mtimeMs ||
      after.ctimeMs !== stats.ctimeMs ||
      bytesRead !== after.size
    ) {
      const message = `${label} changed while it was being read`;
      throw options.changed ? options.changed(message) : new Error(message);
    }
    return { bytes: bytes.subarray(0, bytesRead), mode: stats.mode & 0o7777 };
  } finally {
    closeSync(fd);
  }
}
