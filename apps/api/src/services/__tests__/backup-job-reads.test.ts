import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A stand-in for the query builder: each select records its columns, table,
 * `where` and `orderBy`, and answers with the rows next in line when it
 * started, whether it ends in `limit` or is awaited directly.
 */
interface RecordedQuery {
  columns: Record<string, unknown>;
  table?: unknown;
  where?: unknown;
  orderBy: unknown[];
  limit?: number;
}
const recorded = vi.hoisted(() => ({
  queries: [] as RecordedQuery[],
  rows: [] as unknown[][],
}));
vi.mock("../../db", async (importOriginal) => {
  const select = (columns: Record<string, unknown>) => {
    const query: RecordedQuery = { columns, orderBy: [] };
    recorded.queries.push(query);
    const rows = recorded.rows.shift() ?? [];
    const answer = () => Promise.resolve(rows);
    const chain = {
      from: (table: unknown) => {
        query.table = table;
        return chain;
      },
      where: (condition: unknown) => {
        query.where = condition;
        return chain;
      },
      orderBy: (...order: unknown[]) => {
        query.orderBy = order;
        return chain;
      },
      limit: (limit: number) => {
        query.limit = limit;
        return answer();
      },
      // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; the stand-in must mirror that.
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (error: unknown) => unknown) =>
        answer().then(onFulfilled, onRejected),
    };
    return chain;
  };
  return { ...(await importOriginal<Record<string, unknown>>()), db: { select } };
});

const {
  readActiveBackupJob,
  readActiveVerification,
  readFailedCopyCount,
  readFailedRetentionDeletesSince,
  readLastCopyRun,
  readLastCreateRun,
  readLastFailedCreateAt,
  readOldestJobCreatedAt,
  readRecentCopyRuns,
  readRestoreVerifyRunsSince,
  readStaleFallbackSince,
} = await import("../backup-job-reads");
const { readScheduleObservation } = await import("../backup-schedule-observation");

const rendered = (fragment: unknown) => new PgDialect().sqlToQuery(fragment as SQL);
const only = () => {
  expect(recorded.queries).toHaveLength(1);
  return recorded.queries[0] as RecordedQuery;
};

beforeEach(() => {
  recorded.queries = [];
  recorded.rows = [];
});

describe("readFailedRetentionDeletesSince", () => {
  it("reads the names of failed retention deletes finished since the time", async () => {
    recorded.rows = [[{ name: "scheduled-01" }, { name: null }, { name: "scheduled-02" }]];
    await expect(
      readFailedRetentionDeletesSince(new Date("2026-12-10T11:00:00.000Z")),
    ).resolves.toEqual(["scheduled-01", "scheduled-02"]);
    const query = only();
    expect(rendered(query.columns.name).sql).toBe(`"admin_job"."payload"->>'name'`);
    const where = rendered(query.where);
    expect(where.sql).toContain(`"admin_job"."type" = $1`);
    expect(where.sql).toContain(`"admin_job"."status" = $2`);
    expect(where.sql).toContain(`"admin_job"."payload"->>'operation' = 'delete'`);
    expect(where.sql).toContain(`"admin_job"."payload"->>'reason' = 'retention'`);
    expect(where.sql).toContain(`"admin_job"."finished_at" >= $3`);
    expect(where.params.slice(0, 2)).toEqual(["backup.operation.run", "failed"]);
    expect(String(where.params[2])).toContain("2026-12-10T11:00:00.000Z");
  });
});

describe("readFailedCopyCount", () => {
  it("counts failed copies of the name, passing over those an interruption cut short", async () => {
    recorded.rows = [[{ failed: 2 }], []];
    await expect(readFailedCopyCount("scheduled-01")).resolves.toBe(2);
    await expect(readFailedCopyCount("scheduled-01")).resolves.toBe(0);
    const [query] = recorded.queries;
    const where = rendered(query?.where);
    expect(where.sql).toContain(`"admin_job"."type" = $1`);
    expect(where.sql).toContain(`"admin_job"."status" = $2`);
    expect(where.sql).toContain(`"admin_job"."payload"->>'name' = $3`);
    expect(where.sql).toContain(
      `("admin_job"."error" is null or not "admin_job"."error" IN ($4, $5, $6, $7, $8))`,
    );
    expect(where.params).toEqual([
      "backup.copy.run",
      "failed",
      "scheduled-01",
      "interrupted by backup replacement",
      "interrupted by restart",
      "interrupted by update",
      "interrupted by handoff",
      "interrupted by deletion",
    ]);
  });
});

