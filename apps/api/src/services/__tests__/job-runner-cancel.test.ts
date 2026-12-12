import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

const cancelOperations = vi.hoisted(() => vi.fn());
const database = vi.hoisted(() => {
  const updates: Array<Record<string, unknown>> = [];
  const result = {};
  const protocol = {
    operations: {
      version: 1,
      steps: {},
      eventTotal: 0,
      byteTotal: 0,
      truncated: false,
      operations: {},
    },
  };
  const state: {
    row?: {
      id: string;
      type: string;
      status: string;
      error?: string | null;
      payload?: Record<string, unknown>;
      result: unknown;
      protocol: Record<string, unknown>;
    };
  } = {};
  return {
    updates,
    result,
    protocol,
    get row() {
      return state.row;
    },
    set row(value) {
      state.row = value;
    },
    db: {
      update: vi.fn(() => ({
        set: vi.fn((value: Record<string, unknown>) => {
          updates.push(value);
          return {
            where: vi.fn((where: SQL) => ({
              returning: vi.fn(async () => {
                if (state.row) {
                  const params = new PgDialect().sqlToQuery(where).params;
                  const activeAllowed =
                    state.row.status === "running" || state.row.status === "cancel_pending";
                  if (value.status === "cancelled") {
                    const expectsQueued = params.includes("queued");
                    if (expectsQueued && state.row.status !== "queued") return [];
                    if (!expectsQueued && state.row.status !== "cancel_pending") return [];
                    state.row.status = "cancelled";
                    return [{ ...state.row }];
                  }
                  if (value.status === "cancel_pending") {
                    if (!activeAllowed) return [];
                    state.row.status = "cancel_pending";
                    return [{ ...state.row }];
                  }
                  if (value.status === "failed") {
                    if (!activeAllowed) return [];
                    state.row.status = "failed";
                    state.row.error = (value.error as string | null | undefined) ?? null;
                    return [{ ...state.row }];
                  }
                  return [{ ...state.row }];
                }
                return value.status === "cancelled" && updates.length === 1
                  ? []
                  : [{ id: "job-1", status: value.status ?? "running", result, protocol }];
              }),
              // biome-ignore lint/suspicious/noThenProperty: the Drizzle query builder is thenable.
              then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
            })),
          };
        }),
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () =>
              state.row ? [{ ...state.row }] : [{ status: "running", result, protocol }],
            ),
          })),
        })),
      })),
    },
  };
});

vi.mock("../../db", () => ({ db: database.db }));
vi.mock("../admin-job-ops", async (original) => ({
  ...(await original<typeof import("../admin-job-ops")>()),
  cancelAdminJobOperations: cancelOperations,
}));

const { jobRunner } = await import("../job-runner");

beforeEach(() => {
  database.updates.length = 0;
  database.row = undefined;
  vi.clearAllMocks();
});

