import {
  createControlRootOperationKey,
  OpsClientError,
  opsBusyHolderMessage,
} from "@openmapx/core/ops";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { processLogger } from "../../process-logger";
import { AdminJobFailure } from "../admin-job-failure";
import { resumeAdminJobObservation } from "../admin-job-ops";
import { readProjection } from "../admin-job-projection";
import { claimAdminJob, hasUnsettledManagedOperation, jobOwnership } from "../admin-job-state";
import { coordinatorLifecycleOperationKey } from "../coordinator-lifecycle";
import { jobEventBus } from "../job-events";
import { OpsObservationPending } from "../ops-client";

const store = vi.hoisted(() => ({
  writes: [] as Array<{ values: Record<string, unknown>; where: unknown }>,
  accept: true,
  status: "running",
  rows: [] as unknown[],
  txRow: undefined as
    | { status: string; type: string; result: unknown; protocol: Record<string, unknown> }
    | undefined,
  selectError: undefined as Error | undefined,
  selects: 0,
  opsClient: undefined as unknown,
  logInserts: [] as Array<{ params: unknown[] }>,
}));
vi.mock("../ops-client", async (importActual) => {
  const actual = await importActual<typeof import("../ops-client")>();
  return {
    ...actual,
    createApiOpsClient: (...args: Parameters<typeof actual.createApiOpsClient>) =>
      (store.opsClient as ReturnType<typeof actual.createApiOpsClient> | undefined) ??
      actual.createApiOpsClient(...args),
  };
});
vi.mock("../../db", () => {
  const makeTx = () => ({
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: unknown) => {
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
  jobRunner.register("integration.reload", async () => {
    throw new AdminJobFailure("Build failed", await Promise.resolve(result));
  });
  await run("integration.reload", { phase: "build" });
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
    kind: "service.build" as const,
    operationKey: "opk1_abcdefghijklmnop",
    operationId: "job1_abcdefghijklmnop",
  };
  jobRunner.register("service.batch.run", async () => {
    throw new OpsObservationPending(identity, "transport");
  });
  const events: Array<{ status?: string }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  await run("service.batch.run", { receipt: identity });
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
  jobRunner.register("service.batch.run", async () => ({ completed: true }));
  const events: Array<{ status?: string }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  await run("service.batch.run");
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
  jobRunner.register("integration.reload", async (ctx) => {
    await ctx.checkpoint({ execution: { owner: "forged", version: 999 }, prepared: true });
    effect();
    return {};
  });
  await run("integration.reload");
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
  jobRunner.register("integration.reload", async (ctx) => {
    await ctx.checkpoint(
      { _parentExecution: { operationKey: "opk1_parentidentity1234" } },
      undefined,
      key,
    );
    effect();
    return {};
  });
  await run("integration.reload");
  expect(effect).not.toHaveBeenCalled();
});

it.each(["release.clear", "service.image.pull", "backup.prune", "compose.render"] as const)(
  "resumes %s through its registered checked handler instead of finalizing one retained leaf",
  async (type) => {
    const handler = vi.fn(async (ctx) => {
      expect(ctx.observationOnly).toBe(false);
      return { operation: type, completed: true };
    });
    jobRunner.register(type, handler);
    store.rows = [{ id: jobId, status: "running", result: {}, protocol: { execution } }];
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      type,
      {
        _maintenanceRequest: {
          actorId: "admin-a",
          key: "retained-maintenance-key-0001",
          digest: "a".repeat(64),
        },
      },
      {},
      { execution },
      new AbortController().signal,
      true,
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.writes.at(-1)?.values).toMatchObject({ status: "succeeded" });
  },
);

