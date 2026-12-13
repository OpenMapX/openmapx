import { randomUUID } from "node:crypto";
import {
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  opsExecutionBudget,
  RELEASE_MAINTENANCE_BUDGET_MS,
} from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareApiJobRoot } from "../admin-job-parent";
import type { JobContext } from "../job-runner";

const now = 1_800_000_000_000;
const step = "configuration-maintenance-step";
const job = (jobType: JobContext["jobType"] = "configuration.apply"): JobContext => ({
  jobId: randomUUID(),
  jobType,
  execution: { owner: randomUUID(), version: 1 },
  payload: {},
  signal: new AbortController().signal,
  checkpoint: async () => {},
  log: async () => {},
  setProgress: async () => {},
});

describe("the API's maintenance root deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["configuration.apply", "platform.apply"] as const)(
    "limits %s to a configuration maintenance, including a request for a longer deadline",
    (type) => {
      const root = prepareApiJobRoot(job(type), "configurationMaintenance.prepare", step, {
        budgetMs: RELEASE_MAINTENANCE_BUDGET_MS,
      });
      expect(root.parent.deadlineAt - now).toBe(CONFIGURATION_MAINTENANCE_BUDGET_MS);
      expect(root.requestedDeadlineAt).toBe(root.parent.deadlineAt);
    },
  );

  it("bounds an update check's parent by its manifest resolve and inspection", () => {
    const ctx = job("system.update");
    ctx.payload = { operation: "check" };
    const resolve = prepareApiJobRoot(ctx, "release.resolve", "admin-job.release.resolve");
    const resolveMs = opsExecutionBudget("release.resolve").processMs,
      inspectMs = opsExecutionBudget("release.inspect").processMs;
    expect(resolve.parent.deadlineAt - now).toBe(resolveMs + inspectMs + 60_000);
    expect(resolve.requestedDeadlineAt - now).toBe(resolveMs);
    ctx.checkpointResult = { _parentExecution: resolve.parent };
    // The resolve uses its whole budget; the inspection still gets its own.
    vi.setSystemTime(now + resolveMs);
    const inspect = prepareApiJobRoot(ctx, "release.inspect", "admin-job.release.inspect");
    expect(inspect.parent).toEqual(resolve.parent);
    expect(inspect.requestedDeadlineAt - Date.now()).toBe(inspectMs);
  });

  it.each(["backup.operation.run", "backup.schedule.run"] as const)(
    "leaves a %s job's backup its whole twelve hours after the backup listing",
    (jobType) => {
      const ctx = job(jobType);
      const list = prepareApiJobRoot(ctx, "backup.list", "admin-job.backup.list");
      expect(list.parent.deadlineAt - now).toBe(12 * 3_600_000 + 5 * 60_000);
      ctx.checkpointResult = { _parentExecution: list.parent };
      vi.setSystemTime(now + opsExecutionBudget("backup.list").processMs);
      const root = prepareApiJobRoot(ctx, "backup.create", "admin-job.backup.create");
      expect(root.parent).toEqual(list.parent);
      expect(root.requestedDeadlineAt - Date.now()).toBe(12 * 3_600_000);
    },
  );

  it("never requests past the retained parent", () => {
    const ctx = job();
    ctx.checkpointResult = {
      _parentExecution: {
        operationKey: `opk1_${"p".repeat(32)}`,
        fingerprint: "f".repeat(64),
        deadlineAt: now + 2 * 3_600_000,
      },
    };
    expect(
      prepareApiJobRoot(ctx, "configurationMaintenance.prepare", step, {
        budgetMs: RELEASE_MAINTENANCE_BUDGET_MS,
      }).requestedDeadlineAt,
    ).toBe(now + 2 * 3_600_000);
  });
});
