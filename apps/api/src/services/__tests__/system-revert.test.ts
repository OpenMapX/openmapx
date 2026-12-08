import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const agentCalls = vi.hoisted(() => [] as Array<{ kind: string; updateId: string }>);
const launchedAttempt = vi.hoisted(() => ({ id: "" }));
const executeAdminJobOperation = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, operation: { kind: string; updateId: string }, _key: string) => {
    agentCalls.push(operation);
    return { attemptId: launchedAttempt.id };
  }),
);
const readReleaseStatus = vi.hoisted(() => vi.fn());
vi.mock("../admin-job-ops", () => ({ executeAdminJobOperation }));
vi.mock("../release-status", () => ({ readReleaseStatus }));

const { AGENT_RECOVERABLE_ADMIN_JOB_TYPES } = await import("../job-runner");
const { handleSystemRevertJob, hasRetainedReleaseAttempt, runSystemUpdateFinish } = await import(
  "../system-revert"
);
const { handleSystemUpdateJob } = await import("../system-maintenance");
const { AdminJobFailure } = await import("../admin-job-failure");

const updateId = randomUUID();
const update = {
  updateId,
  from: { releaseId: "1.0.0" },
  to: { releaseId: "1.1.0" },
  backupId: "pre-update-job-0",
};
const progress = (attemptId: string, outcome: string | null, updatedAt: string) => ({
  updateId,
  attemptId,
  outcome,
  updatedAt,
  failedService: null,
  message: null,
});
const sleep = vi.fn(async () => {});

function context(
  payload: Record<string, unknown>,
  checkpointResult: Record<string, unknown> | null = null,
) {
  const checkpoints: Array<Record<string, unknown>> = [];
  const ctx: JobContext = {
    jobId: "job-1",
    payload,
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(async (result: Record<string, unknown>) => {
      checkpoints.push(structuredClone(result));
    }),
    checkpointResult,
  };
  return { ctx, checkpoints };
}

beforeEach(() => {
  agentCalls.length = 0;
  launchedAttempt.id = randomUUID();
  executeAdminJobOperation.mockClear();
  readReleaseStatus.mockReset();
  sleep.mockClear();
});

