import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

const PENDING_RESULT = {
  failedStep: "health.wait",
  rollback: {
    outcome: "incomplete",
    leftBehind: ["database role demo_writer"],
    nextAttemptAt: null,
  },
  configuration: null,
  observation: {
    state: "unknown",
    reason: "recovery_required",
    nextCheckAt: "2026-12-01T10:00:00.000Z",
  },
};
const PROTOCOL = {
  handler: {
    _parentExecution: { operationKey: "opk1_parent", fingerprint: "f".repeat(64), deadlineAt: 1 },
    _observationAttempts: 12,
    _extensionWorkflow: { body: "kept" },
  },
};

dbDescribe("retrying the recovery of an extension job on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let retry: typeof import("./extension-rollback-retry");

  const insertJob = async (
    overrides: { type?: string; status?: string; result?: unknown; protocol?: unknown } = {},
  ) => {
    const [row] = await fixture.sql<{ id: string }[]>`
      INSERT INTO admin_job (type, status, payload, result, protocol)
      VALUES (
        ${overrides.type ?? "extension.install"},
        ${overrides.status ?? "running"},
        ${JSON.stringify({ manifest: { id: "stuck-ext" } })}::jsonb,
        ${JSON.stringify(overrides.result ?? PENDING_RESULT)}::jsonb,
        ${JSON.stringify(overrides.protocol ?? PROTOCOL)}::jsonb
      )
      RETURNING id`;
    if (!row) throw new Error("no job");
    return row.id;
  };
  const read = async (id: string) => {
    const [row] = await fixture.sql<
      { result: Record<string, unknown>; protocol: Record<string, unknown> }[]
    >`
      SELECT result, protocol FROM admin_job WHERE id = ${id}`;
    if (!row) throw new Error("no job");
    return row;
  };

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    retry = await import("./extension-rollback-retry");
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    await fixture?.stop();
  });

  beforeEach(async () => {
    await fixture.sql`DELETE FROM admin_job`;
  });

  it("re-arms a job pending recovery: due now, a fresh deadline, the backoff started again", async () => {
    const id = await insertJob();
    const now = new Date("2026-12-02T09:00:00.000Z");
    expect(await retry.retryExtensionJobRecovery(id, now)).toBe("retried");
    const { result, protocol } = await read(id);
    expect(result).toMatchObject({
      rollback: PENDING_RESULT.rollback,
      rollbackRetry: { requestedAt: now.toISOString() },
      observation: {
        state: "unknown",
        reason: "recovery_required",
        nextCheckAt: now.toISOString(),
      },
    });
    expect(protocol.handler).toEqual({ _extensionWorkflow: { body: "kept" } });
  });

  it("refuses a job that is not pending recovery, a missing one and one a run holds", async () => {
    const finished = await insertJob({ status: "failed" });
    expect(await retry.retryExtensionJobRecovery(finished)).toBe("not-pending");
    const rolledBack = await insertJob({
      result: { ...PENDING_RESULT, rollback: { outcome: "completed" } },
    });
    expect(await retry.retryExtensionJobRecovery(rolledBack)).toBe("not-pending");
    const other = await insertJob({ type: "service.apply" });
    expect(await retry.retryExtensionJobRecovery(other)).toBe("not-pending");
    expect(await retry.retryExtensionJobRecovery("0193e4a0-0000-7000-8001-00000000ffff")).toBe(
      "not-found",
    );
    const held = await insertJob({
      protocol: { ...PROTOCOL, observationLeaseUntil: "2999-01-01T00:00:00.000Z" },
    });
    expect(await retry.retryExtensionJobRecovery(held)).toBe("running");
    expect((await read(held)).result).not.toHaveProperty("rollbackRetry");
  });

  it("finds the job a refused extension change names", async () => {
    expect(await retry.findExtensionJobPendingRecovery()).toBeNull();
    await insertJob({ status: "failed" });
    const stuck = await insertJob();
    expect(await retry.findExtensionJobPendingRecovery()).toEqual({
      id: stuck,
      extensionId: "stuck-ext",
    });
  });
});
