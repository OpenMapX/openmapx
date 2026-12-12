import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import { failed } from "./errors";
import type { Meta } from "./stage-records";

export function same(a: { dev: string; ino: string }, b: { dev: bigint; ino: bigint }) {
  return a.dev === String(b.dev) && a.ino === String(b.ino);
}

export function contentIdentity(stat: BigIntStats): NonNullable<Meta["content"]> {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
}

/** The persisted upload proof, the open file and the name below the pinned
 * directory must still identify the same regular, unlinked-to content. */
export function verifyStageContent(
  directory: AnchoredDirectory,
  stat: BigIntStats,
  expected: Meta["content"],
  message: string,
) {
  if (
    !expected ||
    !stat.isFile() ||
    stat.nlink !== 1n ||
    !same(expected, stat) ||
    String(stat.size) !== expected.size ||
    String(stat.mtimeNs) !== expected.mtimeNs ||
    String(stat.ctimeNs) !== expected.ctimeNs ||
    !same(directory.fileIdentity("content"), stat)
  )
    failed(409, message);
  directory.check();
}

/** A consumer borrows the already-open descriptor; destroying its stream must
 * not close the descriptor before the store's final identity verification. */
export async function* claimedFileBytes(file: FileHandle, signal: AbortSignal, bytes: number) {
  let position = 0;
  for (;;) {
    signal.throwIfAborted();
    const buffer = Buffer.alloc(64 * 1024),
      { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    if (position > bytes) failed(409, "Artifact consumer exceeded its immutable byte count");
    yield buffer.subarray(0, bytesRead);
  }
  if (position !== bytes) failed(409, "Artifact consumer byte count changed");
}