it.each([false, true])(
  "reruns the handler of a reclaimed queued job that carries a configuration candidate (%s)",
  async (carried) => {
    const handler = vi.fn(async () => ({ continued: true }));
    jobRunner.register("service.batch.run", handler);
    const protocol = {
      execution,
      ...(carried
        ? {
            candidate: {
              phase: "rows_saved",
              operationKey: coordinatorLifecycleOperationKey(jobId, 0),
            },
          }
        : {}),
    };
    store.rows = [{ id: jobId, status: "running", result: {}, protocol }];
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "service.batch.run",
      { action: "start", serviceIds: ["data-manager"] },
      {},
      protocol,
      new AbortController().signal,
      true,
    );
    expect(handler).toHaveBeenCalledTimes(carried ? 1 : 0);
  },
);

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

it("settles a failed job whose non-terminal operation-ID entry reaches terminal status during settle", async () => {
  const operationKey = "opk1_settleOpIdTest00001";
  const operationId = "job1_settleOpIdTest00001";
  const fingerprint = "a".repeat(64);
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
  store.txRow = {
    status: "running",
    type: "extension.enable",
    result: {},
    protocol: structuredClone(initialProtocol),
  };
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
  const events: Array<{ type: string; status?: string; result?: Record<string, unknown> | null }> =
    [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  jobRunner.register("extension.enable", async () => {
    throw new AdminJobFailure("Enable failed after diagnostics", {
      failedStep: "start",
      rollback: { outcome: "completed" },
    });
  });
  try {
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "extension.enable",
      { id: "demo-ext" },
      {},
      structuredClone(initialProtocol),
      new AbortController().signal,
    );
  } finally {
    stop();
  }
  expect(store.writes.at(-1)?.values).toMatchObject({
    status: "failed",
    error: "Enable failed after diagnostics",
  });
  expect(events.at(-1)).toMatchObject({
    type: "status",
    status: "failed",
    result: { failedStep: "start", rollback: { outcome: "completed" } },
  });
});

it("closes an expired never-admitted entry and settles a failed job without recovery_required", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
  const expiredDeadline = Date.now() - 60_000;
  const operationKey = createControlRootOperationKey({
    notAfter: expiredDeadline,
    nonce: Buffer.alloc(16, 1),
  });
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
          kind: "service.start",
          operationKey,
          operation: {
            kind: "service.start",
            serviceId: "svc-one",
            expectedConfigurationRevisionId: `cfg1_${"r".repeat(43)}`,
          },
          phase: "admitting",
          outcome: "unknown",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  };
  store.txRow = {
    status: "running",
    type: "extension.enable",
    result: {},
    protocol: structuredClone(initialProtocol),
  };
  const lookup = vi.fn().mockRejectedValue(new OpsClientError("not_found", 404));
  const execute = vi.fn();
  store.opsClient = {
    execute,
    lookup,
    cancel: vi.fn(),
    events: vi.fn(),
    status: vi.fn(),
  };
  const events: Array<{ type: string; status?: string; result?: Record<string, unknown> | null }> =
    [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  jobRunner.register("extension.enable", async () => {
    throw new AdminJobFailure('Install failed at step "start"', {
      failedStep: "start",
      rollback: { outcome: "completed" },
    });
  });
  try {
    const running = (
      jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }
    ).executeJob(
      jobId,
      "extension.enable",
      { id: "demo-ext" },
      {},
      structuredClone(initialProtocol),
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(40_000);
    await running;
  } finally {
    stop();
  }
  expect(execute).not.toHaveBeenCalled();
  expect(lookup.mock.calls.length).toBeGreaterThan(1);
  expect(store.writes.at(-1)?.values).toMatchObject({
    status: "failed",
    error: 'Install failed at step "start"',
  });
  expect(events.at(-1)).toMatchObject({
    type: "status",
    status: "failed",
    result: { failedStep: "start", rollback: { outcome: "completed" } },
  });
});

