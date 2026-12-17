import { beforeEach, describe, expect, it, vi } from "vitest";

const compactErasureJournal = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/erasure-journal", () => ({ compactErasureJournal }));
const hostStatus = vi.hoisted(() => vi.fn());
vi.mock("../admin-ops", () => ({ hostStatus }));
vi.mock("../settings", () => ({
  resolveSettingValues: vi.fn(),
  resolveSetting: async () => 30,
}));
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));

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
  hostStatus.mockReturnValue({ backup: { retentionDays } });
}

beforeEach(() => {
  compactErasureJournal.mockReset();
  hostStatus.mockReset();
});

describe("compactErasureJournalToBackupRetention", () => {
  it("keeps the host's retention plus a week", async () => {
    inventoryRetention(14);
    await expect(run()).resolves.toBe(true);
    expect(compactErasureJournal).toHaveBeenCalledWith(
      "/state/erasure-journal",
      KEY,
      new Date(NOW.getTime() - 21 * 86_400_000),
    );
  });

  it("reads the host's retention at each run", async () => {
    inventoryRetention(14);
    await run();

    inventoryRetention(60);
    await run();
    expect(compactErasureJournal).toHaveBeenLastCalledWith(
      "/state/erasure-journal",
      KEY,
      new Date(NOW.getTime() - 67 * 86_400_000),
    );
  });

  it("does not compact when the host snapshot expires", async () => {
    hostStatus.mockReturnValue(null);
    await expect(run()).resolves.toBe(false);
    expect(compactErasureJournal).not.toHaveBeenCalled();
  });

  it("does not compact when the host cannot read its configuration", async () => {
    inventoryRetention(null);
    await expect(run()).resolves.toBe(false);
    expect(compactErasureJournal).not.toHaveBeenCalled();
  });
});
