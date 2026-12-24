import { opsBusyHolderMessage } from "@openmapx/core/ops";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { processLogger } from "../../process-logger";
import { AdminJobFailure, JobObservationPending } from "../admin-job-failure";
import { claimAdminJob, jobOwnership } from "../admin-job-state";
import { jobEventBus } from "../job-events";

const store = vi.hoisted(() => ({
  writes: [] as Array<{ values: Record<string, unknown>; where: unknown }>,
  accept: true,
  status: "running",
  rows: [] as unknown[],
  txRow: undefined as
    | { status: string; type: string; result: unknown; protocol: Record<string, unknown> }
    | undefined,
  selectError: undefined as Error | undefined,
  updateError: undefined as Error | undefined,
  selects: 0,
  opsClient: undefined as unknown,
  logInserts: [] as Array<{ params: unknown[] }>,
}));
vi.mock("../../db", () => {
  const makeTx = () => ({
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: unknown) => {
          if (store.updateError) {
            const failed = Promise.reject(store.updateError);
            failed.catch(() => undefined);
            return Object.assign(failed, { returning: () => failed });
          }
          store.writes.push({ values, where });
          if (store.txRow && store.accept) {
            if (
              "result" in values &&
              values.result !== undefined &&
              typeof values.result === "object" &&
              values.result !== null &&
              !("queryChunks" in values.result)
            )
              store.txRow.result = structuredClone(values.result);
            if (
              "protocol" in values &&
              values.protocol &&
              typeof values.protocol === "object" &&
              !("queryChunks" in values.protocol)
            )
              store.txRow.protocol = structuredClone(values.protocol as Record<string, unknown>);
          }
          const result = store.accept
            ? [
                {
                  id: "1d2b29cd-23de-4b19-8c32-86c196833b79",
                  status: store.status,
                  ...(store.txRow
                    ? {
                        result: structuredClone(store.txRow.result),
                        protocol: structuredClone(store.txRow.protocol),
                      }
                    : {}),
                },
              ]
            : [];
          return Object.assign(Promise.resolve(result), { returning: async () => result });
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => (store.txRow ? [structuredClone(store.txRow)] : []),
          limit: async () => store.rows,
          orderBy: () => ({
            limit: async () => {
              store.selects += 1;
              if (store.selectError) throw store.selectError;
              return store.rows;
            },
          }),
        }),
      }),
    }),
  });
  return {
    db: {
      ...makeTx(),
      execute: async (query: SQL) => {
        const compiled = new PgDialect().sqlToQuery(query);
        store.logInserts.push({ params: compiled.params });
        return [{ owned: true, seq: store.logInserts.length }];
      },
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    },
  };
});
const { jobRunner } = await import("../job-runner");
const jobId = "1d2b29cd-23de-4b19-8c32-86c196833b79";
const execution = { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 4 };
const run = (type: string, result: Record<string, unknown> = {}) =>
  (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
    jobId,
    type,
    {},
    result,
    { execution },
    new AbortController().signal,
  );
beforeEach(() => {
  store.writes.length = 0;
  store.accept = true;
  store.status = "running";
  store.rows = [];
  store.txRow = undefined;
  store.selectError = undefined;
  store.updateError = undefined;
  store.selects = 0;
  store.opsClient = undefined;
  store.logInserts.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const runner = jobRunner as unknown as { pumpStopped: boolean };
  jobRunner.stopPumping();
  runner.pumpStopped = false;
});

/** The JSON a query binds as its first parameter. */
function firstJsonParam(query: { params: unknown[] }) {
  const [param] = query.params;
  assert(typeof param === "string", "the query binds no JSON first parameter");
  return JSON.parse(param);
}