it("leaves an unexpired never-admitted entry for reconciliation after a read-only lookup", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
  const futureDeadline = Date.now() + 60_000;
  const operationKey = createControlRootOperationKey({
    notAfter: futureDeadline,
    nonce: Buffer.alloc(16, 2),
  });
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
          kind: "service.start",
          operationKey,
          operation: {
            kind: "service.start",
            serviceId: "svc-one",
            expectedConfigurationRevisionId: `cfg1_${"r".repeat(43)}`,
          },
          phase: "admitting",
          outcome: "unknown",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  };
  store.txRow = {
    status: "running",
    type: "extension.enable",
    result: {},
    protocol: structuredClone(initialProtocol),
  };
  const lookup = vi.fn().mockRejectedValue(new OpsClientError("not_found", 404));
  const execute = vi.fn();
  store.opsClient = {
    execute,
    lookup,
    cancel: vi.fn(),
    events: vi.fn(),
    status: vi.fn(),
  };
  jobRunner.register("extension.enable", async () => {
    throw new AdminJobFailure('Install failed at step "start"', {
      failedStep: "start",
      rollback: { outcome: "completed" },
    });
  });
  await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
    jobId,
    "extension.enable",
    { id: "demo-ext" },
    {},
    structuredClone(initialProtocol),
    new AbortController().signal,
  );
  expect(execute).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(store.writes.some((write) => write.values.status === "failed")).toBe(false);
  const observationPatch = new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL);
  expect(firstJsonParam(observationPatch)).toMatchObject({
    observation: { state: "unknown", reason: "recovery_required" },
  });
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
  jobRunner.register("extension.enable", async () => {
    throw new AdminJobFailure("Enable failed", { failedStep: "start" });
  });
  await expect(
    (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "extension.enable",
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
  jobRunner.register("extension.enable", async () => {
    throw new OpsObservationPending(
      { kind: "service.start", operationKey: "opk1_busyLogTest00000001" },
      "busy",
      currentHolder,
    );
  });

  // First poll with holderA: records observation detail and logs once.
  await run("extension.enable", {});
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
  await run("extension.enable", { ...firstResultPatch, ...firstHandler });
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
  await run("extension.enable", { ...secondResultPatch, ...secondHandler });
  const thirdResultPatch = firstJsonParam(
    new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL),
  );
  expect(thirdResultPatch).toMatchObject({
    observation: { state: "unknown", reason: "busy", detail: holderB, heldBy: leaseB },
  });
  expect(store.logInserts).toHaveLength(2);
  expect(JSON.stringify(store.logInserts[1]?.params)).toContain(holderB);
});

it("does not replay a closer-closed refused entry as a failure during observation once _settled exists", async () => {
  const closedKey = createControlRootOperationKey({
    notAfter: Date.now() - 60_000,
    nonce: Buffer.alloc(16, 7),
  });
  const liveKey = "opk1_liveSettledObs000001";
  const liveOpId = "job1_liveSettledObs000001";
  const fingerprint = "e".repeat(64);
  const deadlineAt = Date.now() + 60_000;
  const makeProtocol = () => ({
    execution,
    operations: {
      version: 1 as const,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [closedKey]: {
          kind: "service.start" as const,
          operationKey: closedKey,
          phase: "refused" as const,
          errorClass: "expired",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: true,
        },
        [liveKey]: {
          kind: "system.diagnostics" as const,
          operationKey: liveKey,
          operationId: liveOpId,
          fingerprint,
          deadlineAt,
          phase: "observing" as const,
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: false,
        },
      },
    },
  });

  store.opsClient = {
    execute: vi.fn(),
    lookup: vi.fn(),
    cancel: vi.fn(),
    events: vi.fn().mockResolvedValue({
      version: 1,
      operationId: liveOpId,
      nextCursor: 0,
      terminal: true,
      truncated: false,
      events: [],
    }),
    status: vi.fn().mockResolvedValue({
      version: 1,
      operationId: liveOpId,
      operationKey: liveKey,
      kind: "system.diagnostics",
      resourceId: "system",
      state: "succeeded",
      admittedAt: Date.now(),
      submittedAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:00:01.000Z",
      fingerprint,
      deadlineAt,
      result: { ok: true, checks: [] },
    }),
  };

  const makeObserveCtx = (settled: Record<string, unknown>) => ({
    jobId,
    jobType: "extension.enable" as const,
    execution,
    payload: { id: "demo-ext" },
    checkpointResult: { _settled: settled },
    protocol: makeProtocol(),
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn().mockResolvedValue(undefined),
  });

  await expect(
    resumeAdminJobObservation(
      makeObserveCtx({ status: "succeeded", result: { id: "demo-ext", enabled: true } }) as never,
    ),
  ).resolves.toMatchObject({ id: "demo-ext", enabled: true });

  await expect(
    resumeAdminJobObservation(
      makeObserveCtx({
        status: "failed",
        error: "Original failure",
        result: { failedStep: "start" },
      }) as never,
    ),
  ).rejects.toMatchObject({
    name: "AdminJobFailure",
    message: "Original failure",
    result: expect.objectContaining({ failedStep: "start" }),
  });
});

