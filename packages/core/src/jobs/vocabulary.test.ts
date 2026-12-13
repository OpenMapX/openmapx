import { describe, expect, it } from "vitest";
import { HOST_MUTATING_JOB_TYPES } from "../api/contracts/host-maintenance";
import {
  ADMIN_JOB_TYPES,
  BACKUP_JOB_TYPES,
  BACKUP_LONG_JOB_TYPES,
  BACKUP_MAINTENANCE_JOB_TYPES,
  BACKUP_STORE_JOB_TYPES,
  JOB_TYPES_WITH_OWN_ATTENTION,
  MONITORING_PAUSE_JOB_TYPES,
  type MonitoringPauseCandidate,
  pausesMonitoring,
  SYSTEM_MAINTENANCE_JOB_TYPES,
} from "./vocabulary";

const job = (
  type: string,
  payload: unknown,
  extra: Partial<MonitoringPauseCandidate> = {},
): MonitoringPauseCandidate => ({ type, status: "running", payload, result: {}, ...extra });
const restore = { operation: "restore" };

describe("administrative job vocabulary", () => {
  it.each([
    {
      label: "an update check",
      candidate: job("system.update", { operation: "check" }),
      expected: false,
    },
    {
      label: "an update without a readable operation",
      candidate: job("system.update", null),
      expected: false,
    },
    { label: "a restore", candidate: job("backup.operation.run", restore), expected: true },
    {
      label: "a backup create",
      candidate: job("backup.operation.run", { operation: "create" }),
      expected: false,
    },
    {
      label: "a backup delete",
      candidate: job("backup.operation.run", { operation: "delete" }),
      expected: false,
    },
    {
      label: "a backup operation without a readable operation",
      candidate: job("backup.operation.run", null),
      expected: false,
    },
    {
      label: "a service restart",
      candidate: job("service.restart", { service: "valhalla" }),
      expected: false,
    },
    {
      label: "a queued restore",
      candidate: job("backup.operation.run", restore, { status: "queued" }),
      expected: false,
    },
    {
      label: "a restore being cancelled",
      candidate: job("backup.operation.run", restore, { status: "cancel_pending" }),
      expected: true,
    },
    {
      label: "a finished restore",
      candidate: job("backup.operation.run", restore, { status: "failed" }),
      expected: false,
    },
    {
      label: "a restore resumed after an API restart",
      candidate: job("backup.operation.run", restore, {
        result: { observation: { state: "unknown", reason: "transport" } },
      }),
      expected: true,
    },
    {
      label: "a restore parked for recovery",
      candidate: job("backup.operation.run", restore, {
        result: { observation: { state: "unknown", reason: "recovery_required" } },
      }),
      expected: false,
    },
  ])("$label pauses monitoring: $expected", ({ candidate, expected }) => {
    expect(pausesMonitoring(candidate)).toBe(expected);
  });

  it("lists only administrative job types", () => {
    expect(JOB_TYPES_WITH_OWN_ATTENTION).toEqual(
      expect.arrayContaining(["system.update", "backup.operation.run", "backup.prune"]),
    );
    expect(MONITORING_PAUSE_JOB_TYPES).toEqual(["backup.operation.run"]);
    for (const type of [...JOB_TYPES_WITH_OWN_ATTENTION, ...MONITORING_PAUSE_JOB_TYPES]) {
      expect(ADMIN_JOB_TYPES, type).toContain(type);
    }
  });

  it("lists the five backup job types", () => {
    expect(BACKUP_JOB_TYPES).toEqual(
      expect.arrayContaining([
        "backup.operation.run",
        "backup.prune",
        "backup.schedule.run",
        "backup.copy.run",
        "backup.verify.run",
      ]),
    );
    for (const type of BACKUP_JOB_TYPES) expect(ADMIN_JOB_TYPES).toContain(type);
  });

  it("gives every backup job type its own attention", () => {
    for (const type of BACKUP_JOB_TYPES) expect(JOB_TYPES_WITH_OWN_ATTENTION).toContain(type);
  });

  it("names no retired update writer in any job list", () => {
    for (const list of [
      ADMIN_JOB_TYPES,
      SYSTEM_MAINTENANCE_JOB_TYPES,
      JOB_TYPES_WITH_OWN_ATTENTION,
      MONITORING_PAUSE_JOB_TYPES,
    ])
      for (const type of ["system.converge", "system.revert"])
        expect(list as readonly string[]).not.toContain(type);
  });

  it("admits an update check and a scheduled backup, each in its own slot", () => {
    expect(SYSTEM_MAINTENANCE_JOB_TYPES).toEqual(["system.update", "backup.schedule.run"]);
    expect(BACKUP_MAINTENANCE_JOB_TYPES).toEqual(["backup.schedule.run"]);
  });

  it("keeps the update check's own attention, since its failures raise an update item", () => {
    expect(JOB_TYPES_WITH_OWN_ATTENTION).toContain("system.update");
  });

  it("keeps diagnostics outside host mutation and maintenance admission", () => {
    expect(ADMIN_JOB_TYPES).toContain("system.diagnostics.collect");
    expect(HOST_MUTATING_JOB_TYPES).not.toContain("system.diagnostics.collect");
    expect(SYSTEM_MAINTENANCE_JOB_TYPES).not.toContain("system.diagnostics.collect");
  });

  it("keeps the scheduled backup out of the host-mutating list, so route pre-checks never refuse because of it", () => {
    expect(HOST_MUTATING_JOB_TYPES).not.toContain("backup.schedule.run");
  });

  it("counts only the scheduled backup as holding the backup store, and a copy and a verification as the long jobs", () => {
    expect(BACKUP_STORE_JOB_TYPES).toEqual(["backup.schedule.run"]);
    expect(BACKUP_LONG_JOB_TYPES).toEqual(["backup.copy.run", "backup.verify.run"]);
  });
});
