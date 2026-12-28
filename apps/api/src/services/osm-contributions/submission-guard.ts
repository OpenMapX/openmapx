/**
 * Cross-click protection for contribution mutations.
 *
 * Two records exist per submission: a short *lock* keyed by user + element +
 * operation, which stops a second concurrent attempt, and a longer
 * *idempotency* record keyed by user + operation + the client's UUID, which
 * replays the original sanitized outcome instead of writing twice.
 *
 * Every key is an HMAC-SHA-256 digest under a server-only secret, and every
 * value holds only public result ids, trusted URLs and timestamps — no token,
 * comment, source detail, note text, tag, place name or coordinate.
 *
 * Redis is used when configured, with a bounded in-memory fallback so a single
 * instance still works. An edit never depends on it: OSM's exact element
 * version remains the cross-instance data-safety boundary. A note has no version,
 * so only its idempotency record keeps a repeated submission from posting it twice.
 * That record is therefore written before the note is sent, and no note is sent
 * while a configured Redis does not answer.
 */
import { createHmac, randomUUID } from "node:crypto";
import type { OsmContributionPublishResult, OsmElementRef, OsmNoteResult } from "@openmapx/core";

/** A crashed worker must not wedge a person out for long. */
export const LOCK_TTL_SECONDS = 120;
/** A success stays replayable for a day, and so does a note that may be public. */
export const SUCCESS_TTL_SECONDS = 24 * 60 * 60;
/** An ambiguous publish is terminal, but only briefly. */
export const AMBIGUOUS_OUTCOME_TTL_SECONDS = 120;
/** Bound on in-memory entries; oldest expiring entries are evicted first. */
const MAX_MEMORY_ENTRIES = 20_000;

/** Starts the record of a note that is being sent. No stored outcome starts like this. */
const PENDING_PREFIX = "pending:";

export type SubmissionOperation = "publish" | "note";

export type StoredOutcome =
  | { kind: "success"; at: string; result: OsmContributionPublishResult | OsmNoteResult }
  | {
      kind: "terminal";
      at: string;
      code: "AMBIGUOUS_RESULT";
      inspect?: { changesetUrl?: string; elementUrl?: string };
    };

export interface SubmissionIdentity {
  userId: string;
  ref: OsmElementRef;
  operation: SubmissionOperation;
}

type Submission = SubmissionIdentity & { idempotencyKey: string };

export type BeginResult =
  | { status: "acquired"; lease: string }
  | { status: "in_progress" }
  /** Whether the note is public already cannot be told, so it must not be sent. */
  | { status: "unavailable" }
  | { status: "replay"; outcome: StoredOutcome };

/** The minimal ioredis surface this guard uses. */
export interface SubmissionGuardRedis {
  set(
    key: string,
    value: string,
    mode: "EX",
    ttlSeconds: number,
    nx?: "NX",
  ): Promise<string | null>;
  get(key: string): Promise<string | null>;
  eval(script: string, numKeys: number, key: string, value: string): Promise<unknown>;
}

export interface SubmissionGuard {
  begin(input: Submission): Promise<BeginResult>;
  storeOutcome(input: Submission & { outcome: StoredOutcome }): Promise<void>;
  release(input: Submission & { lease: string }): Promise<void>;
}

/**
 * Delete only when the stored value still matches our lease, so an expired
 * worker cannot free a newer holder's lock.
 *
 * This is Redis's `EVAL` (a server-side Lua script), not JavaScript `eval`. The
 * script is a fixed constant with nothing interpolated into it; the key and the
 * lease travel as separate `KEYS`/`ARGV` arguments, which is exactly the
 * mechanism that keeps them out of the executed program.
 */
const COMPARE_AND_DELETE = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

interface Store {
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  deleteIfMatches(key: string, value: string): Promise<void>;
}

