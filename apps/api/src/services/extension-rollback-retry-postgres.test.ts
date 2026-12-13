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
        ${JSON.stringify({
          manifest: {
            id: "stuck-ext",
            name: "Stuck",
            version: "1.0.0",
            platform: "1.0",
            integrations: [
              {
                id: "stuck-map",
                artifact: "https://example.test/stuck.tar.gz",
                sha256: "a".repeat(64),
              },
            ],
          },
        })}::jsonb,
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

  it("refuses to cancel a job pending recovery, which stays findable and retryable", async () => {
    const execution = { owner: "0193e4a0-0000-7000-8001-0000000000aa", version: 1 };
    const id = await insertJob({ protocol: { ...PROTOCOL, execution } });
    const { jobRunner } = await import("./job-runner");
    expect(await retry.isExtensionJobPendingRecovery(id)).toBe(true);
    expect(await jobRunner.cancel(id)).toBe(false);
    const [row] = await fixture.sql<{ status: string; protocol: Record<string, unknown> }[]>`
      SELECT status, protocol FROM admin_job WHERE id = ${id}`;
    expect(row?.status).toBe("running");
    expect(row?.protocol).not.toHaveProperty("cancelRequestedAt");
    expect(await retry.findExtensionJobPendingRecovery()).toEqual({ id, extensionId: "stuck-ext" });
    expect(await retry.retryExtensionJobRecovery(id)).toBe("retried");
    expect(await retry.isExtensionJobPendingRecovery(await insertJob({ status: "failed" }))).toBe(
      false,
    );
  });

  it("leaves an install with no rollback outcome to the host, which alone decides it", async () => {
    const id = await insertJob({ result: {}, protocol: {} });
    const { jobRunner } = await import("./job-runner");
    expect(await retry.isExtensionJobPendingRecovery(id)).toBe(false);
    expect(await jobRunner.requestCancellation(id)).toBe("host-owned");
    expect((await read(id)).protocol).not.toHaveProperty("cancelRequestedAt");
  });

  it("does not offer the cancellation of a job pending recovery in Activity", async () => {
    const id = await insertJob();
    const other = await insertJob({ type: "service.apply", result: {} });
    const activity = await import("./activity-jobs");
    expect((await activity.getActivityJob(id, "application"))?.cancelable).toBe(false);
    expect((await activity.getActivityJob(other, "application"))?.cancelable).toBe(true);
    const listed = await activity.listActivityJobs({ limit: 10, offset: 0 });
    expect(
      Object.fromEntries(
        listed.jobs
          .filter((job) => job.source === "application")
          .map((job) => [job.id, job.cancelable]),
      ),
    ).toEqual({ [id]: false, [other]: true });
  });

  it("offers cancellation consistently in the application list and detail", async () => {
    const activity = await import("./activity-jobs");
    for (const status of [
      "queued",
      "running",
      "cancel_pending",
      "succeeded",
      "failed",
      "cancelled",
    ]) {
      const id = await insertJob({ type: "service.restart", status, result: {} });
      const listed = await activity.listActivityJobs({
        source: "application",
        limit: 10,
        offset: 0,
      });
      const expected = status === "queued" || status === "running";
      expect(listed.jobs.find((job) => job.id === id)?.cancelable, status).toBe(expected);
      expect((await activity.getActivityJob(id, "application"))?.cancelable, status).toBe(expected);
    }
  });

  it("finds and retries a job a cancellation reached before it was refused", async () => {
    const execution = { owner: "0193e4a0-0000-7000-8001-0000000000bb", version: 1 };
    const id = await insertJob({
      status: "cancel_pending",
      protocol: { ...PROTOCOL, execution, cancelRequestedAt: "2026-12-01T09:00:00.000Z" },
    });
    expect(await retry.findExtensionJobPendingRecovery()).toEqual({ id, extensionId: "stuck-ext" });
    // The runner's reconciliation keeps it pending instead of ending it cancelled.
    const { jobRunner } = await import("./job-runner");
    const handler = vi.fn(async () => ({}));
    jobRunner.register("extension.install", handler);
    const [before] = await fixture.sql<{ result: Record<string, unknown> }[]>`
      SELECT result FROM admin_job WHERE id = ${id}`;
    await (
      jobRunner as unknown as {
        executeJob(...args: unknown[]): Promise<void>;
      }
    ).executeJob(
      id,
      "extension.install",
      {},
      before?.result,
      { ...PROTOCOL, execution },
      new AbortController().signal,
      true,
    );
    expect(handler).not.toHaveBeenCalled();
    const [kept] = await fixture.sql<{ status: string; result: Record<string, unknown> }[]>`
      SELECT status, result FROM admin_job WHERE id = ${id}`;
    expect(kept?.status).toBe("cancel_pending");
    expect(kept?.result).toMatchObject({ observation: { reason: "recovery_required" } });

    expect(await retry.retryExtensionJobRecovery(id)).toBe("retried");
    const [retried] = await fixture.sql<{ status: string; protocol: Record<string, unknown> }[]>`
      SELECT status, protocol FROM admin_job WHERE id = ${id}`;
    expect(retried?.status).toBe("running");
    expect(retried?.protocol).not.toHaveProperty("cancelRequestedAt");
    expect(retried?.protocol).toMatchObject({ execution });
  });

  it("stays pending recovery after the API starts again and while a run of the job rewrites its observation", async () => {
    const execution = { owner: "0193e4a0-0000-7000-8001-0000000000cc", version: 1 };
    const id = await insertJob({ protocol: { ...PROTOCOL, execution } });
    const { jobRunner } = await import("./job-runner");
    const { JobObservationPending } = await import("./admin-job-failure");
    const activity = await import("./activity-jobs");
    const pendingEverywhere = async () => {
      expect(await retry.isExtensionJobPendingRecovery(id)).toBe(true);
      expect((await activity.getActivityJob(id, "application"))?.cancelable).toBe(false);
      expect(await retry.findExtensionJobPendingRecovery()).toEqual({
        id,
        extensionId: "stuck-ext",
      });
      expect(await jobRunner.cancel(id)).toBe(false);
      const [row] = await fixture.sql<{ status: string; protocol: Record<string, unknown> }[]>`
        SELECT status, protocol FROM admin_job WHERE id = ${id}`;
      expect(row?.status).toBe("running");
      expect(row?.protocol).not.toHaveProperty("cancelRequestedAt");
    };

    // Every API start marks interrupted agent-recoverable jobs as waiting on transport.
    await jobRunner.initialize();
    jobRunner.stopPumping();
    expect((await read(id)).result).toMatchObject({ observation: { reason: "transport" } });
    await pendingEverywhere();

    // A retry run holds the job and, interrupted, records the reason it waits for.
    const during: string[] = [];
    jobRunner.register("extension.install", async () => {
      await pendingEverywhere();
      during.push(await retry.retryExtensionJobRecovery(id));
      throw new JobObservationPending("transport");
    });
    await fixture.sql`
      UPDATE admin_job SET result = result || ${JSON.stringify({
        observation: {
          state: "unknown",
          reason: "transport",
          nextCheckAt: new Date(0).toISOString(),
        },
      })}::jsonb WHERE id = ${id}`;
    await jobRunner.reconcile();
    expect(during).toEqual(["running"]);
    expect((await read(id)).result).toMatchObject({ observation: { reason: "transport" } });
    await pendingEverywhere();
    expect(await retry.retryExtensionJobRecovery(id)).toBe("retried");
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
