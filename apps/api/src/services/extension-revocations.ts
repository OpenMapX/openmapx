/**
 * The moving revocation feed and the durable copy of its last readable answer.
 *
 * The feed is deny-only: it may disable extensions but can never add one,
 * change a manifest, raise trust, or select an upgrade. Its format is
 * additive-only. Both removed and critical must be present, even when empty.
 * Readers ignore new fields. Known fields keep their meaning, and an
 * incompatible successor gets a new address rather than
 * another `schemaVersion`. An answer this host cannot read never replaces or
 * shrinks the stored copy, and the stored copy never expires; a readable
 * answer replaces it whole, so a revocation withdrawn upstream is lifted.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import { services as coreServices, safeFetchJson } from "@openmapx/core/server";
import { envString } from "@openmapx/core/server-env";
import { eq, lte } from "drizzle-orm";
import { db } from "../db";
import { extensionRevocationSnapshot } from "../db/schema";
import { safeErrorClass, summarizeExternalUrl } from "../utils/safe-log-fields.js";
import { appLogger } from "./app-logger.js";
import { criticalAdvisoryFor, mergeCriticalAdvisories } from "./extension-critical-advisory";
import { EXTENSION_FETCH_OPTIONS } from "./extension-fetch-options";

const EXTENSION_REVOCATION_FEED_URL = envString(
  "EXTENSION_REVOCATION_URL",
  "https://raw.githubusercontent.com/openmapx/community-extensions/main/revocations.json",
);
/** The feed lists ids and short reasons; anything larger is not this feed. */
const MAX_FEED_BYTES = 1024 * 1024;
const REVOCATION_SCHEMA_VERSION = 1;
const SNAPSHOT_ID = 1;

export interface RevocationDocument {
  removed: [id: string, reason: string][];
  critical: [id: string, advisory: { reason: string; maxVersion?: string }][];
}

