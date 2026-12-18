import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastReportedUpdateId: string | null;
  resolveOperationKey: string | null;
}
const store = vi.hoisted(() => ({
  row: null as Row | null,
  writes: [] as Partial<Row>[],
  installedAt: null as Date | null,
}));
const attention = vi.hoisted(() => ({
  events: [] as string[],
  stored: [] as string[],
  raiseError: null as Error | null,
}));
const settings = vi.hoisted(() => new Map<string, unknown>());
const host = vi.hoisted(() => ({
  statusError: null as Error | null,
  status: null as Record<string, unknown> | null,
  inspection: null as Record<string, unknown> | null,
}));
const registerPeriodicTask = vi.hoisted(() => vi.fn());

const emptyRow: Row = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastReportedUpdateId: null,
  resolveOperationKey: null,
};

vi.mock("../update-check-store", () => ({
  readUpdateCheck: async () => store.row,
  writeUpdateCheck: async (fields: Partial<Row>) => {
    store.writes.push(fields);
    attention.events.push(`write ${Object.keys(fields).join(",")}`);
    store.row = { ...emptyRow, ...store.row, ...fields };
  },
  readInstalledAt: async () => store.installedAt,
}));
vi.mock("../attention", () => ({
  raiseAttention: async (entry: { key: string }) => {
    if (attention.raiseError) throw attention.raiseError;
    attention.events.push(`raise ${entry.key}`);
    return "inserted";
  },
  resolveAttention: async (key: string) => {
    attention.events.push(`resolve ${key}`);
  },
  listAttentionKeys: async (prefix: string) => {
    attention.events.push(`list ${prefix}`);
    return attention.stored.filter((key) => key.startsWith(prefix));
  },
}));
vi.mock("../settings", () => ({
  resolveSetting: async (key: string) => settings.get(key) ?? true,
}));
vi.mock("../scheduler", () => ({ registerPeriodicTask }));
vi.mock("../release-status", () => ({
  readReleaseStatus: async () =>
    host.statusError
      ? { unavailable: true, unreadable: host.statusError.message === "recovery_required" }
      : (host.status ?? { update: null, progress: null, open: false }),
}));
vi.mock("../admin-ops", () => ({ hostStatus: () => ({ system: { release: host.inspection } }) }));
const { registerUpdateCheck, runUpdateCheck } = await import("../update-check");
const start = new Date("2026-12-08T10:00:00.000Z");
const signal = new AbortController().signal;
const hoursAgo = (hours: number) => new Date(start.getTime() - hours * 3_600_000);
const daysAgo = (days: number) => hoursAgo(days * 24);
const earlier = daysAgo(3);