function createMemoryStore(now: () => number): Store {
  const entries = new Map<string, { value: string; expiresAt: number }>();

  function prune(): void {
    const at = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
    while (entries.size > MAX_MEMORY_ENTRIES) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  function read(key: string): string | null {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return null;
    }
    return entry.value;
  }

  return {
    async setIfAbsent(key, value, ttlSeconds) {
      prune();
      if (read(key) !== null) return false;
      entries.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
      return true;
    },
    async get(key) {
      return read(key);
    },
    async set(key, value, ttlSeconds) {
      prune();
      entries.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
    async deleteIfMatches(key, value) {
      if (read(key) === value) entries.delete(key);
    },
  };
}

/**
 * What all instances share. Without an answer from Redis this instance's own
 * memory stands in, or, where the others have to know (`required`), the call fails.
 */
function createRedisStore(redis: SubmissionGuardRedis, memory: Store, required: boolean): Store {
  async function ask<T>(shared: () => Promise<T>, own: () => Promise<T>): Promise<T> {
    try {
      return await shared();
    } catch (error) {
      if (required) throw error;
      return own();
    }
  }

  return {
    setIfAbsent: (key, value, ttlSeconds) =>
      ask(
        async () => (await redis.set(key, value, "EX", ttlSeconds, "NX")) === "OK",
        () => memory.setIfAbsent(key, value, ttlSeconds),
      ),
    async get(key) {
      // What went to memory while Redis was away is newer than what Redis has.
      return (
        (await memory.get(key)) ??
        (await ask(
          () => redis.get(key),
          async () => null,
        ))
      );
    },
    set: (key, value, ttlSeconds) =>
      ask(
        async () => {
          await redis.set(key, value, "EX", ttlSeconds);
        },
        () => memory.set(key, value, ttlSeconds),
      ),
    deleteIfMatches: (key, value) =>
      ask(
        async () => {
          await redis.eval(COMPARE_AND_DELETE, 1, key, value);
        },
        () => memory.deleteIfMatches(key, value),
      ),
  };
}

export interface SubmissionGuardDeps {
  secret: string;
  now?: () => number;
  redis?: SubmissionGuardRedis;
}

export function createSubmissionGuard(deps: SubmissionGuardDeps): SubmissionGuard {
  const now = deps.now ?? (() => Date.now());
  const memory = createMemoryStore(now);
  const store = deps.redis ? createRedisStore(deps.redis, memory, false) : memory;
  const sharedStore = deps.redis ? createRedisStore(deps.redis, memory, true) : memory;

  function digest(kind: string, parts: readonly string[]): string {
    const hmac = createHmac("sha256", deps.secret);
    hmac.update(kind);
    for (const part of parts) {
      // Escaped, never a literal control byte in source: a raw NUL here made
      // git treat this file as binary and hid its diff from review.
      hmac.update("\u0000");
      hmac.update(part);
    }
    return `osmc:${kind}:${hmac.digest("hex")}`;
  }

  function lockKey(identity: SubmissionIdentity): string {
    return digest("lock", [
      identity.userId,
      identity.operation,
      identity.ref.type,
      String(identity.ref.id),
    ]);
  }

  function idempotencyKey(identity: SubmissionIdentity, clientKey: string): string {
    return digest("idem", [identity.userId, identity.operation, clientKey]);
  }

  function outcomeTtl(operation: SubmissionOperation, outcome: StoredOutcome): number {
    return outcome.kind === "success" || operation === "note"
      ? SUCCESS_TTL_SECONDS
      : AMBIGUOUS_OUTCOME_TTL_SECONDS;
  }

  /** Stands for a note that was about to be sent, until its outcome is stored. */
  const pendingRecord = (lease: string) => `${PENDING_PREFIX}${lease}`;

  async function readOutcome(
    source: Store,
    key: string,
    holdsLock = false,
  ): Promise<StoredOutcome | null> {
    const stored = await source.get(key);
    if (stored === null) return null;
    if (stored.startsWith(PENDING_PREFIX)) {
      // Whoever sends it holds the lock. Without one, that request is over and
      // could not say how, so the note may be public.
      return holdsLock
        ? { kind: "terminal", at: new Date(now()).toISOString(), code: "AMBIGUOUS_RESULT" }
        : null;
    }
    try {
      return JSON.parse(stored) as StoredOutcome;
    } catch {
      // A corrupt record is not a licence to double-write, but it is also
      // not evidence of a prior success — the lock still has to be taken.
      return null;
    }
  }

  async function acquire(input: Submission, source: Store): Promise<BeginResult> {
    const outcomeKey = idempotencyKey(input, input.idempotencyKey);
    const stored = await readOutcome(source, outcomeKey);
    // First request wins: the original outcome is replayed verbatim.
    if (stored) return { status: "replay", outcome: stored };
    const lease = randomUUID();
    const acquired = await source.setIfAbsent(lockKey(input), lease, LOCK_TTL_SECONDS);
    if (!acquired) return { status: "in_progress" };
    try {
      // The first request may have stored its outcome and released the lock since that read.
      const late = await readOutcome(source, outcomeKey, true);
      if (late) {
        await source.deleteIfMatches(lockKey(input), lease);
        return { status: "replay", outcome: late };
      }
      if (input.operation === "note")
        await source.set(outcomeKey, pendingRecord(lease), SUCCESS_TTL_SECONDS);
      return { status: "acquired", lease };
    } catch (error) {
      await release(input, lease);
      throw error;
    }
  }

  async function release(input: Submission, lease: string): Promise<void> {
    const outcomeKey = idempotencyKey(input, input.idempotencyKey);
    // Nothing was sent, unless the outcome could be stored only here.
    if (input.operation === "note" && !(await readOutcome(memory, outcomeKey)))
      await store.deleteIfMatches(outcomeKey, pendingRecord(lease));
    await store.deleteIfMatches(lockKey(input), lease);
  }

  return {
    async begin(input) {
      if (input.operation !== "note") return acquire(input, store);
      try {
        return await acquire(input, sharedStore);
      } catch {
        return { status: "unavailable" };
      }
    },

    async storeOutcome(input) {
      await store.set(
        idempotencyKey(input, input.idempotencyKey),
        JSON.stringify(input.outcome),
        outcomeTtl(input.operation, input.outcome),
      );
    },

    release: (input) => release(input, input.lease),
  };
}
