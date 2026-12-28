import { feedState } from "@openmapx/db-schema";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { db } from "../../db/index.js";
import { scrubSecretsOptional } from "../../utils/scrub-secrets.js";
import type { DataExecutionContext } from "../execution/runtime.js";
import { dataExecutionWorkerContext } from "../execution/worker-scope.js";
import type { FeedDownloadFailure } from "./types.js";

/**
 * Short timeout applied to every feed_state write so a missing Postgres
 * (typical for unit tests, dev scripts without docker) fails fast and
 * the calling stage's try/catch wrapper records the warning without
 * stalling the pipeline.
 *
 * The first write that fails opens the circuit of the data execution it runs
 * in, so later writes of that run reject at once rather than spending another
 * 800ms each. Data Manager runs for months, so the next run tries the database
 * again.
 */
const FEED_STATE_WRITE_TIMEOUT_MS = 800;
const openCircuits = new WeakSet<DataExecutionContext>();

type FeedStateWriter = Pick<typeof db, "insert" | "delete">;

/**
 * Bound the caller's wait even while the pool has no connection. PostgreSQL's
 * statement timeout only starts on the server, so also check the deadline at
 * admission and before commit. Throwing inside the transaction rolls back a
 * late upsert or cleanup instead of changing the next sync's evidence.
 */
