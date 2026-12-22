/**
 * Node-only primitives for mutable release state. Callers own parent-directory
 * trust, writer serialization and authority checks. These are not immutable
 * publication or path-confinement helpers.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export { readBoundedRegularFile } from "./bounded-regular-file";

/** Sync a real directory, rejecting a symlink at the final path component. */
export function fsyncDirectory(path: string): void {
  syncAndClose(
    openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ),
  );
}

/** Flush an operator-controlled directory after rename or unlink. Unlike
 * release state, backup and restore paths can be symlinks to other volumes. */
export function fsyncTrustedDirectory(path: string): void {
  syncAndClose(openSync(path, constants.O_RDONLY | constants.O_DIRECTORY));
}

function syncAndClose(descriptor: number): void {
  try {
    fsyncSync(descriptor);
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {
      // Preserve the sync failure; close was attempted and must not be retried.
    }
    throw error;
  }
  closeSync(descriptor);
}

/**
 * Replace mutable state via an exclusive, private temporary in the same directory.
 * The temporary has a random name and is created without following a symlink,
 * so nothing planted beside `path` can redirect the write.
 * A failure after rename may leave the new contents visible with durability
 * unconfirmed; do not infer rollback from a thrown error. A `mode` given is
 * set on the temporary before the rename, whatever the umask; without one the
 * file is created 0600 narrowed by the umask.
 */
export function atomicWrite(path: string, contents: string, mode?: number): void {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  // Open before entering cleanup: if exclusive creation fails, this path is not ours.
  const descriptor = openSync(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    mode ?? 0o600,
  );
  let failure: { error: unknown } | undefined;
  try {
    if (mode !== undefined) fchmodSync(descriptor, mode);
    writeFileSync(descriptor, contents, "utf8");
    fsyncSync(descriptor);
  } catch (error) {
    failure = { error };
  }
  try {
    // Never retry close: a failed close may already have released the descriptor.
    closeSync(descriptor);
  } catch (error) {
    failure ??= { error };
  }
  if (!failure) {
    try {
      renameSync(temporary, path);
      fsyncDirectory(dirname(path));
    } catch (error) {
      failure = { error };
    }
  }
  try {
    unlinkSync(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure ??= { error };
  }
  if (failure) throw failure.error;
}

/** Missing entries are harmless; errors syncing a completed deletion are not. */
export function durableUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  fsyncDirectory(dirname(path));
}
