import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  rowError: null as Error | null,
  platform: undefined as unknown,
  platformError: null as Error | null,
}));
const executeAndWait = vi.hoisted(() => vi.fn());
const readReleaseStatus = vi.hoisted(() => vi.fn());

vi.mock("../update-check-store", () => ({
  readUpdateCheck: async () => {
    if (store.rowError) throw store.rowError;
    return store.row;
  },
  readSavedPlatformConfiguration: async () => {
    if (store.platformError) throw store.platformError;
    return store.platform;
  },
}));
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../ops-client", async (original) => ({
  ...(await original<typeof import("../ops-client")>()),
  createApiOpsClient: () => ({}),
  executeAndWait,
}));

const { readUpdateSummary } = await import("../update-summary");

const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const attempt = new Date("2026-12-08T03:00:00.000Z");
const success = new Date("2026-12-08T03:00:04.000Z");
const update = {
  version: 1,
  updateId,
  from: { releaseId: "release-1" },
  to: { releaseId: "release-2" },
  createdAt: "2026-12-07T20:00:00.000Z",
};
const progress = {
  updateId,
  outcome: "partial",
  phase: "soak",
  updatedAt: "2026-12-07T20:10:00.000Z",
};

beforeEach(() => {
  store.row = {
    lastAttemptAt: attempt,
    lastSuccessAt: success,
    lastError: null,
    lastReportedUpdateId: null,
    resolveOperationKey: null,
  };
  store.rowError = null;
  store.platform = undefined;
  store.platformError = null;
  vi.unstubAllEnvs();
  executeAndWait.mockReset();
  executeAndWait.mockResolvedValue({
    configuredSelector: "stable",
    availableReleaseId: "release-2",
  });
  readReleaseStatus.mockReset();
  readReleaseStatus.mockResolvedValue({ update, progress, open: false });
});

describe("readUpdateSummary", () => {
  it("summarises the last check and the last update", async () => {
    expect(await readUpdateSummary()).toMatchObject({
      lastCheck: { outcome: "succeeded", selector: "stable" },
      lastUpdate: { outcome: "partial" },
    });
    expect(await readUpdateSummary()).toEqual({
      lastCheck: {
        at: attempt.toISOString(),
        outcome: "succeeded",
        selector: "stable",
        releaseId: "release-2",
        lastSuccessAt: success.toISOString(),
        error: null,
      },
      lastUpdate: {
        updateId,
        fromRelease: "release-1",
        toRelease: "release-2",
        outcome: "partial",
        phase: "soak",
        at: "2026-12-07T20:10:00.000Z",
      },
    });
    expect(executeAndWait.mock.calls[0]?.[1]).toEqual({ kind: "release.inspect" });
  });

  it("reports a failed check when the last success is older than the last attempt", async () => {
    const before = new Date(attempt.getTime() - 86_400_000);
    store.row = { ...store.row, lastSuccessAt: before, lastError: "Operation failed (runtime)" };
    expect((await readUpdateSummary()).lastCheck).toMatchObject({
      outcome: "failed",
      lastSuccessAt: before.toISOString(),
      error: "Operation failed (runtime)",
    });
    store.row = { ...store.row, lastSuccessAt: null };
    expect((await readUpdateSummary()).lastCheck).toMatchObject({
      outcome: "failed",
      lastSuccessAt: null,
    });
  });

  it("reports a check still in flight as checking, not as failed", async () => {
    store.row = {
      ...store.row,
      lastSuccessAt: null,
      lastError: null,
      resolveOperationKey: "opk1_t1_retained",
    };
    expect((await readUpdateSummary()).lastCheck?.outcome).toBe("checking");
    const before = new Date(attempt.getTime() - 86_400_000);
    store.row = { ...store.row, lastSuccessAt: before, lastError: "an older failure" };
    expect((await readUpdateSummary()).lastCheck).toMatchObject({
      outcome: "checking",
      lastSuccessAt: before.toISOString(),
      error: "an older failure",
    });
  });

  it("falls back to the saved platform configuration's channel before the environment", async () => {
    executeAndWait.mockResolvedValue({ availableReleaseId: "release-2" });
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    store.platform = {
      version: 1,
      releaseSelector: { source: "database", value: "preview" },
    };
    expect((await readUpdateSummary()).lastCheck?.selector).toBe("preview");
    store.platform = undefined;
    expect((await readUpdateSummary()).lastCheck?.selector).toBe("main");
    store.platformError = new Error("database unavailable");
    expect((await readUpdateSummary()).lastCheck?.selector).toBe("main");
  });

  it("returns the rest of the summary when the check's row cannot be read", async () => {
    store.rowError = new Error("database unavailable");
    const summary = await readUpdateSummary();
    expect(summary).toMatchObject({
      lastCheck: null,
      lastCheckUnreadable: true,
      lastUpdate: { updateId, outcome: "partial" },
    });
  });

  it("does not mark a readable row as unreadable", async () => {
    expect(await readUpdateSummary()).not.toHaveProperty("lastCheckUnreadable");
  });

  it("has no last check before the first attempt", async () => {
    store.row = null;
    expect((await readUpdateSummary()).lastCheck).toBeNull();
  });

  it("leaves the release unknown when the agent's cache cannot be read", async () => {
    executeAndWait.mockRejectedValue(new Error("unavailable"));
    expect((await readUpdateSummary()).lastCheck).toMatchObject({
      outcome: "succeeded",
      releaseId: null,
    });
  });

  it("reads an update without progress at its creation", async () => {
    readReleaseStatus.mockResolvedValue({ update, progress: null, open: true });
    expect((await readUpdateSummary()).lastUpdate).toEqual({
      updateId,
      fromRelease: "release-1",
      toRelease: "release-2",
      outcome: null,
      phase: null,
      at: update.createdAt,
    });
  });

  it("has no last update when none was recorded", async () => {
    readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
    const summary = await readUpdateSummary();
    expect(summary.lastUpdate).toBeNull();
    expect(summary).not.toHaveProperty("lastUpdateUnreadable");
  });

  it("marks an unreadable update status instead of reporting no update", async () => {
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    const summary = await readUpdateSummary();
    expect(summary.lastUpdate).toBeNull();
    expect(summary).toMatchObject({ lastUpdateUnreadable: true });
  });
});