describe("readRecentCopyRuns", () => {
  it("reads finished copies newest first with their errors", async () => {
    recorded.rows = [
      [{ status: "failed", error: "Denied", finishedAt: new Date("2026-12-09T05:00:00.000Z") }],
    ];
    await expect(readRecentCopyRuns(8)).resolves.toEqual([
      { status: "failed", error: "Denied", finishedAt: "2026-12-09T05:00:00.000Z" },
    ]);
    const query = only();
    expect(query.limit).toBe(8);
    const where = rendered(query.where);
    expect(where.sql).toContain(`"admin_job"."status" in ($2, $3)`);
    expect(where.params).toEqual(["backup.copy.run", "succeeded", "failed"]);
    expect(query.orderBy).toHaveLength(2);
  });
});

describe("readLastCopyRun", () => {
  it("reads the newest finished copy no interruption ended, with its name and error", async () => {
    recorded.rows = [
      [
        {
          id: "job-copy",
          status: "failed",
          name: "scheduled-01",
          error: "Access denied",
          finishedAt: new Date("2026-12-09T05:00:00.000Z"),
          createdAt: new Date("2026-12-09T04:59:00.000Z"),
        },
      ],
      [],
    ];
    await expect(readLastCopyRun()).resolves.toEqual({
      jobId: "job-copy",
      name: "scheduled-01",
      outcome: "failed",
      at: "2026-12-09T05:00:00.000Z",
      error: "Access denied",
    });
    await expect(readLastCopyRun()).resolves.toBeNull();
    const [query] = recorded.queries;
    expect(query?.limit).toBe(1);
    expect(query?.orderBy).toHaveLength(2);
    const where = rendered(query?.where);
    expect(where.sql).toContain(`"admin_job"."status" in ($2, $3)`);
    expect(where.sql).toContain(
      `("admin_job"."error" is null or not "admin_job"."error" IN ($4, $5, $6, $7, $8))`,
    );
    expect(where.params.slice(0, 3)).toEqual(["backup.copy.run", "succeeded", "failed"]);
  });
});

describe("readOldestJobCreatedAt", () => {
  it("reads the minimum creation time, null on an empty table", async () => {
    recorded.rows = [[{ at: new Date("2026-11-01T00:00:00.000Z") }], [{ at: null }]];
    await expect(readOldestJobCreatedAt()).resolves.toBe("2026-11-01T00:00:00.000Z");
    await expect(readOldestJobCreatedAt()).resolves.toBeNull();
    const [query] = recorded.queries;
    expect(rendered(query?.columns.at).sql).toBe(`min("admin_job"."created_at")`);
    expect(query?.where).toBeUndefined();
  });
});

describe("readLastFailedCreateAt", () => {
  it("reads the newest failed scheduled run or manual create by its end", async () => {
    recorded.rows = [[{ finishedAt: new Date("2026-12-09T05:00:00.000Z") }], []];
    await expect(readLastFailedCreateAt()).resolves.toBe("2026-12-09T05:00:00.000Z");
    await expect(readLastFailedCreateAt()).resolves.toBeNull();
    const [query] = recorded.queries;
    const where = rendered(query?.where);
    expect(where.sql).toContain(`"admin_job"."type" = $1`);
    expect(where.sql).toContain(`"admin_job"."type" = $2`);
    expect(where.sql).toContain(`"admin_job"."payload"->>'operation' = 'create'`);
    expect(where.sql).toContain(`"admin_job"."status" = $3`);
    expect(where.params).toEqual(["backup.schedule.run", "backup.operation.run", "failed"]);
    expect(query?.orderBy.map((order) => rendered(order).sql)).toEqual([
      `coalesce("admin_job"."finished_at", "admin_job"."created_at") desc`,
    ]);
    expect(query?.limit).toBe(1);
  });
});

