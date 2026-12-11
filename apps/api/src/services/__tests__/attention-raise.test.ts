import type { AttentionInput } from "@openmapx/core/api-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db } from "../../db";

const { warn, enqueueNotifications } = vi.hoisted(() => ({
  warn: vi.fn(),
  enqueueNotifications: vi.fn(),
}));
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../app-logger", () => ({ appLogger: { add: warn } }));
vi.mock("../attention-notification-queue", async (original) => ({
  ...(await original<typeof import("../attention-notification-queue")>()),
  enqueueNotifications,
}));

import { type AttentionRaiseOutcome, raiseAttention } from "../attention";

const input: AttentionInput = {
  key: "storage-low:data",
  severity: "warning",
  source: "operations",
  title: "Disk low",
};

function client(outcome: AttentionRaiseOutcome) {
  const raisedAt = "2026-11-25 10:00:00.123456+00";
  const updatedAt = "2026-11-27 08:30:00.456789+00";
  const unsafe = vi.fn().mockResolvedValueOnce([{ outcome }]);
  const savepointSql = {
    unsafe: vi.fn().mockResolvedValue([{ raised_at: raisedAt, updated_at: updatedAt }]),
  };
  const savepoint = vi.fn(async (run: (sql: typeof savepointSql) => Promise<void>) =>
    run(savepointSql),
  );
  const begin = vi.fn(async (run: (sql: unknown) => Promise<unknown>) =>
    run({ unsafe, savepoint }),
  );
  return {
    database: { $client: { begin } } as unknown as typeof db,
    unsafe,
    savepointSql,
    savepoint,
    begin,
    raisedAt,
  };
}

beforeEach(() => vi.resetAllMocks());

describe("raising attention with notification enqueueing", () => {
  it.each([
    ["inserted", {}],
    ["escalated", { escalatedAt: "2026-11-27T08:30:00.456Z" }],
  ] as const)(
    "enqueues %s inside a savepoint in the raising transaction",
    async (outcome, escalation) => {
      const sql = client(outcome);
      expect(await raiseAttention(input, sql.database)).toBe(outcome);
      expect(sql.begin).toHaveBeenCalledOnce();
      expect(sql.savepoint).toHaveBeenCalledOnce();
      expect(enqueueNotifications).toHaveBeenCalledWith(
        sql.savepointSql,
        {
          key: input.key,
          severity: "warning",
          raisedAt: "2026-11-25T10:00:00.123Z",
          ...escalation,
        },
        ["email", "webhook"],
        expect.any(Date),
      );
    },
  );

  it.each(["changed", "unchanged"] as const)("enqueues nothing for %s", async (outcome) => {
    const sql = client(outcome);
    expect(await raiseAttention(input, sql.database)).toBe(outcome);
    expect(sql.savepoint).not.toHaveBeenCalled();
    expect(sql.unsafe).toHaveBeenCalledOnce();
  });

  it("enqueues nothing for information items", async () => {
    const sql = client("inserted");
    await raiseAttention({ ...input, severity: "info" }, sql.database);
    expect(sql.savepoint).not.toHaveBeenCalled();
  });

  it("keeps the raise outcome on enqueue failure and logs only the error class once per key", async () => {
    enqueueNotifications.mockRejectedValue(new Error("secret=https://private.example/token"));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        await raiseAttention(
          { ...input, key: "storage-low:enqueue-failure" },
          client("inserted").database,
        ),
      ).toBe("inserted");
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      level: "warn",
      source: "operations",
      message: "Notification rows for storage-low:enqueue-failure could not be written: Error",
      time: expect.any(Number),
    });
  });

  it("warns again for a key whose enqueueing failed after it had succeeded", async () => {
    const key = "storage-low:enqueue-recovery";
    enqueueNotifications.mockRejectedValueOnce(new Error("first"));
    await raiseAttention({ ...input, key }, client("inserted").database);
    enqueueNotifications.mockResolvedValueOnce(undefined);
    await raiseAttention({ ...input, key }, client("inserted").database);
    enqueueNotifications.mockRejectedValueOnce(new Error("again"));
    await raiseAttention({ ...input, key }, client("inserted").database);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("still shortens and parses inputs before opening a transaction", async () => {
    const sql = client("unchanged");
    await raiseAttention(
      { ...input, title: "x".repeat(201), detail: "y".repeat(2001) },
      sql.database,
    );
    expect(sql.unsafe.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([`${"x".repeat(199)}…`, `${"y".repeat(1999)}…`]),
    );
    const invalid = client("inserted");
    await expect(raiseAttention({ ...input, key: "bad/key" }, invalid.database)).rejects.toThrow();
    expect(invalid.begin).not.toHaveBeenCalled();
  });
});