it("merges AdminJobFailure evidence into DB/SSE without publishing the runner's protocol", async () => {
  const result = {
    serviceBatch: {
      outcome: "partial",
      completedServiceIds: ["tileserver"],
      failedServiceIds: ["valhalla"],
      skippedServiceIds: [],
    },
  };
  const events: unknown[] = [];
  const unsubscribe = jobEventBus.subscribe(jobId, ({ event }) => events.push(event));
  jobRunner.register("data.operation.run", async () => {
    throw new AdminJobFailure("Build failed", await Promise.resolve(result));
  });
  await run("data.operation.run", { phase: "build" });
  unsubscribe();
  expect(store.writes.at(-1)?.values).toMatchObject({
    status: "failed",
  });
  const patch = new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL);
  expect(firstJsonParam(patch)).toEqual({ phase: "build", ...result });
  // Only the handler's own state is merged into the protocol; the claim stays.
  const own = new PgDialect().sqlToQuery(store.writes.at(-1)?.values.protocol as SQL);
  expect(own.sql).toContain("'handler'");
  expect(JSON.stringify(own.params)).not.toContain(execution.owner);
  expect(patch.sql).toContain("- 'observation'");
  expect(events.at(-1)).toMatchObject({
    type: "status",
    status: "failed",
    result: { phase: "build", ...result },
  });
  expect(JSON.stringify(events)).not.toContain(execution.owner);
});

it("publishes unknown observation without a terminal event and retains the original identity", async () => {
  const identity = {
    kind: "system.diagnostics" as const,
    operationKey: "opk1_abcdefghijklmnop",
    operationId: "job1_abcdefghijklmnop",
  };
  jobRunner.register("data.operation.run", async () => {
    throw new JobObservationPending("transport");
  });
  const events: Array<{ status?: string }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  await run("data.operation.run", { receipt: identity });
  stop();
  const patch = new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL);
  expect(firstJsonParam(patch)).toMatchObject({
    observation: { state: "unknown", reason: "transport", nextCheckAt: expect.any(String) },
  });
  expect(patch.sql).toContain("coalesce(");
  expect(
    events.some((event) => ["succeeded", "failed", "cancelled"].includes(event.status ?? "")),
  ).toBe(false);
});

it("does not announce an old owner's completion when PostgreSQL rejects its CAS", async () => {
  store.accept = false;
  jobRunner.register("data.operation.run", async () => ({ completed: true }));
  const events: Array<{ status?: string }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  await run("data.operation.run");
  stop();
  expect(events.some((event) => event.status === "succeeded")).toBe(false);
  const patches = store.writes.map((write) =>
    firstJsonParam(new PgDialect().sqlToQuery(write.values.result as SQL)),
  );
  // The late completion is kept as the handler's own state, not in the result.
  const own = store.writes.map((write) =>
    firstJsonParam(new PgDialect().sqlToQuery(write.values.protocol as SQL)),
  );
  expect(own.find((patch) => patch._settled)).toEqual({
    _settled: { status: "succeeded", result: { completed: true } },
  });
  expect(patches.at(-1)).toMatchObject({
    observation: { state: "unknown", reason: "transport" },
  });
  for (const write of store.writes) {
    const query = new PgDialect().sqlToQuery(write.where as SQL);
    expect(query.sql).toContain("->'execution'");
    expect(query.params).toContain(JSON.stringify(execution));
    expect(query.params).toContain(jobId);
  }
  expect(new PgDialect().sqlToQuery(store.writes.at(-1)?.where as SQL).params).toContain(
    "cancel_pending",
  );
});

it("rejects stale checkpoint writes before another child can be admitted", async () => {
  store.accept = false;
  const effect = vi.fn();
  jobRunner.register("data.operation.run", async (ctx) => {
    await ctx.checkpoint({ execution: { owner: "forged", version: 999 }, prepared: true });
    effect();
    return {};
  });
  await run("data.operation.run");
  expect(effect).not.toHaveBeenCalled();
  // A handler's checkpoint writes its result and its own state; the claim is the runner's.
  const own = new PgDialect().sqlToQuery(store.writes[0]?.values.protocol as SQL);
  expect(own.sql).toContain("'handler'");
  expect(JSON.stringify(own.params)).not.toContain("forged");
  expect(store.writes[0]?.values.result).toEqual({
    execution: { owner: "forged", version: 999 },
    prepared: true,
  });
  expect(new PgDialect().sqlToQuery(store.writes[0]?.where as SQL).params).toContain(
    JSON.stringify(execution),
  );
});