export type RevocationParse =
  | { ok: true; document: RevocationDocument }
  | { ok: false; reason: "not_an_object" | "schema_version" | "invalid_list" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `schemaVersion`, `removed`, `critical`, and per entry `id`, `reason`
 * and `maxVersion`; every other key is ignored. A known field of the wrong
 * shape, such as a `maxVersion` that is not a semantic version, makes the whole
 * document unreadable rather than letting part of it through.
 */
export function parseRevocationFeed(data: unknown): RevocationParse {
  if (!isRecord(data)) return { ok: false, reason: "not_an_object" };
  if (data.schemaVersion !== REVOCATION_SCHEMA_VERSION)
    return { ok: false, reason: "schema_version" };
  const removed: RevocationDocument["removed"] = [];
  const critical: RevocationDocument["critical"] = [];
  for (const key of ["removed", "critical"] as const) {
    if (!Object.hasOwn(data, key)) return { ok: false, reason: "invalid_list" };
    const list = data[key];
    if (!Array.isArray(list)) return { ok: false, reason: "invalid_list" };
    for (const entry of list) {
      if (
        !isRecord(entry) ||
        typeof entry.id !== "string" ||
        (Object.hasOwn(entry, "reason") && typeof entry.reason !== "string")
      )
        return { ok: false, reason: "invalid_list" };
      const reason = entry.reason as string | undefined;
      if (key === "removed") {
        removed.push([entry.id, reason ?? "delisted"]);
        continue;
      }
      if (Object.hasOwn(entry, "maxVersion") && !coreServices.isSemver(entry.maxVersion))
        return { ok: false, reason: "invalid_list" };
      critical.push([
        entry.id,
        {
          reason: reason ?? "security advisory",
          ...(typeof entry.maxVersion === "string" ? { maxVersion: entry.maxVersion } : {}),
        },
      ]);
    }
  }
  return { ok: true, document: { removed, critical } };
}

export interface RevocationStore {
  read(): Promise<{ document: RevocationDocument; fetchedAtMs: number } | null>;
  write(document: RevocationDocument, fetchedAtMs: number): Promise<void>;
}

/**
 * The stored document as far as it is well formed. A malformed entry, which
 * only a hand edit of the row could produce, is skipped; the others keep
 * denying.
 */
function storedDocument(value: unknown): RevocationDocument {
  const snapshot = isRecord(value) ? value : {};
  const pairs = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter(
      (item): item is [string, unknown] =>
        Array.isArray(item) && item.length === 2 && typeof item[0] === "string",
    );
  return {
    removed: pairs(snapshot.removed).filter(
      (item): item is [string, string] => typeof item[1] === "string",
    ),
    critical: pairs(snapshot.critical).flatMap(([id, advisory]) =>
      isRecord(advisory) &&
      typeof advisory.reason === "string" &&
      (advisory.maxVersion === undefined || typeof advisory.maxVersion === "string")
        ? [
            [
              id,
              {
                reason: advisory.reason,
                ...(advisory.maxVersion === undefined
                  ? {}
                  : { maxVersion: advisory.maxVersion as string }),
              },
            ] as [string, { reason: string; maxVersion?: string }],
          ]
        : [],
    ),
  };
}

/** The one row of `extension_revocation_snapshot`; it works without Redis. */
export const databaseRevocationStore: RevocationStore = {
  async read() {
    const [row] = await db
      .select()
      .from(extensionRevocationSnapshot)
      .where(eq(extensionRevocationSnapshot.id, SNAPSHOT_ID));
    return row
      ? { document: storedDocument(row.snapshot), fetchedAtMs: row.fetchedAt.getTime() }
      : null;
  },
  async write(document, fetchedAtMs) {
    const fetchedAt = new Date(fetchedAtMs);
    // A slower request that started earlier must not replace what a later one stored.
    await db
      .insert(extensionRevocationSnapshot)
      .values({ id: SNAPSHOT_ID, snapshot: document, fetchedAt })
      .onConflictDoUpdate({
        target: extensionRevocationSnapshot.id,
        set: { snapshot: document, fetchedAt },
        setWhere: lte(extensionRevocationSnapshot.fetchedAt, fetchedAt),
      });
  },
};

export interface RevocationRead {
  document: RevocationDocument;
  fetchedAtMs: number | null;
  /** When this process last asked the feed, successfully or not; null before the first attempt. */
  lastAttemptAtMs: number | null;
  stale: boolean;
  changed: boolean;
  /**
   * Neither the stored copy nor the feed could be read, so `document` says
   * nothing about what is denied. Unlike a feed that was never read, an
   * unreadable database may hide denials, and admission refuses for now.
   */
  unverified: boolean;
}

const EMPTY: RevocationDocument = { removed: [], critical: [] };
let lastAttemptAtMs: number | null = null;
let lastAttemptFailed = false;
let inflight: Promise<RevocationDocument | null> | null = null;

function logFeedFailure(
  message: string,
  cause: { err: unknown } | { refusalReason: string },
): void {
  appLogger.add({
    level: "warn",
    source: "extension-store",
    message,
    time: Date.now(),
    metadata: {
      revocationSource: summarizeExternalUrl(EXTENSION_REVOCATION_FEED_URL),
      ...("err" in cause
        ? { errorClass: safeErrorClass(cause.err) }
        : { refusalReason: cause.refusalReason }),
    },
  });
}

/** The feed's document, or null when it cannot be asked or read. */
async function fetchFeed(): Promise<RevocationDocument | null> {
  try {
    const parsed = parseRevocationFeed(
      await safeFetchJson<unknown>(EXTENSION_REVOCATION_FEED_URL, {
        ...EXTENSION_FETCH_OPTIONS,
        timeoutMs: 5_000,
        maxBytes: MAX_FEED_BYTES,
      }),
    );
    if (parsed.ok) return parsed.document;
    logFeedFailure(
      "Extension revocation feed is not a document this host reads; keeping the stored copy",
      { refusalReason: parsed.reason },
    );
    return null;
  } catch (err) {
    logFeedFailure("Extension revocation feed refresh failed; keeping the stored copy", { err });
    return null;
  }
}

/**
 * A time older than `maxAgeMs`; a time after `nowMs` (the clock was set back)
 * counts as old, so it cannot hold off a fetch.
 */
function isOld(atMs: number | null, nowMs: number, maxAgeMs: number): boolean {
  return atMs === null || atMs > nowMs || nowMs - atMs >= maxAgeMs;
}

/** Reads the stored copy; fetches only when the stored copy and the last attempt are both older than `maxAgeMs`. Never throws. */
export async function readRevocations(options: {
  maxAgeMs: number;
  store?: RevocationStore;
  nowMs?: number;
}): Promise<RevocationRead> {
  const { maxAgeMs, store = databaseRevocationStore, nowMs = Date.now() } = options;
  let stored: Awaited<ReturnType<RevocationStore["read"]>> = null;
  let storeReadable = true;
  try {
    stored = await store.read();
  } catch (err) {
    storeReadable = false;
    logFeedFailure("The stored revocation snapshot could not be read", { err });
  }
  const answer = (
    document: RevocationDocument,
    fetchedAtMs: number | null,
    stale: boolean,
  ): RevocationRead => ({
    document,
    fetchedAtMs,
    lastAttemptAtMs,
    stale,
    changed: false,
    unverified: !storeReadable,
  });
  const due =
    maxAgeMs !== Number.POSITIVE_INFINITY &&
    isOld(stored?.fetchedAtMs ?? null, nowMs, maxAgeMs) &&
    isOld(lastAttemptAtMs, nowMs, maxAgeMs);
  if (!due)
    return answer(
      stored?.document ?? EMPTY,
      stored?.fetchedAtMs ?? null,
      lastAttemptFailed || !stored,
    );
  lastAttemptAtMs = nowMs;
  // Concurrent reads share one request.
  inflight ??= fetchFeed().finally(() => {
    inflight = null;
  });
  const fetched = await inflight;
  if (!fetched) {
    lastAttemptFailed = true;
    return answer(stored?.document ?? EMPTY, stored?.fetchedAtMs ?? null, true);
  }
  lastAttemptFailed = false;
  let written = false;
  try {
    await store.write(fetched, nowMs);
    written = true;
  } catch (err) {
    logFeedFailure("The revocation snapshot could not be stored", { err });
  }
  return {
    document: fetched,
    fetchedAtMs: nowMs,
    lastAttemptAtMs,
    stale: false,
    changed:
      written &&
      storeReadable &&
      (!stored || canonicalJson(stored.document) !== canonicalJson(fetched)),
    unverified: false,
  };
}

/**
 * The identity of one advisory: SHA-256 in lower-case hexadecimal of the
 * canonical JSON of `[kind, id, maxVersion ?? null, reason]`. Editing an
 * entry's reason or bound makes it a new advisory. The value is an array of
 * scalars, so `canonicalJson`'s key ordering never comes into play.
 */
export function advisoryKey(
  kind: "removed" | "critical",
  id: string,
  advisory: { reason: string; maxVersion?: string },
): string {
  return createHash("sha256")
    .update(canonicalJson([kind, id, advisory.maxVersion ?? null, advisory.reason]))
    .digest("hex");
}

/** How much of a reason an administrator is shown, in characters. */
export const ADVISORY_TEXT_MAX_LENGTH = 500;

/**
 * C0 and C1 controls, and the characters that break a line or reorder text.
 * A reason is written by whoever can write the feed or a catalogue, and it is
 * shown in terminals, logs and the administration pages.
 */
function isUnprintable(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * A reason as it is shown, and as it is stored outside the feed's own copy:
 * without control characters and at most `ADVISORY_TEXT_MAX_LENGTH` characters.
 * The denial itself and `advisoryKey` always use the reason as the feed gave
 * it, so a long or odd reason neither lifts a denial nor changes which
 * advisory an acknowledgement belongs to.
 */
export function advisoryText(reason: string): string {
  const characters = Array.from(reason, (character) =>
    isUnprintable(character.codePointAt(0) as number) ? " " : character,
  )
    .join("")
    .replace(/ {2,}/g, " ")
    .trim();
  const shown = Array.from(characters);
  return shown.length <= ADVISORY_TEXT_MAX_LENGTH
    ? characters
    : `${shown.slice(0, ADVISORY_TEXT_MAX_LENGTH - 1).join("")}…`;
}

/** A critical advisory of the feed that covers an installed version, as an administrator sees it. */
export interface FeedAdvisory {
  key: string;
  /** For display; see `advisoryText`. */
  reason: string;
  maxVersion: string | null;
}

/**
 * The feed's critical advisory that covers `version` of extension `id`, the
 * widest when the feed lists several; null when none does. Only the feed acts
 * on an installed copy, never a catalogue's own block.
 */
export function feedAdvisoryFor(
  document: RevocationDocument,
  id: string,
  version: string | undefined,
): FeedAdvisory | null {
  const advisory = criticalAdvisoryFor(
    { critical: mergeCriticalAdvisories(document.critical) },
    id,
    version,
  );
  if (!advisory) return null;
  return {
    key: advisoryKey("critical", id, advisory),
    reason: advisoryText(advisory.reason),
    maxVersion: advisory.maxVersion ?? null,
  };
}
