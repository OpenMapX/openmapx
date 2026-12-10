import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_BACKUP_LONG_JOB_INDEX,
  ACTIVE_BACKUP_MAINTENANCE_INDEX,
  ACTIVE_DIAGNOSTICS_INDEX,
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
  it("keep update jobs in one slot, without diagnostics or the scheduled backup", () => {
    expect(types(ACTIVE_SYSTEM_MAINTENANCE_INDEX)).toEqual([
      "system.update",
      "system.converge",
      "system.revert",
    ]);
  });

  it("admit one diagnostics job independently of maintenance and backup jobs", () => {
    expect(types(ACTIVE_DIAGNOSTICS_INDEX)).toEqual(["system.diagnostics.collect"]);
    const index = getTableConfig(adminJob).indexes.find(
      (entry) => entry.config.name === ACTIVE_DIAGNOSTICS_INDEX,
    );
    expect(index?.config.unique).toBe(true);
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

  it("admit one long backup job, a copy or a verification, and leave the scheduled backup out of it", () => {
    expect(types(ACTIVE_BACKUP_LONG_JOB_INDEX)).toEqual(["backup.copy.run", "backup.verify.run"]);
    expect(getTableConfig(adminJob).indexes.map((entry) => entry.config.name)).not.toContain(
      "admin_job_active_backup_store_key",
    );
  });

  it("count only active jobs", () => {
    for (const name of [
      ACTIVE_SYSTEM_MAINTENANCE_INDEX,
      ACTIVE_BACKUP_MAINTENANCE_INDEX,
      ACTIVE_BACKUP_LONG_JOB_INDEX,
      ACTIVE_DIAGNOSTICS_INDEX,
    ])
      expect(predicate(name)).toContain(
        `"admin_job"."status" IN ('queued', 'running', 'cancel_pending')`,
      );
  });
});
