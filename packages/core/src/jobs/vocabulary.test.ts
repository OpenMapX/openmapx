import { describe, expect, it } from "vitest";
import { HOST_MUTATING_JOB_TYPES } from "../api/contracts/host-maintenance";
import {
  ADMIN_JOB_TYPES,
  BACKUP_JOB_TYPES,
  BACKUP_LONG_JOB_TYPES,
  BACKUP_MAINTENANCE_JOB_TYPES,
} from "./vocabulary";

describe("administrative job vocabulary", () => {
  it("lists the two backup job types", () => {
    expect(BACKUP_JOB_TYPES).toEqual(["backup.schedule.run", "backup.copy.run"]);
  });

  it("admits one scheduled backup at a time", () => {
    expect(BACKUP_MAINTENANCE_JOB_TYPES).toEqual(["backup.schedule.run"]);
  });
  it("keeps diagnostics outside host mutation", () => {
    expect(ADMIN_JOB_TYPES).toContain("system.diagnostics.collect");
    expect(HOST_MUTATING_JOB_TYPES).not.toContain("system.diagnostics.collect");
  });

  it("keeps the scheduled backup out of the host-mutating list, so route pre-checks never refuse because of it", () => {
    expect(HOST_MUTATING_JOB_TYPES).not.toContain("backup.schedule.run");
  });

  it("counts a copy as the long backup job", () => {
    expect(BACKUP_LONG_JOB_TYPES).toEqual(["backup.copy.run"]);
  });
});
