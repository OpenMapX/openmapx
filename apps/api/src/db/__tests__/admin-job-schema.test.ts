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
  it("admit one update check at a time, without diagnostics or the scheduled backup", () => {
    expect(types(ACTIVE_SYSTEM_MAINTENANCE_INDEX)).toEqual(["system.update"]);
  });

  it("admit one diagnostics job independently of maintenance and backup jobs", () => {
    expect(types(ACTIVE_DIAGNOSTICS_INDEX)).toEqual(["system.diagnostics.collect"]);
    const index = getTableConfig(adminJob).indexes.find(
      (entry) => entry.config.name === ACTIVE_DIAGNOSTICS_INDEX,
    );
    expect(index?.config.unique).toBe(true);
  });

  it("admit one scheduled backup at a time, beside an update check and diagnostics", () => {
    expect(types(ACTIVE_BACKUP_MAINTENANCE_INDEX)).toEqual(["backup.schedule.run"]);
  });

  it("decide admission by type and status alone, without reading the payload", () => {
    for (const name of [ACTIVE_SYSTEM_MAINTENANCE_INDEX, ACTIVE_BACKUP_MAINTENANCE_INDEX])
      expect(predicate(name)).not.toContain("payload");
  });

  it("no longer admit the retired update writers", () => {
    const check = getTableConfig(adminJob).checks.find(
      (entry) => entry.name === "admin_job_type_check",
    );
    if (!check) throw new Error("Missing admin_job_type_check");
    const sqlText = new PgDialect().sqlToQuery(check.value).sql;
    expect(sqlText).toContain("'system.update'");
    expect(sqlText).not.toContain("system.converge");
    expect(sqlText).not.toContain("system.revert");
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
