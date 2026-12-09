import { beforeEach, describe, expect, it, vi } from "vitest";

const compactErasureJournal = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/erasure-journal", () => ({ compactErasureJournal }));
const readBackupInventoryPages = vi.hoisted(() => vi.fn());
vi.mock("../backup-inventory", () => ({ readBackupInventoryPages }));
vi.mock("../settings", () => ({
  resolveSettingValues: vi.fn(),
  resolveSetting: async () => 30,
}));
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));

const { invalidateBackupInventory } = await import("../backup-status");
const { compactErasureJournalToBackupRetention } = await import("../erasure-journal-retention");

const NOW = new Date("2026-12-10T12:00:00.000Z");
const KEY = new Uint8Array(32);
const run = () =>
  compactErasureJournalToBackupRetention({
    path: "/state/erasure-journal",
    readKey: () => KEY,
    now: () => NOW,
  });

function inventoryRetention(retentionDays: number | null) {
  readBackupInventoryPages.mockResolvedValue({
    backups: [],
    warningCount: 0,
    importLeftovers: [],
    lastPrune: null,
    retentionDays,
    verifying: false,
    instanceId: null,
  });
}

beforeEach(() => {
  invalidateBackupInventory();
  compactErasureJournal.mockReset();
  readBackupInventoryPages.mockReset();
});

describe("compactErasureJournalToBackupRetention", () => {
  it("keeps the agent's retention plus a week", async () => {
    inventoryRetention(14);
    await expect(run()).resolves.toBe(true);
    expect(compactErasureJournal).toHaveBeenCalledWith(
      "/state/erasure-journal",
      KEY,
      new Date(NOW.getTime() - 21 * 86_400_000),
    );
  });

  it("reads the agent's retention at each run", async () => {
    inventoryRetention(14);
    await run();
    invalidateBackupInventory();
    inventoryRetention(60);
    await run();
    expect(compactErasureJournal).toHaveBeenLastCalledWith(
      "/state/erasure-journal",
      KEY,
      new Date(NOW.getTime() - 67 * 86_400_000),
    );
  });

  it("does not compact when the inventory cannot be read", async () => {
    readBackupInventoryPages.mockRejectedValue(new Error("agent unavailable"));
    await expect(run()).resolves.toBe(false);
    expect(compactErasureJournal).not.toHaveBeenCalled();
  });

  it("does not compact when the agent cannot read its configuration", async () => {
    inventoryRetention(null);
    await expect(run()).resolves.toBe(false);
    expect(compactErasureJournal).not.toHaveBeenCalled();
  });
});