it("changes owner and version together while retaining the complete result in PostgreSQL", async () => {
  await claimAdminJob({ id: jobId, status: "running", protocol: { execution } });
  const write = store.writes[0];
  if (!write) throw new Error("Missing claim");
  expect(write.values.result).toBeUndefined();
  const assignment = new PgDialect().sqlToQuery(write.values.protocol as SQL);
  const next = firstJsonParam(assignment).execution;
  expect(next.owner).not.toBe(execution.owner);
  expect(next.version).toBe(5);
  expect(assignment.sql).toContain("||");
  const where = new PgDialect().sqlToQuery(jobOwnership(jobId, execution) as SQL);
  expect(where.params).toEqual([jobId, "running", JSON.stringify(execution)]);
  await expect(jobRunner.reconcile({ limit: 33 })).rejects.toThrow("Invalid reconciliation limit");
});

it("refuses a child reservation that does not carry its operations", async () => {
  const key = "opk1_abcdefghijklmnop";
  const effect = vi.fn();
  jobRunner.register("data.operation.run", async (ctx) => {
    await ctx.checkpoint(
      { _parentExecution: { operationKey: "opk1_parentidentity1234" } },
      undefined,
      key,
    );
    effect();
    return {};
  });
  await run("data.operation.run");
  expect(effect).not.toHaveBeenCalled();
});

it("a job keeps running while the database is briefly away", async () => {
  vi.useFakeTimers();
  const warned = vi.spyOn(processLogger, "warn").mockImplementation(() => undefined);
  let signal: AbortSignal | undefined;
  let finish: () => void = () => {};
  jobRunner.register("data.operation.run", async (ctx) => {
    signal = ctx.signal;
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { done: true };
  });
  const runner = jobRunner as unknown as { launchJob(row: object): Promise<void> };
  const running = runner.launchJob({
    id: jobId,
    type: "data.operation.run",
    payload: {},
    result: {},
    protocol: { execution },
    createdByUserId: null,
  });
  await vi.advanceTimersByTimeAsync(9_000);
  store.updateError = new Error("connection terminated");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(warned).toHaveBeenCalled();
  expect(signal?.aborted).toBe(false);

  store.updateError = undefined;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(signal?.aborted).toBe(false);
  finish();
  await running;
  expect(store.writes.some(({ values }) => values.status === "succeeded")).toBe(true);
});

it("a database error at pump time backs off and does not exit the process", async () => {
  vi.useFakeTimers();
  const logged = vi.spyOn(processLogger, "error").mockImplementation(() => undefined);
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  const runner = jobRunner as unknown as {
    pump(): Promise<void>;
    schedulePump(delayMs?: number): void;
  };
  try {
    store.selectError = new Error("connection terminated");
    await expect(runner.pump()).resolves.toBeUndefined();
    expect(store.selects).toBe(1);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    const delays: number[] = [];
    const schedule = vi.spyOn(globalThis, "setTimeout");
    for (let retry = 0; retry < 8; retry += 1) {
      await vi.advanceTimersToNextTimerAsync();
      expect(vi.getTimerCount()).toBe(1);
    }
    for (const call of schedule.mock.calls) delays.push(Number(call[1]));
    expect(store.selects).toBe(9);
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);

    store.selectError = undefined;
    await vi.advanceTimersToNextTimerAsync();
    expect(vi.getTimerCount()).toBe(0);
    const recovered = store.selects;
    store.selectError = new Error("connection terminated");
    await runner.pump();
    await vi.advanceTimersByTimeAsync(999);
    expect(store.selects).toBe(recovered + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.selects).toBe(recovered + 2);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});

it("keeps one pump pending and drops it on shutdown", async () => {
  vi.useFakeTimers();
  vi.spyOn(processLogger, "error").mockImplementation(() => undefined);
  const runner = jobRunner as unknown as {
    pump(): Promise<void>;
    schedulePump(delayMs?: number): void;
  };
  store.selectError = new Error("connection terminated");
  await runner.pump();
  for (let request = 0; request < 5; request += 1) runner.schedulePump();
  expect(vi.getTimerCount()).toBe(1);

  await vi.advanceTimersByTimeAsync(0);
  const afterImmediate = store.selects;
  expect(afterImmediate).toBe(2);
  expect(vi.getTimerCount()).toBe(1);

  jobRunner.stopPumping();
  expect(vi.getTimerCount()).toBe(0);
  runner.schedulePump();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.selects).toBe(afterImmediate);
});

