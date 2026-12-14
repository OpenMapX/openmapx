import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executeAndWait = vi.fn();
vi.mock("../ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: (namespace: string, identity: string) => `${namespace}|${identity}`,
  executeAndWait: (...args: unknown[]) => executeAndWait(...args),
}));
const resolveSettingValues = vi.fn();
const resolveSetting = vi.fn();
vi.mock("../settings", () => ({
  resolveSettingValues: (...args: unknown[]) => resolveSettingValues(...args),
  resolveSetting: (...args: unknown[]) => resolveSetting(...args),
}));
/** The stored settings rows a keyed select answers with. */
const stored = vi.hoisted(() => ({ rows: [] as Array<{ key: string; value: unknown }> }));
vi.mock("../../db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => stored.rows }) }),
  },
}));
const jobReads = vi.hoisted(() => ({
  readActiveBackupJob: vi.fn(),
  readLastCreateRun: vi.fn(),
  readLastFailedCreateAt: vi.fn(),
  readStaleFallbackSince: vi.fn(),
  readRecentScheduledRuns: vi.fn(),
  readActiveVerification: vi.fn(),
}));
vi.mock("../backup-job-reads", () => ({ ...jobReads, SCHEDULED_RUNS_READ: 8 }));
const { processLogger } = vi.hoisted(() => ({
  processLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../process-logger", () => ({ processLogger }));
const readStorageStatus = vi.fn();
vi.mock("../storage-status", () => ({
  readStorageStatus: (...args: unknown[]) => readStorageStatus(...args),
}));

const {
  BACKUP_INVENTORY_CACHE_MS,
  cachedBackupExportInventory,
  invalidateBackupInventory,
  readAdminBackupStatus,
  readBackupInventory,
  readBackupRetentionDays,
  readBackupSettings,
  readBackupSummary,
} = await import("../backup-status");

function page(backupIds: string[]) {
  return {
    backups: backupIds.map((backupId) => ({
      backupId,
      createdAt: "2026-12-01T04:23:00.000Z",
      serviceCount: 0,
      volumeCount: 0,
      totalBytes: 0,
    })),
    nextCursor: null,
    warningCount: 0,
    importLeftovers: [],
    lastPrune: null,
    retentionDays: 30,
    verifying: false,
    instanceId: null,
  };
}

const listCalls = () =>
  executeAndWait.mock.calls.filter((call) => (call[1] as { kind: string }).kind === "backup.list");

beforeEach(() => {
  invalidateBackupInventory();
  executeAndWait.mockReset();
  executeAndWait.mockImplementation(async () => page(["b1"]));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the backup inventory cache", () => {
  it("only exposes recipients with their current cached instance without contacting the agent", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T05:00:00.000Z") });
    const snapshot = {
      instanceId: "11111111-1111-4111-8111-111111111111",
      recipients: [`age1${"q".repeat(58)}`],
    };
    executeAndWait.mockResolvedValue({ ...page([]), ...snapshot });
    expect(cachedBackupExportInventory()).toBeNull();
    await readBackupInventory();
    expect(cachedBackupExportInventory()).toEqual(snapshot);
    invalidateBackupInventory();
    expect(cachedBackupExportInventory()).toBeNull();
    await readBackupInventory();
    vi.setSystemTime(Date.now() + BACKUP_INVENTORY_CACHE_MS + 1);
    expect(cachedBackupExportInventory()).toBeNull();
    expect(listCalls()).toHaveLength(2);
  });

  it("shares one in-flight read and refreshes after invalidation", async () => {
    await Promise.all([readBackupInventory(), readBackupInventory()]);
    expect(listCalls()).toHaveLength(1);
    invalidateBackupInventory();
    await readBackupInventory();
    expect(listCalls()).toHaveLength(2);
  });

  it("reads under the inventory namespace with a fresh key each time", async () => {
    await readBackupInventory();
    invalidateBackupInventory();
    await readBackupInventory();
    const keys = listCalls().map((call) => call[2] as string);
    for (const key of keys) expect(key).toMatch(/^backups\.inventory\|[0-9a-f-]{36}:-$/);
    expect(new Set(keys).size).toBe(2);
  });

  it("answers from the cache within its age and reads again after it", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T05:00:00.000Z") });
    await readBackupInventory();
    vi.setSystemTime(Date.now() + BACKUP_INVENTORY_CACHE_MS - 1);
    await readBackupInventory();
    expect(listCalls()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2);
    await readBackupInventory();
    expect(listCalls()).toHaveLength(2);
  });

  it("always reads afresh with a maximum age of 0", async () => {
    await readBackupInventory();
    await expect(readBackupInventory({ maxAgeMs: 0 })).resolves.toMatchObject({
      backups: [{ backupId: "b1" }],
    });
    expect(listCalls()).toHaveLength(2);
  });

  it("does not keep a read that an invalidation overtook", async () => {
    const first = Promise.withResolvers<ReturnType<typeof page>>();
    executeAndWait.mockImplementationOnce(() => first.promise);
    const stale = readBackupInventory();
    invalidateBackupInventory();
    executeAndWait.mockImplementation(async () => page(["b1", "b2"]));
    const fresh = readBackupInventory();
    first.resolve(page(["b1"]));
    await expect(stale).resolves.toMatchObject({ backups: [{ backupId: "b1" }] });
    await expect(fresh).resolves.toMatchObject({
      backups: [{ backupId: "b1" }, { backupId: "b2" }],
    });
    await expect(readBackupInventory()).resolves.toMatchObject({
      backups: [{ backupId: "b1" }, { backupId: "b2" }],
    });
    expect(listCalls()).toHaveLength(2);
  });

  it("drops cached host evidence on a failed refresh, even if an older read finishes late", async () => {
    await readBackupInventory();
    const older = Promise.withResolvers<ReturnType<typeof page>>();
    executeAndWait.mockImplementationOnce(() => older.promise);
    const stale = readBackupInventory({ maxAgeMs: 0 });
    executeAndWait.mockRejectedValueOnce(new Error("agent unavailable"));
    await expect(readBackupInventory({ maxAgeMs: 0 })).rejects.toThrow("agent unavailable");
    expect(cachedBackupExportInventory()).toBeNull();
    older.resolve(page(["b1"]));
    await stale;
    expect(cachedBackupExportInventory()).toBeNull();
  });

  it("keeps no failed read", async () => {
    executeAndWait.mockRejectedValueOnce(new Error("agent unavailable"));
    await expect(readBackupInventory()).rejects.toThrow("agent unavailable");
    await expect(readBackupInventory()).resolves.toMatchObject({ backups: [{ backupId: "b1" }] });
    expect(listCalls()).toHaveLength(2);
  });
});

describe("the backup settings", () => {
  it("reads the five settings at once", async () => {
    resolveSettingValues.mockResolvedValueOnce({
      "backups.scheduleEnabled": true,
      "backups.scheduleTime": "",
      "backups.keepLocal": 3,
      "backups.keepOffHost": 14,
      "backups.verifyWeekly": false,
    });
    await expect(readBackupSettings()).resolves.toEqual({
      scheduleEnabled: true,
      scheduleTime: "",
      keepLocal: 3,
      keepOffHost: 14,
      verifyWeekly: false,
    });
  });
});

const GiB = 2 ** 30;
const NOW = "2026-12-10T12:00:00.000Z";
const T1 = "2026-12-08T04:00:00.000Z";
const T2 = "2026-12-09T04:00:00.000Z";

interface EntrySketch {
  backupId: string;
  scope?: string;
  createdAt?: string;
  totalBytes: number;
  foreign?: boolean;
  corrupt?: boolean;
  restorable?: boolean;
}

function entryOf(sketch: EntrySketch) {
  if (sketch.corrupt)
    return {
      backupId: sketch.backupId,
      createdAt: sketch.createdAt ?? "1970-01-01T00:00:00.000Z",
      serviceCount: 0,
      volumeCount: 0,
      totalBytes: sketch.totalBytes,
      corrupt: true,
      corruptReason: "missing_file",
    };
  return {
    backupId: sketch.backupId,
    foreign: sketch.foreign,
    createdAt: sketch.createdAt ?? T1,
    expiresAt: "2027-01-08T04:00:00.000Z",
    release: null,
    manifestDigest: "a".repeat(64),
    formatVersion: 1,
    scope: sketch.scope ?? "instance",
    labels: { "openmapx.purpose": "scheduled" },
    components: [],
    extensions: [],
    checks: { integrity: null, restoreTest: null },
    restorable: sketch.restorable ?? true,
    serviceCount: 1,
    volumeCount: 0,
    totalBytes: sketch.totalBytes,
  };
}

function inventory(entries: EntrySketch[], store: Record<string, unknown> = {}) {
  executeAndWait.mockImplementation(async () => ({
    ...page([]),
    ...store,
    backups: entries.map(entryOf),
  }));
}

function settings(values: Record<string, unknown> = {}) {
  resolveSettingValues.mockResolvedValue({
    "backups.scheduleEnabled": true,
    "backups.scheduleTime": "",
    "backups.keepLocal": 7,
    "backups.keepOffHost": 30,
    "backups.verifyWeekly": true,
    ...values,
  });
}

function storage(
  status: { filesystems: Array<Record<string, unknown>> } | { unavailable: string },
) {
  readStorageStatus.mockResolvedValue(
    "unavailable" in status
      ? status
      : {
          measuredAt: NOW,
          filesystems: status.filesystems.map((filesystem) => ({
            totalInodes: null,
            freeInodes: null,
            sharedWith: [],
            ...filesystem,
          })),
        },
  );
}

describe("the backup summary and status", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
    settings();
    storage({ unavailable: "unreachable" });
    jobReads.readActiveBackupJob.mockResolvedValue(null);
    jobReads.readLastCreateRun.mockResolvedValue(null);
    jobReads.readLastFailedCreateAt.mockResolvedValue(null);
    jobReads.readStaleFallbackSince.mockResolvedValue(null);
    jobReads.readRecentScheduledRuns.mockResolvedValue([]);
    jobReads.readActiveVerification.mockResolvedValue(null);
  });

  it("counts foreign storage without reporting it as a local success", async () => {
    inventory([
      { backupId: "import", foreign: true, createdAt: T2, totalBytes: 200 },
      { backupId: "local", createdAt: T1, totalBytes: 100 },
    ]);
    await expect(readBackupSummary()).resolves.toMatchObject({
      lastSucceededAt: T1,
      newestInstanceBytes: 100,
      count: 2,
      totalBytes: 300,
    });
  });

  it("summarises the inventory and the next slot", async () => {
    inventory([
      { backupId: "s2", scope: "instance", createdAt: T2, totalBytes: 200 },
      { backupId: "s1", scope: "instance", createdAt: T1, totalBytes: 100 },
      { backupId: "c", corrupt: true, totalBytes: 0 },
    ]);
    await expect(readBackupSummary()).resolves.toEqual({
      lastSucceededAt: T2,
      lastFailedAt: null,
      count: 2,
      totalBytes: 300,
      newestInstanceBytes: 200,
      schedule: expect.stringMatching(/T04:\d{2}:00\.000Z$/),
    });
  });

  it("takes the newest instance backup's size and the newest failed create", async () => {
    inventory([
      { backupId: "pre-update-x", scope: "services", createdAt: T2, totalBytes: 50 },
      { backupId: "s1", scope: "instance", createdAt: T1, totalBytes: 100 },
    ]);
    jobReads.readLastFailedCreateAt.mockResolvedValue("2026-12-09T05:00:00.000Z");
    await expect(readBackupSummary()).resolves.toMatchObject({
      lastSucceededAt: T2,
      lastFailedAt: "2026-12-09T05:00:00.000Z",
      newestInstanceBytes: 100,
    });
  });

  it("reports the schedule as null when it is off", async () => {
    inventory([]);
    settings({ "backups.scheduleEnabled": false });
    expect((await readBackupSummary()).schedule).toBeNull();
  });

  it("reports a shared device's entry as the backups filesystem", async () => {
    inventory([]);
    storage({
      filesystems: [
        {
          id: "data",
          sharedWith: ["backups", "state", "docker"],
          freeBytes: 50 * GiB,
          totalBytes: 100 * GiB,
          level: "ok",
        },
      ],
    });
    expect((await readAdminBackupStatus()).backupsFilesystem).toEqual({
      freeBytes: 50 * GiB,
      totalBytes: 100 * GiB,
      level: "ok",
    });
  });

  it("reports no backups filesystem when storage cannot be read or none covers backups", async () => {
    inventory([]);
    expect((await readAdminBackupStatus()).backupsFilesystem).toBeNull();
    storage({
      filesystems: [{ id: "data", freeBytes: 1, totalBytes: 2, level: "critical" }],
    });
    expect((await readAdminBackupStatus()).backupsFilesystem).toBeNull();
  });

  it("states the schedule, the last run, the last prune, the slot holder and the stale reading", async () => {
    inventory(
      [
        { backupId: "s1", scope: "instance", createdAt: "2026-12-07T04:00:00.000Z", totalBytes: 9 },
        {
          backupId: "s0",
          scope: "instance",
          createdAt: "2026-12-09T04:00:00.000Z",
          totalBytes: 9,
          restorable: false,
        },
      ],
      {
        lastPrune: { at: "2026-12-10T03:00:00.000Z", ok: false, problems: ["old-1"] },
        verifying: true,
        restoreTests: [
          {
            at: "2026-12-03T05:00:00.000Z",
            backup: "s-old",
            ok: true,
            durationMs: 1000,
            skipped: null,
            message: null,
          },
          {
            at: "2026-12-08T05:00:00.000Z",
            backup: "s-gone",
            ok: false,
            durationMs: 2000,
            skipped: null,
            message: "pg_restore exited with code 1",
            reason: "restore_failed",
          },
        ],
      },
    );
    const verification = {
      jobId: "job-verify",
      name: "s1",
      level: "restore",
      status: "running",
      startedAt: "2026-12-10T11:00:00.000Z",
    };
    jobReads.readActiveVerification.mockResolvedValue(verification);
    settings({ "backups.scheduleTime": "02:30" });
    const lastRun = {
      jobId: "job-run",
      type: "backup.schedule.run",
      outcome: "failed",
      at: "2026-12-10T02:45:00.000Z",
    };
    const slotHolder = {
      jobId: "job-verify",
      type: "backup.verify.run",
      operation: null,
      status: "running",
      startedAt: "2026-12-10T11:00:00.000Z",
    };
    jobReads.readLastCreateRun.mockResolvedValue(lastRun);
    jobReads.readActiveBackupJob.mockResolvedValue(slotHolder);
    jobReads.readLastFailedCreateAt.mockResolvedValue(lastRun.at);
    await expect(readAdminBackupStatus()).resolves.toEqual({
      lastSucceededAt: "2026-12-09T04:00:00.000Z",
      lastInstanceBackupAt: "2026-12-07T04:00:00.000Z",
      lastFailedAt: lastRun.at,
      lastRun,
      scheduleEnabled: true,
      scheduleTime: "02:30",
      nextScheduledAt: "2026-12-11T02:30:00.000Z",
      backupsFilesystem: null,
      lastPrune: { at: "2026-12-10T03:00:00.000Z", ok: false, problems: ["old-1"] },
      stale: { severity: "warning", since: "2026-12-07T04:00:00.000Z" },
      slotHolder,
      verifyWeekly: true,
      verification,
      verifying: true,
      // The newest test, though the backup it tested is gone.
      lastRestoreTest: {
        at: "2026-12-08T05:00:00.000Z",
        backup: "s-gone",
        ok: false,
        durationMs: 2000,
        skipped: null,
        message: "pg_restore exited with code 1",
        reason: "restore_failed",
      },
      count: 2,
      totalBytes: 18,
      inventoryAvailable: true,
    });
    expect(jobReads.readRecentScheduledRuns).toHaveBeenCalledWith(8);
  });

  it("reads an instance that never made a backup as stale from the fallback time, but not with the schedule off", async () => {
    inventory([]);
    jobReads.readStaleFallbackSince.mockResolvedValue("2026-12-01T00:00:00.000Z");
    expect((await readAdminBackupStatus()).stale).toEqual({
      severity: "critical",
      since: "2026-12-01T00:00:00.000Z",
    });
    settings({ "backups.scheduleEnabled": false });
    await expect(readAdminBackupStatus()).resolves.toMatchObject({
      stale: null,
      nextScheduledAt: null,
      scheduleEnabled: false,
    });
  });

  it("raises nothing while the schedule, switched on over old job history, is young", async () => {
    inventory([]);
    jobReads.readStaleFallbackSince.mockResolvedValue("2026-12-10T11:00:00.000Z");
    expect((await readAdminBackupStatus()).stale).toBeNull();
  });

  it("reads a fresh instance as not stale and names its first slot after the install", async () => {
    settings({ "backups.scheduleTime": "04:00" });
    inventory([]);
    jobReads.readStaleFallbackSince.mockResolvedValue("2026-12-10T11:30:00.000Z");
    await expect(readAdminBackupStatus()).resolves.toMatchObject({
      stale: null,
      nextScheduledAt: "2026-12-11T04:00:00.000Z",
    });
  });

  it("keeps the database fields when the agent cannot list the store", async () => {
    executeAndWait.mockRejectedValue(new Error("agent unavailable"));
    settings({ "backups.scheduleTime": "02:30", "backups.verifyWeekly": false });
    const slotHolder = {
      jobId: "job-run",
      type: "backup.schedule.run",
      operation: null,
      status: "running",
      startedAt: "2026-12-10T02:30:00.000Z",
    };
    const lastRun = {
      jobId: "job-old",
      type: "backup.schedule.run",
      outcome: "succeeded",
      at: "2026-12-09T03:00:00.000Z",
    };
    jobReads.readActiveBackupJob.mockResolvedValue(slotHolder);
    jobReads.readLastCreateRun.mockResolvedValue(lastRun);
    jobReads.readStaleFallbackSince.mockResolvedValue("2026-12-01T00:00:00.000Z");
    await expect(readAdminBackupStatus()).resolves.toEqual({
      lastSucceededAt: null,
      lastInstanceBackupAt: null,
      lastFailedAt: null,
      lastRun,
      scheduleEnabled: true,
      scheduleTime: "02:30",
      nextScheduledAt: "2026-12-11T02:30:00.000Z",
      backupsFilesystem: null,
      lastPrune: null,
      stale: null,
      slotHolder,
      verifyWeekly: false,
      verification: null,
      verifying: null,
      lastRestoreTest: null,
      count: null,
      totalBytes: null,
      inventoryAvailable: false,
    });
    settings();
    expect((await readAdminBackupStatus()).nextScheduledAt).toBeNull();
    await expect(readBackupSummary()).rejects.toThrow("agent unavailable");
  });

  it("fails when the database does not answer", async () => {
    jobReads.readActiveBackupJob.mockRejectedValue(new Error("database unavailable"));
    inventory([]);
    await expect(readAdminBackupStatus()).rejects.toThrow("database unavailable");
  });
});

