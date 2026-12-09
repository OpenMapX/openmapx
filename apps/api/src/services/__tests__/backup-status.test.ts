import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executeAndWait = vi.fn();
vi.mock("../ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: (namespace: string, identity: string) => `${namespace}|${identity}`,
  executeAndWait: (...args: unknown[]) => executeAndWait(...args),
}));
const resolveSettingValues = vi.fn();
vi.mock("../settings", () => ({
  resolveSettingValues: (...args: unknown[]) => resolveSettingValues(...args),
}));

const {
  BACKUP_INVENTORY_CACHE_MS,
  invalidateBackupInventory,
  readBackupInventory,
  readBackupSettings,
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