describe("returning to the previous release", () => {
  it("asks the agent once, saves the attempt and polls until it is reverted", async () => {
    const { ctx, checkpoints } = context({ updateId });
    const earlier = new Date(Date.now() - 60_000).toISOString();
    readReleaseStatus
      // The partial apply's progress, before the revert wrote any.
      .mockResolvedValueOnce({
        update,
        progress: progress(randomUUID(), "partial", earlier),
        open: true,
      })
      .mockResolvedValueOnce({ unavailable: true })
      .mockImplementation(async () => ({
        update,
        progress: progress(launchedAttempt.id, "reverted", new Date().toISOString()),
        open: false,
      }));
    await expect(handleSystemRevertJob(ctx, { sleep })).resolves.toEqual({
      updateId,
      attemptId: launchedAttempt.id,
      outcome: "reverted",
    });
    expect(agentCalls).toEqual([{ kind: "release.revert", updateId }]);
    expect(executeAdminJobOperation.mock.calls[0]?.[2]).toBe("admin-job.release.revert");
    expect(checkpoints.map((saved) => saved._releaseAttempt)).toEqual([
      { updateId, requestedAt: expect.any(Number) },
      {
        updateId,
        requestedAt: expect.any(Number),
        attemptId: launchedAttempt.id,
        launchedAt: expect.any(Number),
      },
    ]);
    expect(readReleaseStatus).toHaveBeenCalledWith({ updateId });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5_000, ctx.signal);
  });

  it("resumes polling after an API restart instead of recovery_required", async () => {
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).toContain("system.revert");
    expect(AGENT_RECOVERABLE_ADMIN_JOB_TYPES).toContain("system.converge");
    expect(hasRetainedReleaseAttempt({ type: "system.revert", payload: { updateId } })).toBe(true);
    const attemptId = randomUUID();
    const { ctx, checkpoints } = context(
      { updateId },
      { _releaseAttempt: { updateId, requestedAt: Date.now() - 1_000, attemptId } },
    );
    readReleaseStatus.mockResolvedValue({
      update,
      progress: progress(attemptId, "reverted", new Date().toISOString()),
      open: false,
    });
    await expect(handleSystemRevertJob(ctx, { sleep })).resolves.toMatchObject({
      attemptId,
      outcome: "reverted",
    });
    expect(agentCalls.filter((call) => call.kind === "release.revert")).toHaveLength(0);
    expect(checkpoints).toEqual([]);
  });

  it("takes the outcome of the resolve the agent launched to continue the attempt", async () => {
    const attemptId = randomUUID();
    const requestedAt = Date.now() - 10_000;
    const { ctx } = context(
      { updateId },
      { _releaseAttempt: { updateId, requestedAt, attemptId } },
    );
    readReleaseStatus.mockResolvedValue({
      update,
      progress: progress(randomUUID(), "reverted", new Date().toISOString()),
      open: false,
    });
    await expect(handleSystemRevertJob(ctx, { sleep })).resolves.toMatchObject({
      attemptId,
      outcome: "reverted",
    });
  });

  it("fails with the outcome's banner when the revert does not restore", async () => {
    const { ctx } = context({ updateId });
    readReleaseStatus.mockImplementation(async () => ({
      update,
      progress: {
        ...progress(launchedAttempt.id, "unknown", new Date().toISOString()),
        message: "The helper stopped",
      },
      open: true,
    }));
    const failure = await handleSystemRevertJob(ctx, { sleep }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdminJobFailure);
    expect((failure as InstanceType<typeof AdminJobFailure>).message).toBe(
      "The update's outcome is unknown. Run `openmapx update status` on the host.",
    );
    expect((failure as InstanceType<typeof AdminJobFailure>).result).toEqual({
      updateId,
      attemptId: launchedAttempt.id,
      outcome: "unknown",
    });
  });

  it("stops polling a silent agent after the attempt root's deadline and fails as unknown", async () => {
    const attemptId = randomUUID();
    const requestedAt = 1_800_000_000_000;
    let clock = requestedAt;
    const { ctx } = context(
      { updateId },
      { _releaseAttempt: { updateId, requestedAt, attemptId } },
    );
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    // Each poll waits a minute on the fake clock.
    const tick = vi.fn(async () => {
      clock += 60_000;
    });
    const failure = await handleSystemRevertJob(ctx, { sleep: tick, now: () => clock }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AdminJobFailure);
    expect((failure as InstanceType<typeof AdminJobFailure>).message).toBe(
      "The update's outcome is unknown. Run `openmapx update status` on the host.",
    );
    expect((failure as InstanceType<typeof AdminJobFailure>).result).toEqual({
      updateId,
      attemptId,
      outcome: "unknown",
    });
    // 26 hours of budget plus the grace, one poll per minute.
    expect(clock).toBe(requestedAt + 26 * 3_600_000 + 15 * 60_000);
    const silentLines = vi
      .mocked(ctx.log)
      .mock.calls.filter(([line]) =>
        String(line).startsWith("The operations agent does not answer"),
      );
    // Named again every five minutes while it stays silent.
    expect(silentLines).toHaveLength((26 * 60 + 15) / 5);
  });

  it("bounds the poll from the launch when the agent was asked hours after the request", async () => {
    const requestedAt = 1_800_000_000_000;
    const launchedAt = requestedAt + 5 * 3_600_000;
    let clock = launchedAt;
    // The API stopped after saving the request and resumed five hours later.
    const { ctx, checkpoints } = context(
      { updateId },
      { _releaseAttempt: { updateId, requestedAt } },
    );
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    const tick = vi.fn(async () => {
      clock += 60_000;
    });
    await expect(
      handleSystemRevertJob(ctx, { sleep: tick, now: () => clock }),
    ).rejects.toMatchObject({
      result: { updateId, attemptId: launchedAttempt.id, outcome: "unknown" },
    });
    expect(checkpoints.at(-1)?._releaseAttempt).toEqual({
      updateId,
      requestedAt,
      attemptId: launchedAttempt.id,
      launchedAt,
    });
    expect(clock).toBe(launchedAt + 26 * 3_600_000 + 15 * 60_000);
  });

  it("keeps polling past the request's bound while the launch's bound has not passed", async () => {
    const attemptId = randomUUID();
    const requestedAt = 1_800_000_000_000;
    const launchedAt = requestedAt + 5 * 3_600_000;
    let clock = requestedAt + 26 * 3_600_000 + 15 * 60_000;
    const { ctx } = context(
      { updateId },
      { _releaseAttempt: { updateId, requestedAt, attemptId, launchedAt } },
    );
    readReleaseStatus.mockResolvedValueOnce({ unavailable: true }).mockResolvedValue({
      update,
      progress: progress(attemptId, "reverted", new Date(clock).toISOString()),
      open: false,
    });
    await expect(
      handleSystemRevertJob(ctx, {
        sleep: async () => {
          clock += 60_000;
        },
        now: () => clock,
      }),
    ).resolves.toMatchObject({ attemptId, outcome: "reverted" });
  });

  it("finishes as unknown after the deadline also when the agent answers without an outcome", async () => {
    const attemptId = randomUUID();
    const requestedAt = 1_800_000_000_000;
    let clock = requestedAt + 26 * 3_600_000;
    const { ctx } = context(
      { operation: "finish", updateId },
      { _releaseAttempt: { updateId, requestedAt, attemptId } },
    );
    readReleaseStatus.mockResolvedValue({ update, progress: null, open: true });
    const tick = vi.fn(async () => {
      clock += 5 * 60_000;
    });
    await expect(
      runSystemUpdateFinish(ctx, { sleep: tick, now: () => clock }),
    ).rejects.toMatchObject({
      result: { operation: "finish", updateId, attemptId, outcome: "unknown" },
    });
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("refuses a saved attempt of another update", async () => {
    const { ctx } = context(
      { updateId },
      { _releaseAttempt: { updateId: randomUUID(), requestedAt: Date.now() } },
    );
    await expect(handleSystemRevertJob(ctx, { sleep })).rejects.toBeInstanceOf(AdminJobFailure);
    expect(agentCalls).toEqual([]);
  });
});

