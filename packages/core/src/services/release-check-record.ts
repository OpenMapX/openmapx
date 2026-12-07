import { join } from "node:path";
import z from "zod/v4";
import { fsyncDirectory } from "../release-files";
import {
  ownerOnlyReleaseCacheDirectory,
  type ReleaseCacheOptions,
  readCachedFile,
  writeOwnerOnlyAtomic,
} from "./release-cache";

const CHECKS_FILENAME = "checks.json";
const MAX_CHECKS_BYTES = 64 * 1024;
const MAX_STORED_CHECKS = 64;

const releaseCheckFields = {
  selector: z.string().min(1).max(128),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  ociDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable(),
  checkedAt: z.iso.datetime({ offset: true }),
};
/** What this release writes. */
const releaseCheckSchema = z.strictObject(releaseCheckFields);
/** What it reads: a later release may add fields to an entry, and a rewrite keeps them. */
const storedReleaseCheckSchema = z.looseObject(releaseCheckFields);

export interface ReleaseCheck {
  selector: string;
  manifestDigest: string;
  ociDigest: string | null;
  checkedAt: string;
}

interface StoredChecks {
  /** Top-level keys other than `checks`, carried through a rewrite unchanged. */
  readonly rest: Record<string, unknown>;
  /** Every stored entry by selector, those this release cannot parse included. */
  readonly checks: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The stored record; a missing, unsafe or unparsable file reads as empty. */
function readStoredChecks(directory: string, options: ReleaseCacheOptions): StoredChecks {
  const empty = { rest: {}, checks: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readCachedFile(join(directory, CHECKS_FILENAME), options, MAX_CHECKS_BYTES),
    );
  } catch {
    return empty;
  }
  if (!isRecord(parsed)) return empty;
  const { checks, ...rest } = parsed;
  return { rest, checks: isRecord(checks) ? checks : {} };
}

function parsedCheck(selector: string, value: unknown): ReleaseCheck | null {
  const result = storedReleaseCheckSchema.safeParse(value);
  if (!result.success || result.data.selector !== selector) return null;
  const { manifestDigest, ociDigest, checkedAt } = result.data;
  return { selector, manifestDigest, ociDigest, checkedAt };
}

/** When an entry was checked; one this release cannot read without a time sorts last. */
function checkedTime(value: unknown): number {
  const time =
    isRecord(value) && typeof value.checkedAt === "string" ? Date.parse(value.checkedAt) : NaN;
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * Records the newest checked manifest for a selector under
 * `state/ops-agent/releases/checks.json`, keeping the newest 64 entries. Entries
 * and keys written by a later release are carried through unchanged.
 */
export function recordReleaseCheck(
  infraDir: string,
  check: ReleaseCheck,
  options: ReleaseCacheOptions = {},
): void {
  const validated = releaseCheckSchema.parse(check);
  const directory = ownerOnlyReleaseCacheDirectory(infraDir, options, true);
  const stored = readStoredChecks(directory, options);
  const entries = [
    [validated.selector, validated] as const,
    ...Object.entries(stored.checks).filter(([selector]) => selector !== validated.selector),
  ]
    .sort(([, a], [, b]) => checkedTime(b) - checkedTime(a))
    .slice(0, MAX_STORED_CHECKS);
  let payload = JSON.stringify({ version: 1, ...stored.rest, checks: Object.fromEntries(entries) });
  if (Buffer.byteLength(payload) > MAX_CHECKS_BYTES) {
    // Unknown content must not grow the record past what any release reads.
    payload = JSON.stringify({
      version: 1,
      checks: Object.fromEntries(
        entries.filter(([selector, value]) => parsedCheck(selector, value) !== null),
      ),
    });
  }
  writeOwnerOnlyAtomic(directory, CHECKS_FILENAME, payload);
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
    directory = ownerOnlyReleaseCacheDirectory(infraDir, options, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const { checks } = readStoredChecks(directory, options);
  return Object.hasOwn(checks, selector) ? parsedCheck(selector, checks[selector]) : null;
}
