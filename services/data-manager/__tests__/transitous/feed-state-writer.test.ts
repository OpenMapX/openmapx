import { is, SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Drizzle query builders are lazy thenables: nothing reaches the database until
 * the builder is awaited. The mock mirrors that, so `upserts` counts statements
 * that were actually *executed*, not merely constructed.
 */
const mocks = vi.hoisted(() => {
  const state = {
    acquire: (): Promise<void> => Promise.resolve(),
    commits: 0,
    deletes: [] as unknown[],
    upserts: [] as Array<{
      values: Record<string, unknown> | Array<Record<string, unknown>>;
      target: unknown;
      set: Record<string, unknown>;
    }>,
    /** Settles every executed query; swap to reject or stay pending. */
    gate: (): Promise<void> => Promise.resolve(),
    /** When set, `db.insert` throws before returning a builder. */
    insertThrows: undefined as Error | undefined,
  };

  const lazy = <T>(execute: () => T): PromiseLike<T> => ({
    // biome-ignore lint/suspicious/noThenProperty: mirrors Drizzle's lazy query builders.
    then: (onFulfilled, onRejected) => {
      const result = execute();
      return state
        .gate()
        .then(() => result)
        .then(onFulfilled, onRejected);
    },
  });

  return { state, lazy };
});

vi.mock("../../src/db/index.js", () => {
  const tx = {
    execute: async () => {},
    delete: () => ({
      where: (condition: unknown) =>
        mocks.lazy(() => {
          mocks.state.deletes.push(condition);
        }),
    }),
    insert: () => {
      if (mocks.state.insertThrows) throw mocks.state.insertThrows;
      return {
        values: (values: Record<string, unknown> | Array<Record<string, unknown>>) => ({
          onConflictDoUpdate: ({
            target,
            set,
          }: {
            target: unknown;
            set: Record<string, unknown>;
          }) =>
            mocks.lazy(() => {
              mocks.state.upserts.push({ values, target, set });
            }),
        }),
      };
    },
  };
  return {
    db: {
      async transaction(work: (transaction: typeof tx) => Promise<void>) {
        await mocks.state.acquire();
        await work(tx);
        mocks.state.commits++;
      },
    },
  };
});

import { feedState } from "@openmapx/db-schema";
import type { DataExecutionContext } from "../../src/jobs/execution/runtime.js";
import { withDataExecutionScope } from "../../src/jobs/execution/worker-scope.js";
import {
  FEED_STATE_BATCH_SIZE,
  recordFetchOutcome,
  recordFetchOutcomes,
  recordPromotedSource,
  recordPromotedSources,
  recordValidateOutcome,
  recordValidateOutcomes,
  removeUnpromotedFeeds,
} from "../../src/jobs/transitous/feed-state-writer.js";

const CIRCUIT_OPEN = "feed_state writes disabled (previous write failed)";

const state = mocks.state;

function resetState(): void {
  state.acquire = () => Promise.resolve();
  state.commits = 0;
  state.upserts.length = 0;
  state.deletes.length = 0;
  state.gate = () => Promise.resolve();
  state.insertThrows = undefined;
}

function pendingQuery() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function queryCount(): number {
  return state.upserts.length + state.deletes.length;
}

/** Let any queued microtasks (and thus any admitted queries) run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(resetState);

afterEach(() => {
  vi.useRealTimers();
});

describe("recordValidateOutcome", () => {
  it("scrubs validation failures before durable feed-state persistence", async () => {
    const message =
      "fetch https://feed-user:FEED-PASSWORD@example.org/archive?token=FEED-TOKEN failed";

    await recordValidateOutcome({ region: "de", name: "demo", ok: false, message });

    expect(state.upserts).toHaveLength(1);
    const values = state.upserts[0]?.values as Record<string, unknown>;
    expect(values.validationMessage).toBe("fetch https://example.org/archive failed");
    expect(state.upserts[0]?.set.validationMessage).toBe(
      "fetch https://example.org/archive failed",
    );
    expect(JSON.stringify(state.upserts.map((u) => u.values))).not.toMatch(
      /FEED-PASSWORD|FEED-TOKEN|feed-user/,
    );
    expect(message).toContain("FEED-TOKEN");
  });

  it("starts a new row at 1 and increments an existing row's counter in the database", async () => {
    await recordValidateOutcome({ region: "de", name: "demo", ok: false, message: "bad" });

    const upsert = state.upserts[0];
    expect(upsert?.target).toEqual([feedState.region, feedState.name]);
    expect(upsert?.values).toEqual({
      region: "de",
      name: "demo",
      validationStatus: "error",
      validationMessage: "bad",
      status: "failed",
      consecutiveFailures: 1,
    });
    expect(upsert?.set).toMatchObject({
      validationStatus: "error",
      validationMessage: "bad",
      status: "failed",
    });
    expect(is(upsert?.set.consecutiveFailures, SQL)).toBe(true);
  });

  it("resets the failure counter on a successful validation", async () => {
    await recordValidateOutcome({ region: "de", name: "demo", ok: true });

    expect(state.upserts[0]?.set).toEqual({
      validationStatus: "ok",
      validationMessage: null,
      consecutiveFailures: 0,
      status: "active",
    });
  });
});

describe("closed-circuit persistence", () => {
  it("upserts the fetch result for a successful fetch", async () => {
    await recordFetchOutcome({ region: "de", name: "demo", ok: true, hash: "abc" });

    expect(state.upserts[0]?.values).toEqual({
      region: "de",
      name: "demo",
      lastFetchedAt: expect.any(Date),
      hash: "abc",
      status: "active",
    });
  });

  it("records a failed fetch without touching lastFetchedAt", async () => {
    await recordFetchOutcome({ region: "de", name: "demo", ok: false });

    expect(state.upserts[0]?.set).toEqual({ status: "failed" });
  });

  it("normalizes region and name when recording a promoted source", async () => {
    await recordPromotedSource({ region: "DE", name: "Demo" });

    expect(state.upserts[0]?.values).toEqual({
      region: "de",
      name: "demo",
      lastImportedAt: expect.any(Date),
      status: "active",
    });
  });
});

describe("removeUnpromotedFeeds", () => {
  it("deletes every feed outside the promoted set", async () => {
    await removeUnpromotedFeeds([
      { region: "DE", name: "Demo" },
      { region: "us-ca", name: "bart" },
    ]);

    expect(state.deletes).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(state.deletes[0] as SQL)).toMatchObject({
      sql: '("data_manager"."feed_state"."region", "data_manager"."feed_state"."name") NOT IN (($1, $2), ($3, $4))',
      params: ["de", "demo", "us-ca", "bart"],
    });
  });

  it("deletes nothing when the promoted set is empty", async () => {
    await removeUnpromotedFeeds([]);

    expect(state.deletes).toEqual([]);
  });
});

const branches: Array<[string, () => Promise<void>]> = [
  ["fetch success", () => recordFetchOutcome({ region: "de", name: "demo", ok: true, hash: "h" })],
  ["fetch failure", () => recordFetchOutcome({ region: "de", name: "demo", ok: false })],
  ["validation success", () => recordValidateOutcome({ region: "de", name: "demo", ok: true })],
  [
    "validation failure",
    () => recordValidateOutcome({ region: "de", name: "demo", ok: false, message: "bad" }),
  ],
  ["promotion", () => recordPromotedSource({ region: "de", name: "demo" })],
  ["removal", () => removeUnpromotedFeeds([{ region: "de", name: "demo" }])],
];

describe("circuit breaker admission", () => {
  let run: DataExecutionContext;
  beforeEach(() => {
    run = {} as DataExecutionContext;
  });
  const inRun = <T>(call: () => Promise<T>): Promise<T> => withDataExecutionScope(run, call);

  async function openCircuit(): Promise<void> {
    state.gate = () => Promise.reject(new Error("connection refused"));
    await expect(
      inRun(() => recordFetchOutcome({ region: "de", name: "opener", ok: true })),
    ).rejects.toThrow("connection refused");
    // The failed attempt did execute its statement; later calls must add nothing.
    expect(queryCount()).toBe(1);
    resetState();
  }

  it.each(branches)("%s starts no query once the circuit is open", async (_label, call) => {
    await openCircuit();

    await expect(inRun(call)).rejects.toThrow(CIRCUIT_OPEN);
    await settle();

    expect(queryCount()).toBe(0);
  });

  it("starts no queries for a bounded burst of later calls", async () => {
    await openCircuit();

    const results = await Promise.allSettled(
      branches
        .flatMap((branch) => Array.from({ length: 10 }, () => branch))
        .map(([, call]) => inRun(call)),
    );
    await settle();

    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(results.every((r) => r.status === "rejected" && r.reason.message === CIRCUIT_OPEN)).toBe(
      true,
    );
    expect(queryCount()).toBe(0);
  });

  it("admits the writes of the next run", async () => {
    await openCircuit();

    run = {} as DataExecutionContext;
    await inRun(() => recordFetchOutcome({ region: "de", name: "demo", ok: true }));

    expect(state.upserts).toHaveLength(1);
  });

  it("opens the circuit when query setup throws synchronously", async () => {
    state.insertThrows = new Error("pool exhausted");
    const write = () => recordFetchOutcome({ region: "de", name: "demo", ok: true });
    await expect(inRun(write)).rejects.toThrow("pool exhausted");

    state.insertThrows = undefined;
    await expect(inRun(write)).rejects.toThrow(CIRCUIT_OPEN);
    await settle();

    expect(queryCount()).toBe(0);
  });

  it("never issues a stale delete when a connection arrives after timeout", async () => {
    vi.useFakeTimers();
    const connection = pendingQuery();
    state.acquire = () => connection.promise;
    const removal = expect(
      inRun(() => removeUnpromotedFeeds([{ region: "de", name: "old" }])),
    ).rejects.toThrow("timed out");
    await Promise.all([removal, vi.advanceTimersByTimeAsync(800)]);
    state.acquire = () => Promise.resolve();
    run = {} as DataExecutionContext;
    await inRun(() => recordPromotedSources([{ region: "de", name: "new" }]));
    connection.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.deletes).toEqual([]);
    expect(state.commits).toBe(1);
  });

  it.each(branches)("rolls back a late %s even after a new run succeeds", async (_label, call) => {
    vi.useFakeTimers();
    const pending = pendingQuery();
    state.gate = () => pending.promise;
    const timeout = expect(inRun(call)).rejects.toThrow("timed out");
    await Promise.all([timeout, vi.advanceTimersByTimeAsync(800)]);
    expect(queryCount()).toBe(1);

    state.gate = () => Promise.resolve();
    run = {} as DataExecutionContext;
    await inRun(() => recordPromotedSources([{ region: "de", name: "new" }]));
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.commits).toBe(1);
  });

  it("times out after 800ms, admits nothing later, and absorbs the late rejection", async () => {
    vi.useFakeTimers();
    let rejectFirst: (reason: Error) => void = () => {};
    state.gate = () =>
      new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });

    // Handler attached before timers advance so the rejection is never unhandled.
    const first = inRun(() => recordFetchOutcome({ region: "de", name: "demo", ok: true })).then(
      () => undefined,
      (err: Error) => err,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(queryCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(799);
    expect(queryCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await first)?.message).toBe("feed_state write timed out after 800ms");

    const later = await Promise.allSettled(branches.map(([, call]) => inRun(call)));
    await vi.advanceTimersByTimeAsync(0);
    expect(later.every((r) => r.status === "rejected" && r.reason.message === CIRCUIT_OPEN)).toBe(
      true,
    );
    expect(queryCount()).toBe(1);

    // The transaction can still reject after the caller has timed out.
    rejectFirst(new Error("late connection failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queryCount()).toBe(1);
  });
});

describe("batched feed_state persistence", () => {
  it("is a no-op with zero queries for empty batches", async () => {
    await recordFetchOutcomes([]);
    await recordValidateOutcomes([]);
    await recordPromotedSources([]);
    expect(queryCount()).toBe(0);
  });

  it("chunks large batches at FEED_STATE_BATCH_SIZE and keeps every chunk below Postgres bind limits", async () => {
    const total = FEED_STATE_BATCH_SIZE * 2 + 125;
    const outcomes = Array.from({ length: total }, (_, index) => ({
      region: "de",
      name: `feed-${index}`,
      ok: true,
      hash: `h-${index}`,
    }));

    await recordFetchOutcomes(outcomes);

    expect(state.upserts).toHaveLength(3);
    const chunkLengths = state.upserts.map((u) => (Array.isArray(u.values) ? u.values.length : 1));
    expect(chunkLengths).toEqual([FEED_STATE_BATCH_SIZE, FEED_STATE_BATCH_SIZE, 125]);
    for (const upsert of state.upserts) {
      expect(upsert.target).toEqual([feedState.region, feedState.name]);
      const rows = upsert.values as Array<Record<string, unknown>>;
      const totalParams = rows.reduce((sum, row) => sum + Object.keys(row).length, 0);
      expect(totalParams).toBeLessThan(65_535);
      expect(Object.keys(upsert.set).sort()).toEqual(["hash", "lastFetchedAt", "status"]);
    }
  });

  it("deduplicates duplicate (region, name) keys keeping the last entry and splits ok/failed writes", async () => {
    await recordFetchOutcomes([
      { region: "de", name: "vbb", ok: true, hash: "first" },
      { region: "de", name: "bvg", ok: true, hash: "only" },
      { region: "de", name: "vbb", ok: false },
      { region: "fr", name: "sncf", ok: false },
      { region: "fr", name: "sncf", ok: true, hash: "recovered" },
    ]);

    expect(state.upserts).toHaveLength(2);
    const okRows = state.upserts[0]?.values as Array<Record<string, unknown>>;
    const failedRows = state.upserts[1]?.values as Array<Record<string, unknown>>;

    expect(okRows).toEqual([
      {
        region: "de",
        name: "bvg",
        lastFetchedAt: expect.any(Date),
        hash: "only",
        status: "active",
      },
      {
        region: "fr",
        name: "sncf",
        lastFetchedAt: expect.any(Date),
        hash: "recovered",
        status: "active",
      },
    ]);
    // Failed rows must only touch status (never lastFetchedAt or hash).
    expect(failedRows).toEqual([{ region: "de", name: "vbb", status: "failed" }]);
    expect(Object.keys(state.upserts[1]?.set ?? {})).toEqual(["status"]);
  });

  it("scrubs secrets, deduplicates keys, and preserves failure counter semantics in batched validation writes", async () => {
    await recordValidateOutcomes([
      { region: "de", name: "vbb", ok: false, message: "missing feed_info.txt" },
      {
        region: "de",
        name: "vbb",
        ok: false,
        message: "https://user:secret-pass@example.org/gtfs?token=secret-tok failed",
      },
      { region: "de", name: "bvg", ok: true },
    ]);

    expect(state.upserts).toHaveLength(2);
    const okUpsert = state.upserts[0];
    const failUpsert = state.upserts[1];
    expect(okUpsert?.values).toEqual([
      {
        region: "de",
        name: "bvg",
        validationStatus: "ok",
        validationMessage: null,
        consecutiveFailures: 0,
        status: "active",
      },
    ]);
    expect(failUpsert?.values).toEqual([
      {
        region: "de",
        name: "vbb",
        validationStatus: "error",
        validationMessage: "https://example.org/gtfs failed",
        status: "failed",
        consecutiveFailures: 2,
      },
    ]);
    expect(is(failUpsert?.set.consecutiveFailures, SQL)).toBe(true);
    expect(JSON.stringify(state.upserts.map((u) => u.values))).not.toMatch(
      /secret-pass|secret-tok/,
    );
  });

  it("counts repeated outcomes of a feed as if they were written one after the other", async () => {
    const outcomes = (name: string, results: boolean[]) =>
      results.map((ok) => ({ region: "de", name, ok }));
    await recordValidateOutcomes([
      ...outcomes("ok-then-failed", [false, true, false]),
      ...outcomes("failed-twice", [false, false]),
      ...outcomes("failed-then-ok", [false, true]),
    ]);

    // One row per feed, so a failing statement cannot leave a feed half recorded.
    const written = state.upserts.map(({ values, set }) => ({
      rows: (values as Array<Record<string, unknown>>).map((row) => [
        row.name,
        row.status,
        row.consecutiveFailures,
      ]),
      count: new PgDialect().sqlToQuery(set.consecutiveFailures as SQL).sql,
    }));
    expect(written).toEqual([
      {
        rows: [
          ["ok-then-failed", "failed", 1],
          ["failed-then-ok", "active", 0],
        ],
        count: "excluded.consecutive_failures",
      },
      {
        rows: [["failed-twice", "failed", 2]],
        count: expect.stringMatching(/"consecutive_failures" \+ excluded\.consecutive_failures$/),
      },
    ]);
  });

  it("normalizes case and deduplicates promoted sources before batching", async () => {
    await recordPromotedSources([
      { region: "DE", name: "VBB" },
      { region: "de", name: "vbb" },
      { region: "CH", name: "SBB" },
    ]);

    expect(state.upserts).toHaveLength(1);
    expect(state.upserts[0]?.values).toEqual([
      { region: "de", name: "vbb", lastImportedAt: expect.any(Date), status: "active" },
      { region: "ch", name: "sbb", lastImportedAt: expect.any(Date), status: "active" },
    ]);
    expect(Object.keys(state.upserts[0]?.set ?? {}).sort()).toEqual(["lastImportedAt", "status"]);
  });

  it("aborts remaining chunks and trips the circuit breaker on a mid-batch database error", async () => {
    const run = {} as DataExecutionContext;
    const inRun = <T>(call: () => Promise<T>): Promise<T> => withDataExecutionScope(run, call);
    let calls = 0;
    state.gate = () => {
      calls++;
      if (calls === 2) return Promise.reject(new Error("connection dropped mid-batch"));
      return Promise.resolve();
    };
    const outcomes = Array.from({ length: FEED_STATE_BATCH_SIZE * 3 }, (_, index) => ({
      region: "de",
      name: `feed-${index}`,
      ok: true,
    }));

    await expect(inRun(() => recordFetchOutcomes(outcomes))).rejects.toThrow(
      "connection dropped mid-batch",
    );
    // Chunk 1 succeeded, chunk 2 failed, chunk 3 must never run.
    expect(queryCount()).toBe(2);

    state.gate = () => Promise.resolve();
    await expect(
      inRun(() => recordFetchOutcomes([{ region: "de", name: "next", ok: true }])),
    ).rejects.toThrow(CIRCUIT_OPEN);
    await expect(
      inRun(() => recordValidateOutcomes([{ region: "de", name: "next", ok: true }])),
    ).rejects.toThrow(CIRCUIT_OPEN);
    await expect(
      inRun(() => recordPromotedSources([{ region: "de", name: "next" }])),
    ).rejects.toThrow(CIRCUIT_OPEN);
    expect(queryCount()).toBe(2);
  });
});