describe("the applied backup retention", () => {
  const ENV = "RETENTION_BACKUP_DAYS";

  beforeEach(() => {
    stored.rows = [];
    resolveSetting.mockReset();
    resolveSetting.mockImplementation(async () => Number(process.env[ENV] || 30));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function storedPlatform(value: unknown) {
    stored.rows = [{ key: "platform.configuration", value }];
  }

  it("takes the retention from the agent, and from the saved configuration when the agent is unreachable", async () => {
    inventory([], { retentionDays: 60 });
    vi.stubEnv(ENV, "30");
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 60, source: "agent" });
    invalidateBackupInventory();
    executeAndWait.mockRejectedValue(new Error("agent unavailable"));
    storedPlatform({ version: 1, backupRetentionDays: { source: "database", value: 45 } });
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 45, source: "configuration" });
  });

  it("falls back to the host default when no value is adopted or the agent cannot read the configuration", async () => {
    vi.stubEnv(ENV, "21");
    inventory([], { retentionDays: null });
    storedPlatform({ version: 1, backupRetentionDays: { source: "host" } });
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 21, source: "configuration" });
    expect(processLogger.warn).not.toHaveBeenCalled();
    storedPlatform({ version: 2 });
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 21, source: "configuration" });
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 21, source: "configuration" });
    expect(resolveSetting).toHaveBeenCalledWith("retention.backupDays", expect.anything());
    expect(processLogger.warn).toHaveBeenCalledTimes(1);
    expect(processLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ setting: "platform.configuration" }),
      expect.any(String),
    );
  });

  it("asks a failing agent at most once a minute", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T05:00:00.000Z"), toFake: ["Date"] });
    executeAndWait.mockRejectedValue(new Error("agent unavailable"));
    await readBackupRetentionDays();
    await readBackupRetentionDays();
    expect(listCalls()).toHaveLength(1);
    vi.setSystemTime(Date.now() + BACKUP_INVENTORY_CACHE_MS);
    executeAndWait.mockImplementation(async () => ({ ...page([]), retentionDays: 60 }));
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 60, source: "agent" });
    expect(listCalls()).toHaveLength(2);
  });

  it("ignores an unavailable retention reading overtaken by invalidation", async () => {
    executeAndWait.mockRejectedValueOnce(new Error("offline"));
    const pending = readBackupRetentionDays();
    invalidateBackupInventory();
    await pending;
    executeAndWait.mockResolvedValueOnce({ ...page([]), retentionDays: 60 });
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 60, source: "agent" });
  });

  it("asks again at once after an invalidation", async () => {
    executeAndWait.mockImplementation(async () => ({ ...page([]), retentionDays: null }));
    await readBackupRetentionDays();
    await readBackupRetentionDays();
    expect(listCalls()).toHaveLength(1);
    invalidateBackupInventory();
    executeAndWait.mockImplementation(async () => ({ ...page([]), retentionDays: 60 }));
    await expect(readBackupRetentionDays()).resolves.toEqual({ days: 60, source: "agent" });
    expect(listCalls()).toHaveLength(2);
  });

  it("does not wait for a hanging agent again within a minute of giving up", async () => {
    vi.useFakeTimers();
    executeAndWait.mockImplementation(() => new Promise(() => {}));
    const first = readBackupRetentionDays();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toEqual({ days: 30, source: "configuration" });
    let settled = false;
    const second = readBackupRetentionDays().then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await expect(second).resolves.toEqual({ days: 30, source: "configuration" });
    expect(listCalls()).toHaveLength(1);
  });

  it("answers from the cached inventory", async () => {
    inventory([], { retentionDays: 60 });
    await readBackupInventory();
    await readBackupRetentionDays();
    expect(listCalls()).toHaveLength(1);
  });

  it("gives up on the agent after five seconds", async () => {
    vi.useFakeTimers();
    executeAndWait.mockImplementation(() => new Promise(() => {}));
    storedPlatform({ version: 1, backupRetentionDays: { source: "database", value: 45 } });
    const read = readBackupRetentionDays();
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void read.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toEqual({ days: 45, source: "configuration" });
  });

  it("reads the saved configuration and the host default from the given database", async () => {
    executeAndWait.mockRejectedValue(new Error("agent unavailable"));
    await expect(readBackupRetentionDays({ database: null })).resolves.toEqual({
      days: 30,
      source: "configuration",
    });
    expect(resolveSetting).toHaveBeenCalledWith("retention.backupDays", { database: null });
  });
});