describe("finishing an open update", () => {
  it("routes system.update's finish to the agent's release.finish", async () => {
    expect(
      hasRetainedReleaseAttempt({
        type: "system.update",
        payload: { operation: "finish", updateId },
      }),
    ).toBe(true);
    expect(
      hasRetainedReleaseAttempt({ type: "system.update", payload: { operation: "check" } }),
    ).toBe(false);
    readReleaseStatus.mockImplementation(async () => ({
      update,
      progress: progress(launchedAttempt.id, "committed", new Date().toISOString()),
      open: false,
    }));
    const { ctx } = context({ operation: "finish", updateId });
    await expect(runSystemUpdateFinish(ctx, { sleep })).resolves.toEqual({
      operation: "finish",
      updateId,
      attemptId: launchedAttempt.id,
      outcome: "committed",
    });
    expect(agentCalls).toEqual([{ kind: "release.finish", updateId }]);
    agentCalls.length = 0;
    await expect(
      handleSystemUpdateJob(context({ operation: "finish", updateId }).ctx),
    ).resolves.toMatchObject({ operation: "finish", outcome: "committed" });
    expect(agentCalls).toEqual([{ kind: "release.finish", updateId }]);
  });

  it("fails a finish that ends partial with the banner naming the backup", async () => {
    readReleaseStatus.mockImplementation(async () => ({
      update,
      progress: progress(launchedAttempt.id, "partial", new Date().toISOString()),
      open: true,
    }));
    const { ctx } = context({ operation: "finish", updateId });
    await expect(runSystemUpdateFinish(ctx, { sleep })).rejects.toThrow(
      "The update stopped after the database migration. Finish it, or return to 1.0.0 with the backup pre-update-job-0.",
    );
  });
});