describe("readLastCreateRun", () => {
  const row = (status: string, recoveryRequired = false) => ({
    id: "job-1",
    type: "backup.operation.run",
    status,
    payload: { operation: "create" },
    createdAt: new Date("2026-12-09T04:00:00.000Z"),
    finishedAt: status === "running" ? null : new Date("2026-12-09T05:00:00.000Z"),
    recoveryRequired,
  });

  it("reads the newest finished or parked create and names its outcome", async () => {
    recorded.rows = [
      [row("succeeded")],
      [row("failed")],
      [{ ...row("running", true), type: "backup.schedule.run" }],
      [],
    ];
    await expect(readLastCreateRun()).resolves.toEqual({
      jobId: "job-1",
      type: "backup.operation.run",
      outcome: "succeeded",
      at: "2026-12-09T05:00:00.000Z",
    });
    await expect(readLastCreateRun()).resolves.toMatchObject({ outcome: "failed" });
    await expect(readLastCreateRun()).resolves.toEqual({
      jobId: "job-1",
      type: "backup.schedule.run",
      outcome: "recovery_required",
      at: "2026-12-09T04:00:00.000Z",
    });
    await expect(readLastCreateRun()).resolves.toBeNull();
    const [query] = recorded.queries;
    const where = rendered(query?.where);
    expect(where.sql).toContain(`"admin_job"."payload"->>'operation' = 'create'`);
    expect(where.sql).toContain(`->'observation'->>'reason' = 'recovery_required'`);
    expect(where.sql).toContain(`"admin_job"."status" in ($3, $4)`);
    expect(where.params.slice(0, 4)).toEqual([
      "backup.schedule.run",
      "backup.operation.run",
      "succeeded",
      "failed",
    ]);
    expect(query?.orderBy.map((order) => rendered(order).sql)).toEqual([
      `coalesce("admin_job"."finished_at", "admin_job"."created_at") desc`,
      `"admin_job"."created_at" desc`,
    ]);
    expect(query?.limit).toBe(1);
  });
});

