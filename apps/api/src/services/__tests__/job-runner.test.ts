import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { adminJob } from "../../db/admin-job-schema";

const authSecret = vi.hoisted(() => {
  const previous = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET ??= "job-runner-pump-unit-only-secret";
  return { previous };
});

const state = vi.hoisted(() => ({
  rows: [] as Array<typeof adminJob.$inferSelect>,
  writes: [] as Array<{ value: Record<string, unknown>; where: SQL }>,
  claims: [] as string[],
  updateResults: [] as Array<Array<typeof adminJob.$inferSelect>>,
  reconcileCandidates: null as Array<typeof adminJob.$inferSelect> | null,
}));

vi.mock("../../db", () => ({
  db: {
    transaction: (run: (tx: unknown) => unknown) =>
      run({
        execute: async () => [{ held: true }],
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({
          values: (row: Record<string, unknown>) => ({
            returning: async () => [{ ...row, id: crypto.randomUUID() }],
          }),
        }),
      }),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: (where: SQL) => ({
          returning: async () => {
            state.writes.push({ value, where });
            return state.updateResults.shift() ?? [];
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: (condition: SQL) =>
          Object.assign(Promise.resolve([{ status: "succeeded" }]), {
            limit: async () => [],
            orderBy: () => ({
              limit: async (limit: number) => {
                if (state.reconcileCandidates) return state.reconcileCandidates.slice(0, limit);
                const { sql, params } = new PgDialect().sqlToQuery(condition);
                return state.rows
                  .filter((row) => {
                    if (sql.includes("'queued'")) {
                      if (row.status !== "queued") return false;
                    } else if (row.status !== "running" && row.status !== "cancel_pending") {
                      return false;
                    }
                    if (sql.includes('"type"')) {
                      const matches = params.includes(row.type);
                      return sql.includes("not ") ? !matches : matches;
                    }
                    return true;
                  })
                  .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
                  .slice(0, limit);
              },
            }),
          }),
      }),
    }),
  },
}));

vi.mock("../admin-job-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../admin-job-state")>();
  return {
    ...actual,
    claimAdminJob: vi.fn(async (row: typeof adminJob.$inferSelect) => {
      state.claims.push(row.id);
      row.status = "running";
      return { ...row };
    }),
  };
});

vi.mock("../admin-job-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../admin-job-ops")>();
  return { ...actual, cancelAdminJobOperations: vi.fn(async () => "canceled" as const) };
});

const { jobRunner } = await import("../job-runner");
const runner = jobRunner as unknown as {
  active: Map<string, AbortController>;
  unmeteredActive: Map<string, AbortController>;
  pump(): Promise<void>;
  executeJob: (...args: unknown[]) => Promise<void>;
};
const executions: Array<() => void> = [];

function queued(id: string, type: typeof adminJob.$inferSelect.type, age = 0) {
  return {
    id,
    type,
    status: "queued",
    payload: {},
    protocol: {},
    result: null,
    createdAt: new Date(age),
  } as typeof adminJob.$inferSelect;
}

