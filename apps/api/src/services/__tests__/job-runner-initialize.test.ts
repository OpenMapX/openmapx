import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const authSecret = vi.hoisted(() => {
  const previous = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET ??= "job-runner-initialize-unit-only-secret";
  return { previous };
});
afterAll(() => {
  if (authSecret.previous === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = authSecret.previous;
});

const dbMock = vi.hoisted(() => {
  const rows: Array<{ id: string; result: unknown }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const emptyResult = () => Promise.resolve([]);
  const selectResult = () =>
    Object.assign(Promise.resolve([...rows]), {
      orderBy: () => ({ limit: emptyResult }),
    });
  return {
    rows,
    updates,
    db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({ where: vi.fn(selectResult) })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          updates.push(values);
          return {
            where: vi.fn(() =>
              Object.assign(emptyResult(), {
                returning: async () => rows.map((row) => ({ ...row, status: "running" })),
              }),
            ),
          };
        }),
      })),
    },
  };
});

vi.mock("../../db", () => ({ db: dbMock.db }));

const { INTERRUPTED_BY_RESTART_ERROR, jobRunner } = await import("../job-runner");

const restartCheckpoint = {
  phase: "awaiting-api-restart",
  helperContainerId: "d".repeat(64),
  previousContainerId: "a".repeat(64),
  expectedImageId: `sha256:${"c".repeat(64)}`,
  outcomeFile: "/repo/infra/docker/.maintenance/api-update-1.status",
};

const replacementRuntime = {
  containerId: "e".repeat(64),
  imageId: restartCheckpoint.expectedImageId,
  updateJobId: "update-1",
};
const appliedOutcome = vi.fn(async () => "applied" as const);
const cleanupOutcome = vi.fn(async () => undefined);

afterEach(() => {
  dbMock.rows.length = 0;
  dbMock.updates.length = 0;
  vi.clearAllMocks();
});

describe("job runner restart initialization", () => {
  it("keeps typed agent-backed jobs for observation without handler replay", async () => {
    await jobRunner.initialize({ completeRestartedUpdates: true });
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "queued" }));
  });

  it("finalizes a checkpointed update after successful migrations", async () => {
    dbMock.rows.push({ id: "update-1", result: restartCheckpoint });

    await jobRunner.initialize({
      completeRestartedUpdates: true,
      currentApiRuntime: replacementRuntime,
      resolveReplacementOutcome: appliedOutcome,
      cleanupReplacementOutcome: cleanupOutcome,
    });

    expect(dbMock.updates).toContainEqual(
      expect.objectContaining({
        status: "succeeded",
        progress: 100,
        result: expect.objectContaining({ phase: "complete", completedAfterRestart: true }),
      }),
    );
  });

  it("fails a checkpointed update when startup migrations failed", async () => {
    dbMock.rows.push({ id: "update-1", result: restartCheckpoint });

    await jobRunner.initialize({
      completeRestartedUpdates: false,
      currentApiRuntime: replacementRuntime,
      resolveReplacementOutcome: appliedOutcome,
    });

    expect(dbMock.updates).toContainEqual(
      expect.objectContaining({
        status: "failed",
        error: "Update replaced the API, but database migrations did not complete",
      }),
    );
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "succeeded" }));
  });

  it("fails a checkpointed update when the replacement image does not match", async () => {
    dbMock.rows.push({ id: "update-1", result: restartCheckpoint });

    await jobRunner.initialize({
      completeRestartedUpdates: true,
      currentApiRuntime: { ...replacementRuntime, imageId: `sha256:${"f".repeat(64)}` },
      resolveReplacementOutcome: appliedOutcome,
    });

    expect(dbMock.updates).toContainEqual(
      expect.objectContaining({
        status: "failed",
        error: "Update restarted the API with an unexpected container identity or image",
      }),
    );
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "succeeded" }));
  });

  it("records a failed update when the helper restored the previous image", async () => {
    dbMock.rows.push({ id: "update-1", result: restartCheckpoint });

    await jobRunner.initialize({
      completeRestartedUpdates: true,
      currentApiRuntime: {
        ...replacementRuntime,
        imageId: `sha256:${"b".repeat(64)}`,
      },
      resolveReplacementOutcome: async () => "rolled-back",
    });

    expect(dbMock.updates).toContainEqual(
      expect.objectContaining({
        status: "failed",
        error: "Update failed; the previous API image was restored",
      }),
    );
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "succeeded" }));
  });

  it("does not accept the former phase-only checkpoint", async () => {
    dbMock.rows.push({ id: "update-1", result: { phase: "awaiting-api-restart" } });

    await jobRunner.initialize({
      completeRestartedUpdates: true,
      currentApiRuntime: replacementRuntime,
      resolveReplacementOutcome: appliedOutcome,
    });

    expect(
      dbMock.updates.filter(
        (update) => update.status === "failed" && update.error !== INTERRUPTED_BY_RESTART_ERROR,
      ),
    ).toEqual([]);
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "succeeded" }));
  });

  it("fails interrupted jobs that are redone before it marks observers", async () => {
    await jobRunner.initialize();
    const isSql = (value: unknown): value is SQL =>
      typeof value === "object" && value !== null && "queryChunks" in value;
    const failing = dbMock.updates.findIndex(
      (values) => values.status === "failed" && values.error === "interrupted by restart",
    );
    const transport = dbMock.updates.findIndex(
      (values) =>
        isSql(values.result) &&
        new PgDialect().sqlToQuery(values.result).sql.includes("'transport'"),
    );
    expect(failing).toBeGreaterThanOrEqual(0);
    expect(failing).toBeLessThan(transport);
    expect(dbMock.updates[failing]?.finishedAt).toBeInstanceOf(Date);
    const protocol = dbMock.updates[failing]?.protocol;
    expect(isSql(protocol)).toBe(true);
    const protocolSql = new PgDialect().sqlToQuery(protocol as SQL).sql;
    expect(protocolSql).toContain("'{operations,operations}'");
    expect(protocolSql).toContain("jsonb_each");
    expect(protocolSql).toContain('{"terminal":true,"phase":"terminal"}');
  });

  it("recovers diagnostics by redoing them, never by observation", async () => {
    const { AGENT_RECOVERABLE_ADMIN_JOB_TYPES, RESTART_FAILS_ADMIN_JOB_TYPES } = await import(
      "../job-runner"
    );
    expect(RESTART_FAILS_ADMIN_JOB_TYPES).toContain("system.diagnostics.collect");
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toContain("system.diagnostics.collect");
  });
});