it("does not let JobOwnershipLost escape executeJob when settle loses ownership", async () => {
  const operationKey = "opk1_settleOwnerLost0001";
  const operationId = "job1_settleOwnerLost0001";
  const fingerprint = "b".repeat(64);
  const deadlineAt = Date.now() + 60_000;
  const initialProtocol = {
    execution,
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [operationKey]: {
          kind: "system.diagnostics",
          operationKey,
          operationId,
          fingerprint,
          deadlineAt,
          phase: "observing",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  };
  // Setting txRow to undefined simulates losing ownership on the checkpoint row lock.
  store.txRow = undefined;
  store.opsClient = {
    execute: vi.fn(),
    lookup: vi.fn(),
    cancel: vi.fn(),
    events: vi.fn().mockResolvedValue({
      version: 1,
      operationId,
      nextCursor: 0,
      terminal: true,
      truncated: false,
      events: [],
    }),
    status: vi.fn().mockResolvedValue({
      version: 1,
      operationId,
      operationKey,
      kind: "system.diagnostics",
      resourceId: "system",
      state: "succeeded",
      admittedAt: "2026-08-25T00:00:00.000Z",
      submittedAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:01.000Z",
      fingerprint,
      deadlineAt,
      result: { ok: true, checks: [] },
    }),
  };
  jobRunner.register("data.operation.run", async () => {
    throw new AdminJobFailure("Enable failed", { failedStep: "start" });
  });
  await expect(
    (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "data.operation.run",
      { id: "demo-ext" },
      {},
      structuredClone(initialProtocol),
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();
});

it("records busy observation holder detail and logs once per distinct holder across polls", async () => {
  const leaseA = {
    target: "data-manager",
    executor: "data-manager",
    operationKey: `opk1_${"a".repeat(24)}`,
    ownerKind: "notable-places-build",
    state: "held",
  };
  const holderA = opsBusyHolderMessage(leaseA);
  const leaseB = {
    target: "data-manager",
    executor: "data-manager",
    operationKey: `opk1_${"b".repeat(24)}`,
    ownerKind: "tiles-import",
    state: "held",
  };
  const holderB = opsBusyHolderMessage(leaseB);
  let currentHolder = holderA;
  jobRunner.register("data.operation.run", async () => {
    throw new JobObservationPending("busy", currentHolder);
  });

  // First poll with holderA: records observation detail and logs once.
  await run("data.operation.run", {});
  const firstResultPatch = firstJsonParam(
    new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL),
  );
  const firstProtocolPatch = new PgDialect().sqlToQuery(
    store.writes.at(-1)?.values.protocol as SQL,
  );
  const firstHandler = JSON.parse(firstProtocolPatch.params[0] as string) as Record<
    string,
    unknown
  >;
  expect(firstResultPatch).toMatchObject({
    observation: { state: "unknown", reason: "busy", detail: holderA, heldBy: leaseA },
  });
  expect(store.logInserts).toHaveLength(1);
  expect(JSON.stringify(store.logInserts[0]?.params)).toContain(holderA);

  // Second poll with the same holderA: updates observation, does NOT log again.
  await run("data.operation.run", { ...firstResultPatch, ...firstHandler });
  const secondResultPatch = firstJsonParam(
    new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL),
  );
  const secondProtocolPatch = new PgDialect().sqlToQuery(
    store.writes.at(-1)?.values.protocol as SQL,
  );
  const secondHandler = JSON.parse(secondProtocolPatch.params[0] as string) as Record<
    string,
    unknown
  >;
  expect(secondResultPatch).toMatchObject({
    observation: { state: "unknown", reason: "busy", detail: holderA, heldBy: leaseA },
  });
  expect(store.logInserts).toHaveLength(1);

  // Third poll with a different holderB: records holderB and logs one new line.
  currentHolder = holderB;
  await run("data.operation.run", { ...secondResultPatch, ...secondHandler });
  const thirdResultPatch = firstJsonParam(
    new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL),
  );
  expect(thirdResultPatch).toMatchObject({
    observation: { state: "unknown", reason: "busy", detail: holderB, heldBy: leaseB },
  });
  expect(store.logInserts).toHaveLength(2);
  expect(JSON.stringify(store.logInserts[1]?.params)).toContain(holderB);
});