it("does not leak late-operation diagnostics or errorCode into a settled job result", async () => {
  const strayKey = "opk1_strayPullLeakTest001";
  const strayOpId = "job1_strayPullLeakTest001";
  const fingerprint = "d".repeat(64);
  const deadlineAt = Date.now() + 60_000;
  const ownDiagnostics = {
    tail: [{ stream: "stderr" as const, message: "health check failed" }],
    truncated: false,
    bytes: 19,
  };
  const strayDiagnostics = {
    tail: [{ stream: "stderr" as const, message: "stray pull timed out" }],
    truncated: false,
    bytes: 20,
  };
  const makeInitialProtocol = () => ({
    execution,
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [strayKey]: {
          kind: "service.pull",
          operationKey: strayKey,
          operationId: strayOpId,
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
  });
  store.opsClient = {
    execute: vi.fn(),
    lookup: vi.fn(),
    cancel: vi.fn(),
    events: vi.fn().mockResolvedValue({
      version: 1,
      operationId: strayOpId,
      nextCursor: 0,
      terminal: true,
      truncated: false,
      events: [],
    }),
    status: vi.fn().mockResolvedValue({
      version: 1,
      operationId: strayOpId,
      operationKey: strayKey,
      kind: "service.pull",
      resourceId: "svc-one",
      state: "timed_out",
      errorClass: "recovery_required",
      admittedAt: Date.now(),
      submittedAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:00:01.000Z",
      fingerprint,
      deadlineAt,
      diagnostics: strayDiagnostics,
      failureResult: {
        exitCode: 124,
        diagnostics: strayDiagnostics,
      },
    }),
  };

  // Case 1: handler had its own diagnostics and errorCode before settle.
  const initialProtocol1 = makeInitialProtocol();
  store.txRow = {
    status: "running",
    type: "extension.enable",
    result: { diagnostics: ownDiagnostics, errorCode: "HEALTH_FAILED" },
    protocol: structuredClone(initialProtocol1),
  };
  const events1: Array<{ type: string; status?: string; result?: Record<string, unknown> | null }> =
    [];
  const stop1 = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events1.push(event);
  });
  jobRunner.register("extension.enable", async () => {
    throw new AdminJobFailure('Install failed at step "health.wait"', {
      failedStep: "health.wait",
      rollback: { outcome: "completed" },
    });
  });
  try {
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "extension.enable",
      { id: "demo-ext" },
      { diagnostics: ownDiagnostics, errorCode: "HEALTH_FAILED" },
      structuredClone(initialProtocol1),
      new AbortController().signal,
    );
  } finally {
    stop1();
  }
  expect(events1.at(-1)).toMatchObject({
    type: "status",
    status: "failed",
    result: {
      failedStep: "health.wait",
      errorCode: "HEALTH_FAILED",
      diagnostics: ownDiagnostics,
    },
  });
  expect(events1.at(-1)?.result).not.toHaveProperty("exitCode");

  // Case 2: handler had NO diagnostics or errorCode before settle; neither may leak in.
  store.writes.length = 0;
  const initialProtocol2 = makeInitialProtocol();
  store.txRow = {
    status: "running",
    type: "extension.enable",
    result: {},
    protocol: structuredClone(initialProtocol2),
  };
  const events2: Array<{ type: string; status?: string; result?: Record<string, unknown> | null }> =
    [];
  const stop2 = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events2.push(event);
  });
  try {
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      "extension.enable",
      { id: "demo-ext" },
      {},
      structuredClone(initialProtocol2),
      new AbortController().signal,
    );
  } finally {
    stop2();
  }
  expect(events2.at(-1)).toMatchObject({
    type: "status",
    status: "failed",
    result: {
      failedStep: "health.wait",
      rollback: { outcome: "completed" },
    },
  });
  expect(events2.at(-1)?.result).not.toHaveProperty("diagnostics");
  expect(events2.at(-1)?.result).not.toHaveProperty("errorCode");
  expect(events2.at(-1)?.result).not.toHaveProperty("exitCode");
  expect(store.txRow.result).not.toHaveProperty("diagnostics");
  expect(store.txRow.result).not.toHaveProperty("errorCode");
});

