import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import z from "zod/v4";
import { fsyncDirectory } from "../release-files";
import { type ReleaseCacheOptions, releaseCacheDirectory } from "./release-cache";

const CHECKS_FILENAME = "checks.json";
const MAX_CHECKS_BYTES = 64 * 1024;
const MAX_STORED_CHECKS = 64;

const releaseCheckSchema = z.strictObject({
  selector: z.string().min(1).max(128),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  ociDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable(),
  checkedAt: z.iso.datetime({ offset: true }),
});

export interface ReleaseCheck {
  selector: string;
  manifestDigest: string;
  ociDigest: string | null;
  checkedAt: string;
}

function owner(options: ReleaseCacheOptions): number | undefined {
  return options.uid ?? process.geteuid?.();
}

function verifyChecksDirectory(
  infraDir: string,
  options: ReleaseCacheOptions,
  create: boolean,
): string {
  const path = releaseCacheDirectory(infraDir);
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path);
  const uid = owner(options);
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    (uid !== undefined && stats.uid !== uid) ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new Error(
      `Unsafe release cache: ${path} must be a directory owned by uid ${uid} that its group and others cannot reach`,
    );
  }
  return path;
}

function readChecksMap(
  directory: string,
  options: ReleaseCacheOptions,
): Record<string, ReleaseCheck> {
  const path = join(directory, CHECKS_FILENAME);
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return {};
  }
  let raw: string;
  try {
    const opened = fstatSync(descriptor);
    const uid = owner(options);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      (uid !== undefined && opened.uid !== uid) ||
      (opened.mode & 0o022) !== 0 ||
      opened.size < 1 ||
      opened.size > MAX_CHECKS_BYTES
    ) {
      return {};
    }
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (count === 0) return {};
      offset += count;
    }
    raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return {};
  } finally {
    closeSync(descriptor);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const source =
    "checks" in parsed &&
    parsed.checks &&
    typeof parsed.checks === "object" &&
    !Array.isArray(parsed.checks)
      ? (parsed.checks as Record<string, unknown>)
      : {};
  const entries: Record<string, ReleaseCheck> = {};
  for (const [key, value] of Object.entries(source)) {
    const result = releaseCheckSchema.safeParse(value);
    if (result.success && result.data.selector === key) {
      entries[key] = result.data;
    }
  }
  return entries;
}

/** Records the newest checked manifest for a selector under `state/ops-agent/releases/checks.json`. */
export function recordReleaseCheck(
  infraDir: string,
  check: ReleaseCheck,
  options: ReleaseCacheOptions = {},
): void {
  const validated = releaseCheckSchema.parse(check);
  const directory = verifyChecksDirectory(infraDir, options, true);
  const entries = readChecksMap(directory, options);
  entries[validated.selector] = validated;
  const bounded = Object.fromEntries(
    Object.values(entries)
      .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))
      .slice(0, MAX_STORED_CHECKS)
      .map((entry) => [entry.selector, entry]),
  );
  const payload = JSON.stringify({ version: 1, checks: bounded });
  const path = join(directory, CHECKS_FILENAME);
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const descriptor = openSync(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(descriptor, payload, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Ignore cleanup error on rename failure. */
    }
    throw error;
  }
  fsyncDirectory(directory);
}

/** Returns the newest check recorded for `selector`, or null when absent or unparsable. */
export function checkedRelease(
  infraDir: string,
  selector: string,
  options: ReleaseCacheOptions = {},
): ReleaseCheck | null {
  let directory: string;
  try {
    directory = verifyChecksDirectory(infraDir, options, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const entries = readChecksMap(directory, options);
  return entries[selector] ?? null;
}
