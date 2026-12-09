import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_BACKUP_MAINTENANCE_INDEX,
  ACTIVE_BACKUP_STORE_INDEX,
  ACTIVE_SYSTEM_MAINTENANCE_INDEX,
  adminJob,
} from "../admin-job-schema";

function predicate(name: string): string {
  const index = getTableConfig(adminJob).indexes.find((entry) => entry.config.name === name);
  if (!index?.config.where) throw new Error(`Missing partial index ${name}`);
  return new PgDialect().sqlToQuery(index.config.where).sql;
}

function types(name: string): string[] {
  const list = /"type" IN \(([^)]*)\)/.exec(predicate(name))?.[1] ?? "";
  return list.split(", ").map((value) => value.replaceAll("'", ""));
}

describe("the admin job admission indexes", () => {
  it("keep the update writers and their readers in one slot, without the scheduled backup", () => {
    expect(types(ACTIVE_SYSTEM_MAINTENANCE_INDEX)).toEqual([
      "system.update",
      "system.converge",
      "system.revert",
      "system.diagnostics.collect",
    ]);
  });

  it("let a scheduled backup exclude the update writers but neither diagnostics nor an update check", () => {
    expect(types(ACTIVE_BACKUP_MAINTENANCE_INDEX)).toEqual([
      "system.update",
      "system.converge",
      "system.revert",
      "backup.schedule.run",
    ]);
    expect(predicate(ACTIVE_BACKUP_MAINTENANCE_INDEX)).toContain(
      `NOT ("admin_job"."type" = 'system.update' AND ("admin_job"."payload" ->> 'operation') IS NOT DISTINCT FROM 'check')`,
    );
  });

  it("admit a scheduled backup and a verification one at a time", () => {
    expect(types(ACTIVE_BACKUP_STORE_INDEX)).toEqual(["backup.schedule.run", "backup.verify.run"]);
  });

  it("count only active jobs", () => {
    for (const name of [
      ACTIVE_SYSTEM_MAINTENANCE_INDEX,
      ACTIVE_BACKUP_MAINTENANCE_INDEX,
      ACTIVE_BACKUP_STORE_INDEX,
    ])
      expect(predicate(name)).toContain(
        `"admin_job"."status" IN ('queued', 'running', 'cancel_pending')`,
      );
  });
});