afterEach(() => {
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

describe("admin job cancellation", () => {
  it.each(["service.stop", "service.restart", "service.core.restart", "data.operation.run"])(
    "settles %s cancelled before the first admission",
    async (type) => {
      database.row = {
        id: "job-1",
        type,
        status: "running",
        result: {},
        protocol: database.protocol,
      };
      cancelOperations.mockResolvedValue("pending");
      expect(await jobRunner.cancel("job-1")).toBe(true);
      expect(database.row.status).toBe("cancelled");
    },
  );
  it.each(["stop", "restart"])("cancels bulk %s before the first reservation", async (action) => {
    database.row = {
      id: "job-1",
      type: "service.batch.run",
      status: "running",
      payload: { action, serviceIds: ["osrm"] },
      result: {},
      protocol: database.protocol,
    };
    cancelOperations.mockResolvedValue("pending");
    expect(await jobRunner.cancel("job-1")).toBe(true);
    expect(database.row.status).toBe("cancelled");
    expect(cancelOperations).not.toHaveBeenCalled();
  });

  it("cancels a core restart during configuration inspection without dispatch", async () => {
    jobRunner.stopPumping();
    const ops = await import("../ops-client");
    const { runCoreServiceMaintenance } = await import("../core-service-maintenance");
    const started = Promise.withResolvers<void>();
    const inspect = vi
      .spyOn(ops, "executeAndWait")
      .mockImplementation(async (_client, operation, _key, options) => {
        started.resolve();
        expect(operation).toEqual({ kind: "configuration.inspect" });
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new DOMException("Aborted", "AbortError");
      });
    const execute = vi.fn();
    const client = vi.spyOn(ops, "createApiOpsClient").mockReturnValue({ execute } as never);
    database.row = {
      id: "1d2b29cd-23de-4b19-8c32-86c196833b79",
      type: "service.core.restart",
      status: "running",
      payload: { service: "api" },
      result: {},
      protocol: { execution: { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 } },
    };
    jobRunner.register("service.core.restart", runCoreServiceMaintenance);
    const running = (jobRunner as unknown as { launchJob(job: unknown): Promise<void> }).launchJob(
      database.row,
    );
    try {
      await started.promise;
      await expect(jobRunner.cancel(database.row.id)).resolves.toBe(true);
      await running;
      expect(database.row.status).toBe("cancelled");
      expect(execute).not.toHaveBeenCalled();
      expect(cancelOperations).not.toHaveBeenCalled();
    } finally {
      inspect.mockRestore();
      client.mockRestore();
    }
  });

  it("cancels through the persisted agent projection before reporting canceled", async () => {
    cancelOperations.mockResolvedValue("canceled");

    await expect(jobRunner.cancel("job-1")).resolves.toBe(true);

    expect(cancelOperations).toHaveBeenCalledWith(
      database.result,
      database.protocol,
      undefined,
      expect.objectContaining({ onEvidence: expect.any(Function) }),
    );
    expect(database.updates).toContainEqual(expect.objectContaining({ status: "cancel_pending" }));
    expect(database.updates).toContainEqual(
      expect.objectContaining({ status: "cancelled", finishedAt: expect.any(Date) }),
    );
  });

  it("does not report cancellation while the agent remains nonterminal", async () => {
    cancelOperations.mockResolvedValue("pending");

    await expect(jobRunner.cancel("job-1")).resolves.toBe(false);
    expect(database.updates.at(-1)).toMatchObject({ status: "cancel_pending" });
  });

  it.each([
    { agentOutcome: "canceled", first: "handler" },
    { agentOutcome: "pending", first: "handler" },
    { agentOutcome: "canceled", first: "agent" },
  ])(
    "cancels a running diagnostics job with $first first (agent outcome=$agentOutcome)",
    async ({ agentOutcome, first }) => {
      jobRunner.stopPumping();
      const jobId = "1d2b29cd-23de-4b19-8c32-86c196833b79";
      const execution = { owner: "4c0c9623-252c-41b6-8f99-41915ad38b12", version: 1 };
      database.row = {
        id: jobId,
        type: "system.diagnostics.collect",
        status: "running",
        error: null,
        payload: {},
        result: {},
        protocol: {
          execution,
          operations: {
            version: 1,
            steps: {},
            eventTotal: 0,
            byteTotal: 0,
            truncated: false,
            operations: {
              opk1_diagnosticscancel002: {
                kind: "system.diagnostics",
                operationKey: "opk1_diagnosticscancel002",
                operationId: "job1_diagnosticscancel002",
                phase: "observing",
                cursor: 0,
                events: 0,
                bytes: 0,
                truncated: false,
                terminal: false,
              },
            },
          },
        },
      };
      const started = Promise.withResolvers<void>();
      const releaseHandler = Promise.withResolvers<void>();
      jobRunner.register("system.diagnostics.collect", async (ctx) => {
        started.resolve();
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        if (first === "agent") await releaseHandler.promise;
        throw new DOMException("Aborted", "AbortError");
      });
      const running = (
        jobRunner as unknown as { launchJob(job: unknown): Promise<void> }
      ).launchJob(database.row);
      await started.promise;

      cancelOperations.mockImplementationOnce(async () => {
        if (first === "handler") await running;
        return agentOutcome;
      });
      try {
        await expect(jobRunner.cancel(jobId)).resolves.toBe(true);
      } finally {
        releaseHandler.resolve();
        await running;
      }

      if (first === "agent") {
        expect(database.row).toMatchObject({ status: "cancelled", error: null });
        return;
      }
      expect(database.row.status).toBe("failed");
      expect(database.row.error).toBe("interrupted by restart");
      const failedUpdate = database.updates.find((update) => update.status === "failed");
      assert.isDefined(failedUpdate, "the diagnostics job was not marked failed");
      const protocolSql = new PgDialect().sqlToQuery(failedUpdate.protocol as SQL).sql;
      expect(protocolSql).toContain("'{operations,operations}'");
      expect(protocolSql).toContain('{"terminal":true,"phase":"terminal"}');
    },
  );
});

it("observer abort without backend containment never publishes canceled", async () => {
  const controller = new AbortController();
  jobRunner.register("service.batch.run", async () => {
    controller.abort();
    throw new DOMException("Aborted", "AbortError");
  });
  const execute = jobRunner as unknown as {
    executeJob(
      id: string,
      type: string,
      payload: Record<string, unknown>,
      result: Record<string, unknown> | null,
      protocol: unknown,
      signal: AbortSignal,
    ): Promise<void>;
  };
  await execute.executeJob("job-1", "service.batch.run", {}, null, {}, controller.signal);
  expect(database.updates).not.toContainEqual(expect.objectContaining({ status: "cancelled" }));
  const patch = new PgDialect().sqlToQuery(database.updates.at(-1)?.result as SQL);
  expect(firstJsonParam(patch)).toMatchObject({
    observation: { state: "unknown" },
  });
});

it("retains a fulfilled backend's partial failure evidence in failed DB and SSE results", async () => {
  const { ApiOpsError } = await import("../ops-client");
  const { jobEventBus } = await import("../job-events");
  const evidence = {
    serviceBatch: {
      outcome: "partial" as const,
      completedServiceIds: ["tileserver"],
      failedServiceIds: ["valhalla"],
      skippedServiceIds: [],
    },
  };
  const events: unknown[] = [];
  const unsubscribe = jobEventBus.subscribe("job-evidence", ({ event }) => events.push(event));
  jobRunner.register("integration.reload", async () => {
    const result = await Promise.resolve(evidence);
    throw new ApiOpsError("runtime", result);
  });
  await (jobRunner as unknown as { executeJob(...args: unknown[]): Promise<void> }).executeJob(
    "job-evidence",
    "integration.reload",
    {},
    { phase: "build" },
    {},
    new AbortController().signal,
  );
  unsubscribe();
  const failed = database.updates.find((update) => update.status === "failed");
  assert.isDefined(failed, "the job was not marked failed");
  const stored = new PgDialect().sqlToQuery(failed.result as SQL);
  expect(firstJsonParam(stored)).toMatchObject({ phase: "build", ...evidence });
  expect(events).toContainEqual(
    expect.objectContaining({
      status: "failed",
      result: expect.objectContaining(evidence),
    }),
  );
});
