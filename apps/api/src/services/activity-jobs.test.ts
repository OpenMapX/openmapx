import { getTableColumns } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { adminJob } from "../db/schema";
import { dataManagerActor, getActivityJob, listActivityJobs } from "./activity-jobs.js";

const persistence = vi.hoisted(() => ({
  query: (_sql: string, _params: unknown[]): { rows: unknown[][] } => {
    throw new Error("Unexpected database query");
  },
}));
vi.mock("../db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(async (sql, params) => persistence.query(sql, params)) };
});

describe("data-manager job actor", () => {
  it.each([
    ["api", "user-1", "user-1", "Administrator"],
    ["api", null, null, "API"],
    ["agent", null, null, "Operations agent"],
    ["cli", null, null, "Host CLI"],
    ["cron", null, null, "Scheduled"],
    ["bootstrap", null, null, "Bootstrap"],
  ] as const)("names a %s job started for %s", (trigger, triggeredByUserId, userId, label) => {
    expect(dataManagerActor(trigger, triggeredByUserId)).toEqual({ userId, label });
  });
});

describe("application job actor labels", () => {
  it.each([
    [null, { initiator: "watchdog" }, "Watchdog"],
    [null, { initiator: "other" }, "System"],
    ["user-1", { initiator: "watchdog" }, "Administrator"],
  ] as const)("labels list and detail for %s with %j as %s", async (createdBy, payload, label) => {
    const at = "2026-10-19 10:00:00+00";
    const row = {
      id: "0193e4a0-0000-7000-8001-000000000005",
      type: "service.restart",
      status: "succeeded",
      payload,
      result: {},
      error: null,
      progress: null,
      createdByUserId: createdBy,
      createdAt: at,
      startedAt: at,
      finishedAt: at,
    };
    persistence.query = (sql) => {
      if (sql.startsWith("select count(*)")) return { rows: [[1]] };
      if (sql.includes('from "user"')) return { rows: [["user-1", "Ada", "ada@example.test"]] };
      if (sql.includes('from "admin_job_log"')) return { rows: [] };
      if (sql.includes('as "source"'))
        return {
          rows: [
            [
              "application",
              row.id,
              row.type,
              row.status,
              payload,
              null,
              null,
              createdBy,
              payload.initiator === "watchdog" ? "watchdog" : null,
              null,
              null,
              at,
              at,
              at,
              false,
            ],
          ],
        };
      return {
        rows: [Object.keys(getTableColumns(adminJob)).map((key) => row[key as keyof typeof row])],
      };
    };
    const list = await listActivityJobs({ source: "application", limit: 25, offset: 0 });
    expect(list.jobs[0]).toMatchObject({ createdBy, actorLabel: label });
    expect(await getActivityJob(row.id, "application")).toMatchObject({
      createdBy,
      actorLabel: label,
    });
  });
});

describe("integration task type query", () => {
  it.each([
    ["demo:refresh", ["demo", "refresh"]],
    ["demo:refresh:extra", ["demo", "refresh:extra"]],
    ["refresh", []],
  ] as const)("compares the two indexed columns for %s", async (type, parts) => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    persistence.query = (sql, params) => {
      queries.push({ sql, params });
      return { rows: sql.startsWith("select count(*)") ? [[0]] : [] };
    };
    expect(
      await listActivityJobs({ source: "integration-task", type, limit: 25, offset: 0 }),
    ).toEqual({ jobs: [], total: 0 });
    expect(queries).toHaveLength(2);
    for (const { sql, params } of queries) {
      const predicate = sql.split(" where ")[1];
      expect(predicate).not.toContain("||");
      if (parts.length) {
        expect(predicate).toMatch(/"integration_task_run"\."integration_id" = \$\d+/);
        expect(predicate).toMatch(/"integration_task_run"\."task_name" = \$\d+/);
        expect(params.slice(0, 2)).toEqual(parts);
      } else {
        expect(predicate).toContain("false");
      }
    }
  });
});
