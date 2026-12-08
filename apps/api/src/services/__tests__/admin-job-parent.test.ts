import { randomUUID } from "node:crypto";
import { releaseHelperDeadlines } from "@openmapx/core/build-artifacts";
import {
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  opsExecutionBudget,
  RELEASE_HELPER_BUDGET_MS,
  RELEASE_HELPER_STOP_GRACE_MS,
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

  it("configuration-mode prepare still requests one hour, release mode 26 hours", () => {
    expect(
      prepareApiJobRoot(job(), "configurationMaintenance.prepare", step, {
        budgetMs: CONFIGURATION_MAINTENANCE_BUDGET_MS,
      }).requestedDeadlineAt - now,
    ).toBe(3_600_000);
    expect(
      prepareApiJobRoot(job(), "configurationMaintenance.prepare", step, {
        budgetMs: RELEASE_MAINTENANCE_BUDGET_MS,
      }).requestedDeadlineAt - now,
    ).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
  });

  it("gives a configuration job without a budget of its own a 26-hour parent", () => {
    const root = prepareApiJobRoot(job(), "configurationMaintenance.prepare", step, {
      budgetMs: CONFIGURATION_MAINTENANCE_BUDGET_MS,
    });
    expect(root.parent.deadlineAt - now).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
  });

  it("leaves a release selection's 26-hour maintenance a helper attempt after its image pull", () => {
    const ctx = job("platform.apply");
    const pull = prepareApiJobRoot(ctx, "release.images.pull", "admin-job.release.images");
    ctx.checkpointResult = { _parentExecution: pull.parent };
    // The pull uses its whole hour before the maintenance is prepared.
    vi.setSystemTime(now + 3_600_000);
    const root = prepareApiJobRoot(ctx, "configurationMaintenance.prepare", step, {
      budgetMs: RELEASE_MAINTENANCE_BUDGET_MS,
    });
    expect(root.requestedDeadlineAt - Date.now()).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
    expect(releaseHelperDeadlines(Date.now(), root.requestedDeadlineAt)).toEqual({
      childDeadlineAt: Date.now() + RELEASE_HELPER_BUDGET_MS,
      stopAt: Date.now() + RELEASE_HELPER_BUDGET_MS + RELEASE_HELPER_STOP_GRACE_MS,
    });
  });

  it("leaves an update's 26-hour maintenance a helper attempt after its pull, backup and preview", () => {
    const ctx = job("system.update");
    ctx.payload = { operation: "apply", workflow: "guarded-release", createBackup: true };
    const pull = prepareApiJobRoot(ctx, "release.images.pull", "admin-job.release.images");
    ctx.checkpointResult = { _parentExecution: pull.parent };
    // The pull and the backup use their whole budgets; the preview takes its ten minutes.
    vi.setSystemTime(
      now +
        opsExecutionBudget("release.images.pull").processMs +
        opsExecutionBudget("backup.create").processMs +
        10 * 60_000,
    );
    const root = prepareApiJobRoot(ctx, "configurationMaintenance.prepare", step, {
      budgetMs: RELEASE_MAINTENANCE_BUDGET_MS,
    });
    expect(root.parent).toEqual(pull.parent);
    expect(root.requestedDeadlineAt - Date.now()).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
    expect(releaseHelperDeadlines(Date.now(), root.requestedDeadlineAt)).toEqual({
      childDeadlineAt: Date.now() + RELEASE_HELPER_BUDGET_MS,
      stopAt: Date.now() + RELEASE_HELPER_BUDGET_MS + RELEASE_HELPER_STOP_GRACE_MS,
    });
  });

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
