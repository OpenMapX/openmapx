import { afterEach, describe, expect, it, vi } from "vitest";
import { readBackupInventoryPages } from "../backup-inventory";

const executeAndWait = vi.fn();
vi.mock("../ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: (namespace: string, identity: string) => `${namespace}|${identity}`,
  executeAndWait: (...args: unknown[]) => executeAndWait(...args),
}));

const store = {
  warningCount: 1,
  importLeftovers: [],
  lastPrune: null,
  retentionDays: 30,
  verifying: false,
  instanceId: null,
};

function entry(backupId: string, createdAt: string) {
  return { backupId, createdAt, serviceCount: 0, volumeCount: 0, totalBytes: 0 };
}

function page(backups: ReturnType<typeof entry>[], nextCursor: string | null, fields = {}) {
  return { backups, nextCursor, ...store, ...fields };
}

/** Answers each request with the next page. */
function pages(...answers: ReturnType<typeof page>[]) {
  for (const answer of answers) executeAndWait.mockResolvedValueOnce(answer);
}

afterEach(() => {
  executeAndWait.mockReset();
});

describe("reading the backup inventory page by page", () => {
  it("asks from each page's cursor under its own key and merges the pages newest first", async () => {
    pages(
      page(
        [entry("a1", "2026-12-01T00:00:00.000Z"), entry("b1", "2026-12-03T00:00:00.000Z")],
        "b1",
      ),
      page([entry("c1", "2026-12-02T00:00:00.000Z")], null, { warningCount: 2 }),
    );
    const inventory = await readBackupInventoryPages("admin.backup.list", "user:req");
    expect(executeAndWait.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [{ kind: "backup.list" }, "admin.backup.list|user:req:-"],
      [{ kind: "backup.list", cursor: "b1" }, "admin.backup.list|user:req:b1"],
    ]);
    for (const call of executeAndWait.mock.calls)
      expect(call[3]).toEqual({ signal: expect.any(AbortSignal) });
    expect(inventory.backups.map(({ backupId }) => backupId)).toEqual(["b1", "c1", "a1"]);
    // The store-wide fields are the last page's, and no cursor is kept.
    expect(inventory).toMatchObject({ warningCount: 2, retentionDays: 30 });
    expect(inventory).not.toHaveProperty("nextCursor");
  });

  it("keeps local test history after name reuse and ignores a deleted foreign import", async () => {
    const imported = { ...entry("reused", "2026-12-01T00:00:00.000Z"), foreign: true };
    pages(
      page([imported], "reused"),
      page([], null, {
        restoreTests: [{ backup: "removed", excludeFromHealth: true }, { backup: "reused" }],
      }),
    );
    const inventory = await readBackupInventoryPages("admin.backup.list", "id");
    expect(inventory.restoreTests).toEqual([{ backup: "reused" }]);
  });

  it("reads a single page as the whole store", async () => {
    pages(page([], null));
    await expect(readBackupInventoryPages("admin.system.backup.list", "id")).resolves.toEqual({
      backups: [],
      ...store,
    });
    expect(executeAndWait).toHaveBeenCalledTimes(1);
  });

  it("orders backups of the same time by name in code-unit order", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    pages(page([entry("B", at), entry("a", at)], null));
    const { backups } = await readBackupInventoryPages("admin.backup.list", "id");
    expect(backups.map(({ backupId }) => backupId)).toEqual(["B", "a"]);
  });

  it("merges a store that changed between pages as the agent listed it", async () => {
    // b2 was deleted and a0 created before the cursor between the two pages.
    pages(
      page(
        [entry("a1", "2026-12-01T00:00:00.000Z"), entry("b1", "2026-12-02T00:00:00.000Z")],
        "b1",
      ),
      page([entry("c1", "2026-12-03T00:00:00.000Z")], null),
    );
    const { backups } = await readBackupInventoryPages("admin.backup.list", "id");
    expect(backups.map(({ backupId }) => backupId)).toEqual(["c1", "b1", "a1"]);
  });

  it.each([
    [
      "a cursor that does not advance",
      [
        page([entry("b1", "2026-12-01T00:00:00.000Z")], "b1"),
        page([entry("c1", "2026-12-01T00:00:00.000Z")], "b1"),
      ],
    ],
    [
      "an entry at or before the cursor",
      [
        page([entry("b1", "2026-12-01T00:00:00.000Z")], "b1"),
        page([entry("a1", "2026-12-01T00:00:00.000Z")], null),
      ],
    ],
    [
      "a repeated entry",
      [
        page(
          [entry("b1", "2026-12-01T00:00:00.000Z"), entry("b1", "2026-12-01T00:00:00.000Z")],
          null,
        ),
      ],
    ],
    ["a page that names a next page without a backup", [page([], "b1")]],
  ])("fails on %s", async (_case, answers) => {
    pages(...answers);
    await expect(readBackupInventoryPages("admin.backup.list", "id")).rejects.toThrow(
      /Backup inventory/,
    );
  });

  it("fails when a page cannot be read", async () => {
    pages(page([entry("b1", "2026-12-01T00:00:00.000Z")], "b1"));
    executeAndWait.mockRejectedValueOnce(new Error("agent unavailable"));
    await expect(readBackupInventoryPages("admin.backup.list", "id")).rejects.toThrow(
      "agent unavailable",
    );
  });
});