function row(fields: Partial<Row> = {}): Row {
  return { ...emptyRow, ...fields };
}
/** A check is due: the last attempt is days old and the start spread has passed. */
function due(): void {
  store.row = row({ lastAttemptAt: daysAgo(2), lastSuccessAt: earlier });
  vi.setSystemTime(start.getTime() + 11 * 60_000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  store.row = null;
  store.writes = [];
  settings.clear();
  host.statusError = null;
  host.status = null;
  host.inspection = null;
  store.installedAt = null;
  attention.events = [];
  attention.stored = [];
  attention.raiseError = null;
  registerPeriodicTask.mockReset();
  registerUpdateCheck();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the update's attention items", () => {
  const D = "a".repeat(64);
  const U1 = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  const contained = {
    update: {
      version: 1,
      updateId: U1,
      apiJobId: "job-1",
      maintenanceId: null,
      from: {
        releaseId: "release-1",
        manifestDigest: digest("1"),
        ociDigest: null,
        revisionId: `cfg1_${"A".repeat(43)}`,
        agentImageId: digest("2"),
      },
      to: {
        releaseId: "release-2",
        manifestDigest: digest("3"),
        ociDigest: null,
        imagePrefix: "ghcr.io/openmapx",
        helperImageId: digest("4"),
      },
      backupId: null,
      createdAt: daysAgo(1).toISOString(),
    },
    progress: {
      version: 1,
      updateId: U1,
      attemptId: "1c8f9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70",
      outcome: "contained",
      phase: "verifying",
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: null,
      message: "an image changed",
      services: [],
      updatedAt: daysAgo(1).toISOString(),
    },
    open: false,
  };

  it("derives them on every run, also when no check is due, without the available items", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: hoursAgo(1) });
    host.status = { update: null, progress: null, open: false, engineHolds: [] };
    attention.stored = ["engine-data-format:postgis"];
    await runUpdateCheck({ signal });
    expect(store.writes).toEqual([]);
    expect(attention.events).toContain("resolve platform-update-check-failing");
    expect(attention.events).toContain("resolve engine-data-format:postgis");
    expect(attention.events).not.toContain("list platform-update-available:");
  });

  it("raises a newly published engine hold even after the committed update was reported", async () => {
    store.row = row({ lastReportedUpdateId: U1 });
    host.status = {
      ...contained,
      progress: { ...contained.progress, outcome: "committed" },
    };
    await runUpdateCheck({ signal });
    expect(attention.events).not.toContain("raise engine-data-format:postgis");

    host.status.engineHolds = [
      {
        serviceId: "postgis",
        imageMajor: 19,
        foundMajors: [18],
        heldImage: `ghcr.io/baosystems/postgis:18-3.6@${digest("d")}`,
      },
    ];
    await runUpdateCheck({ signal });
    expect(attention.events).toContain("raise engine-data-format:postgis");
  });

  it("raises the candidate this run's check found and resolves the others", async () => {
    due();
    attention.stored = [`platform-update-available:${"b".repeat(64)}`];
    host.inspection = {
      configuredSelector: "stable",
      availableReleaseId: "release-2",
      availableVersion: "1.1.0",
      availableDigest: D,
      relation: "newer",
    };
    await runUpdateCheck({ signal });
    expect(attention.events).toContain(`resolve platform-update-available:${"b".repeat(64)}`);
    expect(attention.events).toContain(`raise platform-update-available:${D}`);
  });

  it("raises after seven days without a successful check", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: daysAgo(8), lastError: "x" });
    await runUpdateCheck({ signal });
    expect(attention.events).toContain("raise platform-update-check-failing");
  });

  it("raises for a check that never succeeded once the first account is seven days old, also while the update records cannot be read", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastError: "host unavailable" });
    store.installedAt = daysAgo(8);
    host.statusError = new Error("connect ECONNREFUSED");
    await runUpdateCheck({ signal });
    expect(attention.events).toContain("raise platform-update-check-failing");
  });

  it("stores the reported update only after raising its item, and raises it once", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: hoursAgo(1) });
    host.status = contained;
    await runUpdateCheck({ signal });
    const raised = attention.events.indexOf("raise platform-update-failed");
    expect(raised).toBeGreaterThanOrEqual(0);
    expect(attention.events.indexOf("write lastReportedUpdateId")).toBeGreaterThan(raised);
    expect(store.row?.lastReportedUpdateId).toBe(U1);
    attention.events = [];
    await runUpdateCheck({ signal });
    expect(attention.events).not.toContain("raise platform-update-failed");
    expect(attention.events).not.toContain("write lastReportedUpdateId");
  });

  it("does not store the reported update when raising fails", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: hoursAgo(1) });
    host.status = contained;
    attention.raiseError = new Error("database unavailable");
    await expect(runUpdateCheck({ signal })).rejects.toThrow("database unavailable");
    expect(store.row?.lastReportedUpdateId).toBeNull();
  });

  it("derives the items from the update's status and the check alone, reading no job", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: hoursAgo(1) });
    await runUpdateCheck({ signal });
    expect(attention.events).toContain("resolve platform-update-recovery");
    expect(attention.events.some((event) => event.startsWith("raise "))).toBe(false);
  });

  it("raises the unreadable item when the API cannot read the update's files", async () => {
    store.row = row({ lastAttemptAt: hoursAgo(1), lastSuccessAt: hoursAgo(1) });
    host.statusError = new Error("recovery_required");
    await runUpdateCheck({ signal });
    expect(attention.events.filter((event) => !event.startsWith("write"))).toEqual([
      "resolve platform-update-check-failing",
      "raise platform-update-unreadable",
    ]);
  });
});