afterEach(async () => {
  jobRunner.stopPumping();
  for (const resolve of executions.splice(0)) resolve();
  await vi.waitFor(() => expect(runner.active.size + runner.unmeteredActive.size).toBe(0));
  state.writes.length = 0;
  state.rows.length = 0;
  state.claims.length = 0;
  state.updateResults.length = 0;
  state.reconcileCandidates = null;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (authSecret.previous === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = authSecret.previous;
});

function start() {
  // Pump directly to keep the timer and initialization paths out of these admission cases.
  (jobRunner as unknown as { pumpStopped: boolean }).pumpStopped = false;
  vi.spyOn(runner, "executeJob").mockImplementation(
    () => new Promise<void>((resolve) => executions.push(resolve)),
  );
}

it("starts queued work when two immediate previews release their slots", async () => {
  start();
  const previews = ["a", "b"].map((operationKey) =>
    jobRunner.runImmediateConfigurationMigrationPreview({
      actorId: "internal",
      operationKey,
      document: {} as never,
    }),
  );
  await vi.waitFor(() => expect(runner.active.size).toBe(2));
  state.rows.push(queued("waiting", "service.restart"));
  await runner.pump();
  expect(state.claims).toEqual([]);
  for (const resolve of executions.splice(0)) resolve();
  await Promise.all(previews);
  await vi.waitFor(() => expect(state.claims).toEqual(["waiting"]));
});

describe("unmetered diagnostics scheduling", () => {
  it("starts diagnostics with both metered slots held and leaves a service restart queued", async () => {
    start();
    state.rows.push(queued("data-1", "data.operation.run"), queued("data-2", "data.operation.run"));
    await runner.pump();
    expect(runner.active.size).toBe(2);
    state.rows.push(
      queued("restart", "service.restart"),
      queued("diagnostics", "system.diagnostics.collect"),
    );
    await runner.pump();
    expect(state.claims).toEqual(["data-1", "data-2", "diagnostics"]);
    expect(runner.active.size).toBe(2);
    expect(runner.unmeteredActive.has("diagnostics")).toBe(true);
  });

  it("does not consume metered capacity and claims the oldest diagnostics first", async () => {
    start();
    state.rows.push(
      queued("newer", "system.diagnostics.collect", 2),
      queued("older", "system.diagnostics.collect", 1),
      queued("data", "data.operation.run", 3),
      queued("restart", "service.restart", 4),
    );
    await runner.pump();
    expect(state.claims).toEqual(["older", "data", "restart"]);
    await runner.pump();
    expect(state.claims).toEqual(["older", "data", "restart"]);
    expect(runner.unmeteredActive.size).toBe(1);
    executions.shift()?.();
    await vi.waitFor(() => expect(runner.unmeteredActive.size).toBe(0));
    const older = state.rows.find((row) => row.id === "older");
    if (!older) throw new Error("Missing diagnostics job");
    older.status = "succeeded";
    await runner.pump();
    expect(state.claims).toEqual(["older", "data", "restart", "newer"]);
  });

  it.each(["running", "cancel_pending"] as const)(
    "does not claim diagnostics while another process has a %s diagnostics job",
    async (status) => {
      start();
      state.rows.push(
        { ...queued("remote", "system.diagnostics.collect"), status },
        queued("pending", "system.diagnostics.collect"),
        queued("restart", "service.restart"),
      );
      await runner.pump();
      expect(state.claims).toEqual(["restart"]);
    },
  );

  it("aborts a running diagnostics job when it is cancelled", async () => {
    start();
    const diagnostics = queued("diagnostics", "system.diagnostics.collect");
    state.rows.push(diagnostics);
    await runner.pump();
    const controller = runner.unmeteredActive.get(diagnostics.id);
    expect(controller?.signal.aborted).toBe(false);
    state.updateResults.push(
      [],
      [{ ...diagnostics, status: "cancel_pending" }],
      [{ ...diagnostics, status: "cancelled" }],
    );

    await expect(jobRunner.cancel(diagnostics.id)).resolves.toBe(true);

    expect(controller?.signal.aborted).toBe(true);
  });

  it.each(["system.diagnostics.collect", "integration.reload"] as const)(
    "fails an abandoned %s claim without replaying it",
    async (type) => {
      const stale = queued("abandoned", type);
      stale.status = "running";
      stale.protocol = {
        observationLeaseUntil: "2020-01-01T00:00:00.000Z",
        execution: { owner: crypto.randomUUID(), version: 1 },
      };
      state.rows.push(stale);
      state.updateResults.push([stale]);
      await jobRunner.reconcile();
      expect(state.writes[0]?.value).toMatchObject({ status: "failed", error: expect.any(String) });
      const query = new PgDialect().sqlToQuery(state.writes[0]?.where as SQL);
      expect(query.params).toContain(JSON.stringify(stale.protocol.execution));
      expect(query.sql).toContain("observationLeaseUntil");
      expect(state.claims).toEqual([]);
    },
  );

  it("does not reconcile diagnostics that are already running locally", async () => {
    start();
    const diagnostics = queued("diagnostics", "system.diagnostics.collect");
    state.rows.push(diagnostics);
    await runner.pump();
    const controller = runner.unmeteredActive.get(diagnostics.id);
    // Exercise the active-run guard even if the observation query returns diagnostics.
    state.reconcileCandidates = [{ ...diagnostics }];

    await jobRunner.reconcile();

    expect(state.claims).toEqual([diagnostics.id]);
    expect(runner.executeJob).toHaveBeenCalledTimes(1);
    expect(runner.unmeteredActive.get(diagnostics.id)).toBe(controller);
    expect(controller?.signal.aborted).toBe(false);
  });

  it("recognizes diagnostics admission races as maintenance conflicts", async () => {
    const { isActiveMaintenanceViolation } = await import("../active-maintenance-conflict");
    expect(
      isActiveMaintenanceViolation({
        code: "23505",
        constraint_name: "admin_job_active_diagnostics_key",
      }),
    ).toBe(true);
    expect(
      isActiveMaintenanceViolation({
        cause: { code: "23505", constraint_name: "admin_job_active_diagnostics_key" },
      }),
    ).toBe(true);
    expect(
      isActiveMaintenanceViolation({
        code: "23503",
        constraint_name: "admin_job_active_diagnostics_key",
      }),
    ).toBe(false);
  });
});