async function withTimeout(work: (tx: FeedStateWriter) => Promise<void>): Promise<void> {
  const run = dataExecutionWorkerContext();
  if (run && openCircuits.has(run)) {
    throw new Error("feed_state writes disabled (previous write failed)");
  }
  const deadline = performance.now() + FEED_STATE_WRITE_TIMEOUT_MS;
  const timeout = new Error(`feed_state write timed out after ${FEED_STATE_WRITE_TIMEOUT_MS}ms`);
  let expired = false;
  const assertActive = () => {
    if (expired || performance.now() >= deadline) throw timeout;
    run?.signal?.throwIfAborted();
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const database = run?.sql ? drizzle(run.sql) : db;
    await Promise.race([
      database.transaction(async (tx) => {
        assertActive();
        await tx.execute(
          sql`SELECT set_config('statement_timeout', ${String(FEED_STATE_WRITE_TIMEOUT_MS)}, true)`,
        );
        assertActive();
        await work(tx);
        assertActive();
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(timeout);
        }, FEED_STATE_WRITE_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    if (run) openCircuits.add(run);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Per-feed write surface used by the fetch + validate stages. Each call upserts
 * a row keyed on `(region, name)` so the staleness alert can read
 * `lastFetchedAt` + `validationStatus` + `consecutiveFailures` directly from
 * Postgres without poking at the in-memory state of a running pipeline.
 *
 * Failures here are swallowed by the caller: a transient DB outage during the
 * pipeline must not invalidate an otherwise successful GTFS run.
 */

export interface FeedStateKey {
  region: string;
  name: string;
}

/** Record one fetch outcome for a feed. */
export interface FetchOutcome extends FeedStateKey {
  ok: boolean;
  /** sha256 of the freshly fetched archive — only set on success. */
  hash?: string;
}

/** Record one validation outcome for a feed. */
export interface ValidateOutcome extends FeedStateKey {
  ok: boolean;
  message?: string;
}

/**
 * Maximum rows per multi-row insert statement. Each row binds at most 6
 * columns (3,000 bind parameters at 500 rows), well below PostgreSQL's 65,535
 * wire-protocol parameter limit.
 */
export const FEED_STATE_BATCH_SIZE = 500;

function feedKey({ region, name }: FeedStateKey): string {
  return `${region}\u0000${name}`;
}

/**
 * Deduplicate records keyed on `(region, name)` keeping the last entry for each
 * key so a multi-row `ON CONFLICT DO UPDATE` statement never targets the same
 * primary key twice (PostgreSQL error 21000).
 */
function deduplicateByFeedKey<T extends FeedStateKey>(items: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    byKey.set(feedKey(item), item);
  }
  return [...byKey.values()];
}

function chunkItems<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < items.length; offset += chunkSize) {
    chunks.push(items.slice(offset, offset + chunkSize));
  }
  return chunks;
}

/**
 * Mark the fetch attempt. `lastFetchedAt` advances on success (the upstream
 * payload landed on disk); we do not bump it on failure because the alerting
 * threshold ("48h stale") is meant to catch a feed that hasn't successfully
 * refreshed.
 */
export async function recordFetchOutcome(outcome: FetchOutcome): Promise<void> {
  const now = new Date();
  if (outcome.ok) {
    await withTimeout((tx) =>
      upsertFeedState(tx, {
        region: outcome.region,
        name: outcome.name,
        values: {
          lastFetchedAt: now,
          hash: outcome.hash ?? null,
          status: "active",
        },
      }),
    );
  } else {
    // Failed fetch: leave `lastFetchedAt` alone so the 48h staleness check
    // still fires. Mark status as `failed` for the admin UI.
    await withTimeout((tx) =>
      upsertFeedState(tx, {
        region: outcome.region,
        name: outcome.name,
        values: { status: "failed" },
      }),
    );
  }
}

/**
 * Batched equivalent of {@link recordFetchOutcome}. Deduplicates duplicate
 * `(region, name)` keys (last entry wins), partitions successful and failed
 * outcomes so failures never touch `lastFetchedAt` or `hash`, and writes in
 * bounded multi-row chunks under the timeout and circuit breaker.
 */
export async function recordFetchOutcomes(outcomes: readonly FetchOutcome[]): Promise<void> {
  if (outcomes.length === 0) return;
  const deduped = deduplicateByFeedKey(outcomes);
  const now = new Date();
  const succeeded: Array<FeedStateKey & FeedStateValues> = [];
  const failed: Array<FeedStateKey & FeedStateValues> = [];
  for (const outcome of deduped) {
    if (outcome.ok) {
      succeeded.push({
        region: outcome.region,
        name: outcome.name,
        lastFetchedAt: now,
        hash: outcome.hash ?? null,
        status: "active",
      });
    } else {
      failed.push({
        region: outcome.region,
        name: outcome.name,
        status: "failed",
      });
    }
  }
  for (const chunk of chunkItems(succeeded, FEED_STATE_BATCH_SIZE)) {
    await withTimeout((tx) =>
      upsertFeedStateBatch(tx, chunk, {
        lastFetchedAt: sql`excluded.last_fetched_at`,
        hash: sql`excluded.hash`,
        status: sql`excluded.status`,
      }),
    );
  }
  for (const chunk of chunkItems(failed, FEED_STATE_BATCH_SIZE)) {
    await withTimeout((tx) =>
      upsertFeedStateBatch(tx, chunk, {
        status: sql`excluded.status`,
      }),
    );
  }
}

/**
 * Mark the validation outcome. Success resets `consecutive_failures` to 0;
 * a failure increments the stored counter in the same statement, so
 * concurrent pipelines never lose a count.
 */
export async function recordValidateOutcome(outcome: ValidateOutcome): Promise<void> {
  const validationMessage = scrubSecretsOptional(outcome.message) ?? null;
  if (outcome.ok) {
    await withTimeout((tx) =>
      upsertFeedState(tx, {
        region: outcome.region,
        name: outcome.name,
        values: {
          validationStatus: "ok",
          validationMessage,
          consecutiveFailures: 0,
          status: "active",
        },
      }),
    );
    return;
  }
  await withTimeout((tx) =>
    upsertFeedState(tx, {
      region: outcome.region,
      name: outcome.name,
      values: {
        validationStatus: "error",
        validationMessage,
        status: "failed",
        consecutiveFailures: 1,
      },
      onConflict: { consecutiveFailures: sql`${feedState.consecutiveFailures} + 1` },
    }),
  );
}

/**
 * Batched equivalent of {@link recordValidateOutcome} in bounded multi-row
 * chunks. A feed with several archives has several outcomes, written as one row
 * with the result of recording them in order: after a success, the failures that
 * follow it are the new count; without one, they are atomically added.
 */
export async function recordValidateOutcomes(outcomes: readonly ValidateOutcome[]): Promise<void> {
  if (outcomes.length === 0) return;
  const feeds = new Map<string, { last: ValidateOutcome; failures: number; reset: boolean }>();
  for (const outcome of outcomes) {
    const earlier = feeds.get(feedKey(outcome));
    feeds.set(feedKey(outcome), {
      last: outcome,
      failures: outcome.ok ? 0 : (earlier?.failures ?? 0) + 1,
      reset: outcome.ok || earlier?.reset === true,
    });
  }
  const succeeded: Array<FeedStateKey & FeedStateValues> = [];
  const failed: Array<FeedStateKey & FeedStateValues> = [];
  for (const { last, failures, reset } of feeds.values()) {
    (reset ? succeeded : failed).push({
      region: last.region,
      name: last.name,
      validationStatus: last.ok ? "ok" : "error",
      validationMessage: scrubSecretsOptional(last.message) ?? null,
      status: last.ok ? "active" : "failed",
      consecutiveFailures: failures,
    });
  }
  for (const chunk of chunkItems(succeeded, FEED_STATE_BATCH_SIZE)) {
    await withTimeout((tx) =>
      upsertFeedStateBatch(tx, chunk, {
        validationStatus: sql`excluded.validation_status`,
        validationMessage: sql`excluded.validation_message`,
        consecutiveFailures: sql`excluded.consecutive_failures`,
        status: sql`excluded.status`,
      }),
    );
  }
  for (const chunk of chunkItems(failed, FEED_STATE_BATCH_SIZE)) {
    await withTimeout((tx) =>
      upsertFeedStateBatch(tx, chunk, {
        validationStatus: sql`excluded.validation_status`,
        validationMessage: sql`excluded.validation_message`,
        status: sql`excluded.status`,
        consecutiveFailures: sql`${feedState.consecutiveFailures} + excluded.consecutive_failures`,
      }),
    );
  }
}

interface FeedStateValues {
  lastFetchedAt?: Date | null;
  lastImportedAt?: Date | null;
  hash?: string | null;
  validationStatus?: string | null;
  validationMessage?: string | null;
  status?: string;
  consecutiveFailures?: number;
}

interface UpsertArgs {
  region: string;
  name: string;
  /** Written on a new row, and on an existing one unless `onConflict` replaces them. */
  values: FeedStateValues;
  onConflict?: { consecutiveFailures: SQL };
}

/** One statement keyed on `(region, name)`: inserts the row or updates the given columns. */
async function upsertFeedState(tx: FeedStateWriter, args: UpsertArgs): Promise<void> {
  await tx
    .insert(feedState)
    .values({ region: args.region, name: args.name, ...args.values })
    .onConflictDoUpdate({
      target: [feedState.region, feedState.name],
      set: { ...args.values, ...args.onConflict },
    });
}

/** One multi-row statement keyed on `(region, name)` for a deduplicated chunk. */
async function upsertFeedStateBatch(
  tx: FeedStateWriter,
  rows: Array<FeedStateKey & FeedStateValues>,
  set: Partial<Record<keyof FeedStateValues, SQL>>,
): Promise<void> {
  await tx
    .insert(feedState)
    .values(rows)
    .onConflictDoUpdate({
      target: [feedState.region, feedState.name],
      set,
    });
}

/**
 * Resolve a `FeedFileEntry` and an upstream source name into the
 * `(region, name)` primary key of the feed_state table. It stores `region` as
 * the country code (lowercased) and `name` as the
 * upstream-published source name (lowercased) so it lines up with how the
 * alert emitter logs and titles GitHub Issues.
 */
export function feedKeyForSource(
  feed: { country: string },
  sourceName: string,
  sourceRegion?: string,
): FeedStateKey {
  return {
    region: (sourceRegion ?? feed.country).toLowerCase(),
    name: sourceName.toLowerCase(),
  };
}

/** Whether one of the failures is that of `source`. */
export function sourceFailed(
  source: { id: string; region: string },
  failures: readonly FeedDownloadFailure[],
): boolean {
  const id = source.id.toLowerCase();
  return failures.some(
    (failure) => failure.region === source.region && failure.id.toLowerCase() === id,
  );
}

/** Advance import evidence only after the corresponding source manifest is live. */
export async function recordPromotedSource(source: {
  region: string;
  name: string;
}): Promise<void> {
  await withTimeout((tx) =>
    upsertFeedState(tx, {
      region: source.region.toLowerCase(),
      name: source.name.toLowerCase(),
      values: { lastImportedAt: new Date(), status: "active" },
    }),
  );
}

/**
 * Drop the rows of feeds the live dataset no longer holds: disabled, gone from
 * the catalog or outside the selected countries. Nothing refreshes them, so
 * they would be reported stale forever.
 */
export async function removeUnpromotedFeeds(
  promoted: ReadonlyArray<{ region: string; name: string }>,
): Promise<void> {
  if (promoted.length === 0) return;
  const keys = promoted.map(({ region, name }) => [region.toLowerCase(), name.toLowerCase()]);
  await withTimeout(async (tx) => {
    await tx.delete(feedState).where(sql`(${feedState.region}, ${feedState.name}) NOT IN ${keys}`);
  });
}

/**
 * Batched equivalent of {@link recordPromotedSource}. Normalizes `(region, name)`
 * to lowercase, deduplicates duplicate keys, and writes import timestamps in
 * bounded multi-row chunks.
 */
export async function recordPromotedSources(sources: readonly FeedStateKey[]): Promise<void> {
  if (sources.length === 0) return;
  const normalized = sources.map((source) => ({
    region: source.region.toLowerCase(),
    name: source.name.toLowerCase(),
  }));
  const deduped = deduplicateByFeedKey(normalized);
  const now = new Date();
  const rows: Array<FeedStateKey & FeedStateValues> = deduped.map((source) => ({
    region: source.region,
    name: source.name,
    lastImportedAt: now,
    status: "active",
  }));
  for (const chunk of chunkItems(rows, FEED_STATE_BATCH_SIZE)) {
    await withTimeout((tx) =>
      upsertFeedStateBatch(tx, chunk, {
        lastImportedAt: sql`excluded.last_imported_at`,
        status: sql`excluded.status`,
      }),
    );
  }
}