it("fails a diagnostics job whose agent status read is lost, instead of parking it", async () => {
  const identity = {
    kind: "system.diagnostics" as const,
    operationKey: "opk1_diagnosticsreadlost",
    operationId: "job1_diagnosticsreadlost",
  };
  const infoSpy = vi.spyOn(processLogger, "info").mockImplementation(() => undefined);
  jobRunner.register("system.diagnostics.collect", async () => {
    throw new OpsObservationPending(identity, "transport");
  });
  const events: Array<{ status?: string }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  await run("system.diagnostics.collect", { receipt: identity });
  stop();
  const filter = new PgDialect().sqlToQuery(store.writes.at(-1)?.where as SQL);
  expect(filter.params).toEqual([jobId, "running", "cancel_pending", JSON.stringify(execution)]);
  const write = store.writes.at(-1)?.values;
  expect(infoSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      jobId,
      type: "system.diagnostics.collect",
      reason: "transport",
    }),
    expect.any(String),
  );
  expect(write).toMatchObject({
    status: "failed",
    error: "interrupted by restart",
    finishedAt: expect.any(Date),
  });
  expect(new PgDialect().sqlToQuery(write?.result as SQL).sql).toContain("- 'observation'");
  const protocolSql = new PgDialect().sqlToQuery(write?.protocol as SQL).sql;
  expect(protocolSql).toContain("'{operations,operations}'");
  expect(protocolSql).toContain("jsonb_each");
  expect(protocolSql).toContain('{"terminal":true,"phase":"terminal"}');
  const settledProtocol = {
    execution,
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {
        [identity.operationKey]: {
          kind: identity.kind,
          operationKey: identity.operationKey,
          operationId: identity.operationId,
          phase: "terminal",
          cursor: 0,
          events: 0,
          bytes: 0,
          truncated: false,
          terminal: true,
        },
      },
    },
  };
  expect(Object.values(readProjection(settledProtocol).operations).every((op) => op.terminal)).toBe(
    true,
  );
  expect(hasUnsettledManagedOperation({ receipt: identity }, settledProtocol)).toBe(false);
  expect(events.map((event) => event.status)).toContain("failed");
});

it("fails a cancel_pending diagnostics job on the observe path when cancellation stays pending (defensive)", async () => {
  vi.useFakeTimers();
  const infoSpy = vi.spyOn(processLogger, "info").mockImplementation(() => undefined);
  const operationKey = "opk1_diagnosticscancel001";
  const operationId = "job1_diagnosticscancel001";
  const protocol = {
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
  store.status = "cancel_pending";
  store.rows = [
    {
      id: jobId,
      type: "system.diagnostics.collect",
      status: "cancel_pending",
      result: {},
      protocol,
    },
  ];
  store.opsClient = {
    execute: vi.fn(),
    lookup: vi.fn(),
    cancel: vi.fn(),
    events: vi.fn(),
    status: vi.fn().mockRejectedValue(new Error("agent unreachable")),
  };
  const events: Array<{ status?: string; error?: string | null }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  try {
    const running = (
      jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }
    ).executeJob(
      jobId,
      "system.diagnostics.collect",
      {},
      {},
      protocol,
      new AbortController().signal,
      true,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
  } finally {
    stop();
  }
  const write = store.writes.at(-1)?.values;
  expect(infoSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      jobId,
      type: "system.diagnostics.collect",
      reason: "transport",
    }),
    expect.any(String),
  );
  expect(write).toMatchObject({
    status: "failed",
    error: "interrupted by restart",
    finishedAt: expect.any(Date),
  });
  expect(write?.status).not.toBe("cancelled");
  expect(new PgDialect().sqlToQuery(write?.result as SQL).sql).toContain("- 'observation'");
  const protocolSql = new PgDialect().sqlToQuery(write?.protocol as SQL).sql;
  expect(protocolSql).toContain("'{operations,operations}'");
  expect(protocolSql).toContain("jsonb_each");
  expect(protocolSql).toContain('{"terminal":true,"phase":"terminal"}');
  expect(events).toContainEqual(
    expect.objectContaining({ status: "failed", error: "interrupted by restart" }),
  );
  expect(events.some((event) => event.status === "cancelled")).toBe(false);
});