describe("readActiveBackupJob", () => {
  it("reads the oldest active backup job and its operation", async () => {
    recorded.rows = [
      [
        {
          id: "job-op",
          type: "backup.operation.run",
          status: "running",
          payload: { operation: "restore" },
          startedAt: new Date("2026-12-10T10:00:00.000Z"),
        },
      ],
      [
        {
          id: "job-run",
          type: "backup.schedule.run",
          status: "queued",
          payload: { slot: "x" },
          startedAt: null,
        },
      ],
      [],
    ];
    await expect(readActiveBackupJob()).resolves.toEqual({
      jobId: "job-op",
      type: "backup.operation.run",
      operation: "restore",
      status: "running",
      startedAt: "2026-12-10T10:00:00.000Z",
    });
    await expect(readActiveBackupJob()).resolves.toMatchObject({
      operation: null,
      startedAt: null,
    });
    await expect(readActiveBackupJob()).resolves.toBeNull();
    const [query] = recorded.queries;
    const where = rendered(query?.where);
    expect(where.sql).toMatch(/^\("admin_job"\."type" in \(\$1(, \$\d+)*\) and /);
    expect(where.params).toEqual(
      expect.arrayContaining(["backup.schedule.run", "backup.operation.run", "backup.verify.run"]),
    );
    expect(where.sql).toContain(`"admin_job"."status" IN ('queued', 'running', 'cancel_pending')`);
    expect(query?.orderBy.map((order) => rendered(order).sql)).toEqual([
      `"admin_job"."created_at" asc`,
    ]);
    expect(query?.limit).toBe(1);
  });
});

describe("readRestoreVerifyRunsSince", () => {
  it("reads finished restore-level verifications since the time, newest first, with error and name", async () => {
    recorded.rows = [
      [
        {
          status: "failed",
          error: "interrupted by update",
          finishedAt: new Date("2026-12-09T05:00:00.000Z"),
          name: "scheduled-01",
        },
        { status: "succeeded", error: null, finishedAt: null, name: null },
      ],
    ];
    const since = new Date("2026-12-07T00:00:00.000Z");
    await expect(readRestoreVerifyRunsSince(since)).resolves.toEqual([
      {
        status: "failed",
        error: "interrupted by update",
        finishedAt: "2026-12-09T05:00:00.000Z",
        name: "scheduled-01",
      },
      { status: "succeeded", error: null, finishedAt: null, name: null },
    ]);
    const query = only();
    const where = rendered(query.where);
    expect(where.sql).toContain(`"admin_job"."type" = $1`);
    expect(where.sql).toContain(`"admin_job"."payload"->>'level' = 'restore'`);
    expect(where.sql).toContain(
      `"admin_job"."payload"->>'excludeFromHealth' IS DISTINCT FROM 'true'`,
    );
    expect(where.sql).toContain(`"admin_job"."status" in ($2, $3)`);
    expect(where.sql).toContain(`"admin_job"."finished_at" >= $4`);
    expect(where.params.slice(0, 3)).toEqual(["backup.verify.run", "succeeded", "failed"]);
    expect(query.orderBy).toHaveLength(2);
  });
});

describe("readActiveVerification", () => {
  it("reads the oldest active verification with the backup and level it names", async () => {
    recorded.rows = [
      [
        {
          id: "job-verify",
          status: "running",
          payload: { name: "scheduled-01", level: "restore" },
          startedAt: new Date("2026-12-10T10:00:00.000Z"),
        },
      ],
      [{ id: "job-odd", status: "queued", payload: { level: "deep" }, startedAt: null }],
      [],
    ];
    await expect(readActiveVerification()).resolves.toEqual({
      jobId: "job-verify",
      name: "scheduled-01",
      level: "restore",
      status: "running",
      startedAt: "2026-12-10T10:00:00.000Z",
    });
    await expect(readActiveVerification()).resolves.toEqual({
      jobId: "job-odd",
      name: null,
      level: null,
      status: "queued",
      startedAt: null,
    });
    await expect(readActiveVerification()).resolves.toBeNull();
    const [query] = recorded.queries;
    const where = rendered(query?.where);
    expect(where.params).toEqual(["backup.verify.run"]);
    expect(where.sql).toContain(`"admin_job"."status" IN ('queued', 'running', 'cancel_pending')`);
    expect(query?.limit).toBe(1);
  });
});

describe("the stale reading's fallback time", () => {
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-12-10T12:00:00.000Z");

  it("reads when the scheduler observed the daily backup resume", async () => {
    recorded.rows = [[{ at: new Date(NOW - 3_600_000), data: { enabled: true } }], []];
    await expect(readScheduleObservation()).resolves.toEqual({
      enabled: true,
      since: "2026-12-10T11:00:00.000Z",
    });
    await expect(readScheduleObservation()).resolves.toBeNull();
    const [query] = recorded.queries;
    expect(query?.limit).toBe(1);
    const where = rendered(query?.where);
    expect(where.sql).toContain(`"attention_observation"."key" = $1`);
    expect(where.params).toEqual(["backup-schedule"]);
  });

  it("ignores old job history while the last observed schedule is still off", async () => {
    recorded.rows = [
      [{ at: new Date(NOW - 30 * DAY) }],
      [{ at: new Date(NOW - 10 * DAY), data: { enabled: false } }],
    ];
    await expect(readStaleFallbackSince()).resolves.toBeNull();
  });

  it("counts from the schedule switched on over 30 days of job history", async () => {
    recorded.rows = [
      [{ at: new Date(NOW - 30 * DAY) }],
      [{ at: new Date(NOW - 3_600_000), data: { enabled: true } }],
    ];
    await expect(readStaleFallbackSince()).resolves.toBe("2026-12-10T11:00:00.000Z");
  });

  it("counts from the oldest job when the schedule resumed earlier or has no recorded transition", async () => {
    recorded.rows = [
      [{ at: new Date(NOW - 3 * DAY) }],
      [{ at: new Date(NOW - 9 * DAY), data: { enabled: true } }],
    ];
    await expect(readStaleFallbackSince()).resolves.toBe("2026-12-07T12:00:00.000Z");
    recorded.rows = [[{ at: new Date(NOW - 3 * DAY) }], []];
    await expect(readStaleFallbackSince()).resolves.toBe("2026-12-07T12:00:00.000Z");
  });

  it("gives no time when no job is recorded", async () => {
    recorded.rows = [[{ at: null }], [{ at: new Date(NOW - 3_600_000), data: { enabled: true } }]];
    await expect(readStaleFallbackSince()).resolves.toBeNull();
  });
});
