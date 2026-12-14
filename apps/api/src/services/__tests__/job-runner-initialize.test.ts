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
  const conditions: unknown[] = [];
  const emptyResult = () => Promise.resolve([]);
  const selectResult = () =>
    Object.assign(Promise.resolve([...rows]), {
      orderBy: () => ({ limit: emptyResult }),
    });
  return {
    rows,
    updates,
    conditions,
    db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({ where: vi.fn(selectResult) })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          const index = updates.push(values) - 1;
          return {
            where: vi.fn((condition: unknown) => {
              conditions[index] = condition;
              return Object.assign(emptyResult(), {
                returning: async () => rows.map((row) => ({ ...row, status: "running" })),
              });
            }),
          };
        }),
      })),
    },
  };
});

vi.mock("../../db", () => ({ db: dbMock.db }));

const { INTERRUPTED_BY_RESTART_ERROR, jobRunner } = await import("../job-runner");

afterEach(() => {
  dbMock.rows.length = 0;
  dbMock.updates.length = 0;
  dbMock.conditions.length = 0;
  vi.clearAllMocks();
});

const isSql = (value: unknown): value is SQL =>
  typeof value === "object" && value !== null && "queryChunks" in value;
const sqlText = (value: unknown) => (isSql(value) ? new PgDialect().sqlToQuery(value).sql : "");

describe("job runner restart initialization", () => {
  it("keeps typed agent-backed jobs for observation without handler replay", async () => {
    await jobRunner.initialize();
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "queued" }));
  });

  it("marks running agent-recoverable jobs with a transport observation and finalises nothing else", async () => {
    // A running job whose result carries a checkpoint of an API restart: it is
    // observed through the agent, never claimed and finalised from the checkpoint.
    dbMock.rows.push({
      id: "update-1",
      result: {
        phase: "awaiting-api-restart",
        helperContainerId: "d".repeat(64),
        previousContainerId: "a".repeat(64),
        expectedImageId: `sha256:${"c".repeat(64)}`,
        outcomeFile: "/repo/infra/docker/.maintenance/api-update-1.status",
      },
    });

    await jobRunner.initialize();

    // The redone jobs fail, the agent-recoverable ones are marked for a
    // transport observation, and every other running job for recovery.
    expect(dbMock.updates).toHaveLength(3);
    const [redone, transport, recovery] = dbMock.updates;
    expect(redone).toMatchObject({ status: "failed", error: INTERRUPTED_BY_RESTART_ERROR });
    expect(sqlText(transport?.result)).toContain("'transport'");
    expect(sqlText(recovery?.result)).toContain("'recovery_required'");
    expect(dbMock.updates).not.toContainEqual(expect.objectContaining({ status: "succeeded" }));
  });

  it("fails interrupted jobs that are redone before it marks observers", async () => {
    await jobRunner.initialize();
    const failing = dbMock.updates.findIndex(
      (values) => values.status === "failed" && values.error === "interrupted by restart",
    );
    const transport = dbMock.updates.findIndex((values) =>
      sqlText(values.result).includes("'transport'"),
    );
    expect(failing).toBeGreaterThanOrEqual(0);
    expect(failing).toBeLessThan(transport);
    const filter = new PgDialect().sqlToQuery(dbMock.conditions[failing] as SQL);
    expect(filter.sql).toContain(`"status" IN ('running', 'cancel_pending')`);
    expect(filter.sql).toContain('"type" in');
    expect(filter.params).toContain("system.diagnostics.collect");
    expect(filter.params).toContain("integration.reload");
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

  it("fails an interrupted update check without invoking host recovery", async () => {
    const { AGENT_RECOVERABLE_ADMIN_JOB_TYPES, RESTART_FAILS_ADMIN_JOB_TYPES } = await import(
      "../job-runner"
    );
    expect(RESTART_FAILS_ADMIN_JOB_TYPES).toContain("system.update");
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toContain("system.update");
  });

  it("lists the backup types in the restart lists", async () => {
    const { AGENT_RECOVERABLE_ADMIN_JOB_TYPES, RESTART_FAILS_ADMIN_JOB_TYPES } = await import(
      "../job-runner"
    );
    expect(RESTART_FAILS_ADMIN_JOB_TYPES).toEqual(
      expect.arrayContaining(["backup.copy.run", "backup.verify.run"]),
    );
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toEqual(
      expect.arrayContaining(["backup.schedule.run"]),
    );
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toEqual(
      expect.arrayContaining(["backup.copy.run"]),
    );
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).not.toEqual(
      expect.arrayContaining(["backup.verify.run"]),
    );
  });

  it("fails interrupted copies and verifications instead of parking them", async () => {
    await jobRunner.initialize();
    const params = (index: number) => {
      const condition = dbMock.conditions[index];
      return isSql(condition) ? new PgDialect().sqlToQuery(condition).params : [];
    };
    const failing = dbMock.updates.findIndex(
      (values) => values.status === "failed" && values.error === INTERRUPTED_BY_RESTART_ERROR,
    );
    const transport = dbMock.updates.findIndex((values) =>
      sqlText(values.result).includes("'transport'"),
    );
    expect(params(failing)).toEqual(
      expect.arrayContaining(["backup.copy.run", "backup.verify.run"]),
    );
    expect(params(failing)).not.toContain("backup.schedule.run");
    expect(params(transport)).not.toContain("backup.schedule.run");
    expect(params(transport)).not.toEqual(expect.arrayContaining(["backup.copy.run"]));
  });
});
