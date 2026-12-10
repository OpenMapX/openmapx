import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import {
  assertNoPendingRestoreReplay,
  RESTORE_REPLAY_PENDING_MESSAGE,
  RestoreReplayPendingError,
} from "../restore-replay-marker";

/** A tagged-template client answering each query with the next result. */
function fakeSql(results: unknown[][]): { sql: postgres.Sql; queries: string[] } {
  const queries: string[] = [];
  const tag = (strings: TemplateStringsArray) => {
    queries.push(strings.join("?").replace(/\s+/g, " ").trim());
    const next = results.shift();
    if (!next) return Promise.reject(new Error("unexpected query"));
    return Promise.resolve(next);
  };
  return { sql: tag as unknown as postgres.Sql, queries };
}

describe("assertNoPendingRestoreReplay", () => {
  it("refuses to start while the marker exists", async () => {
    const { sql, queries } = fakeSql([[{ present: true }], [{ "?column?": 1 }]]);
    const refusal = assertNoPendingRestoreReplay(sql);
    await expect(refusal).rejects.toThrow(RESTORE_REPLAY_PENDING_MESSAGE);
    await expect(refusal).rejects.toBeInstanceOf(RestoreReplayPendingError);
    expect(queries).toEqual([
      "SELECT to_regclass('public.restore_replay_pending') IS NOT NULL AS present",
      "SELECT 1 FROM public.restore_replay_pending LIMIT 1",
    ]);
  });

  it("passes an empty marker table", async () => {
    const { sql } = fakeSql([[{ present: true }], []]);
    await expect(assertNoPendingRestoreReplay(sql)).resolves.toBeUndefined();
  });

  it("passes a database without the table", async () => {
    const { sql, queries } = fakeSql([[{ present: false }]]);
    await expect(assertNoPendingRestoreReplay(sql)).resolves.toBeUndefined();
    expect(queries).toHaveLength(1);
  });

  it("keeps the message every release prints", () => {
    expect(RESTORE_REPLAY_PENDING_MESSAGE).toBe(
      "This database was restored and the erasure journal has not been replayed. Run `openmapx backup replay-erasures`.",
    );
    expect(new RestoreReplayPendingError().message).toBe(RESTORE_REPLAY_PENDING_MESSAGE);
  });
});