async function recoverWithoutOperation(
  payload: Record<string, unknown>,
  type = "backup.operation.run",
  status = "running",
) {
  const protocol = { execution };
  store.rows = [{ id: jobId, type, payload, status, result: {}, protocol }];
  const events: Array<{ status?: string; error?: string | null }> = [];
  const stop = jobEventBus.subscribe(jobId, ({ event }) => {
    if (event.type === "status") events.push(event);
  });
  try {
    await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
      jobId,
      type,
      payload,
      { observation: { state: "unknown", reason: "transport" } },
      protocol,
      new AbortController().signal,
      true,
    );
  } finally {
    stop();
  }
  return events;
}

it.each([
  ["a target-only delete", { operation: "delete", name: "b1", locations: ["target"] }],
  ["a delete of both locations", { operation: "delete", name: "b1" }],
  [
    "a delete that names both locations",
    { operation: "delete", name: "b1", locations: ["local", "target"] },
  ],
  ["a retention delete", { operation: "delete", name: "b1", reason: "retention" }],
])("ends %s cut before any agent operation as interrupted by restart", async (_label, payload) => {
  vi.spyOn(processLogger, "info").mockImplementation(() => undefined);
  const events = await recoverWithoutOperation(payload);
  const write = store.writes.at(-1)?.values;
  expect(write).toMatchObject({
    status: "failed",
    error: "interrupted by restart",
    finishedAt: expect.any(Date),
  });
  expect(new PgDialect().sqlToQuery(write?.result as SQL).sql).toContain("- 'observation'");
  expect(events).toContainEqual(
    expect.objectContaining({ status: "failed", error: "interrupted by restart" }),
  );
});

it("keeps parking a backup create cut before any agent operation for recovery", async () => {
  await recoverWithoutOperation({ operation: "create", name: "b1" });
  expect(store.writes.some((write) => write.values.status === "failed")).toBe(false);
  const observationPatch = new PgDialect().sqlToQuery(store.writes.at(-1)?.values.result as SQL);
  expect(firstJsonParam(observationPatch)).toMatchObject({
    observation: { state: "unknown", reason: "recovery_required" },
  });
});

it("interrupts a reclaimed watchdog inspection before reservation", async () => {
  vi.spyOn(processLogger, "info").mockImplementation(() => undefined);
  const events = await recoverWithoutOperation(
    { initiator: "watchdog", service: "osrm" },
    "service.restart",
  );
  expect(events).toContainEqual(
    expect.objectContaining({ status: "failed", error: "interrupted by restart" }),
  );
});

it.each(["stop", "restart"])(
  "closes a reclaimed bulk %s cancellation before reservation",
  async (action) => {
    const execute = vi.fn();
    store.opsClient = { execute };
    const events = await recoverWithoutOperation(
      { action, serviceIds: ["osrm"] },
      "service.batch.run",
      "cancel_pending",
    );
    expect(events).toContainEqual(expect.objectContaining({ status: "cancelled" }));
    expect(execute).not.toHaveBeenCalled();
  },
);
