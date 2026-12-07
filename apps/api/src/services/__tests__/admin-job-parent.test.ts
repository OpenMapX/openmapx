import { randomUUID } from "node:crypto";
import {
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  RELEASE_MAINTENANCE_BUDGET_MS,
} from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareApiJobRoot } from "../admin-job-parent";
import type { JobContext } from "../job-runner";

const now = 1_800_000_000_000;
const step = "configuration-maintenance-step";
const job = (): JobContext => ({
  jobId: randomUUID(),
  jobType: "platform.apply",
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
