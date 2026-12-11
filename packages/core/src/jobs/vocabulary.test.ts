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
const apply = { operation: "apply" };

describe("administrative job vocabulary", () => {
  it.each([
    { label: "an update apply", candidate: job("system.update", apply), expected: true },
    {
      label: "an update finish",
      candidate: job("system.update", { operation: "finish" }),
      expected: true,
    },
    {
      label: "an update without a readable operation",
      candidate: job("system.update", null),
      expected: true,
    },
    {
      label: "an update check",
      candidate: job("system.update", { operation: "check" }),
      expected: false,
    },
    {
      label: "a restore",
      candidate: job("backup.operation.run", { operation: "restore" }),
      expected: true,
    },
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
      label: "a service restart",
      candidate: job("service.restart", { service: "valhalla" }),
      expected: false,
    },
    {
      label: "a queued update",
      candidate: job("system.update", apply, { status: "queued" }),
      expected: false,
    },
    {
      label: "an update being cancelled",
      candidate: job("system.update", apply, { status: "cancel_pending" }),
      expected: true,
    },
    {
      label: "a finished update",
      candidate: job("system.update", apply, { status: "failed" }),
      expected: false,
    },
    {
      label: "an update resumed after an API restart",
      candidate: job("system.update", apply, {
        result: { observation: { state: "unknown", reason: "transport" } },
      }),
      expected: true,
    },
    {
      label: "an update parked for recovery",
      candidate: job("system.update", apply, {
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
    expect(MONITORING_PAUSE_JOB_TYPES).toEqual(
      expect.arrayContaining(["system.update", "backup.operation.run"]),
    );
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

  it("puts converge and revert in every list the update system names", () => {
    for (const list of [
      ADMIN_JOB_TYPES,
      HOST_MUTATING_JOB_TYPES,
      SYSTEM_MAINTENANCE_JOB_TYPES,
      JOB_TYPES_WITH_OWN_ATTENTION,
      MONITORING_PAUSE_JOB_TYPES,
    ])
      expect(list).toEqual(expect.arrayContaining(["system.converge", "system.revert"]));
  });

  it("shares the maintenance slot with the update types", () => {
    expect(SYSTEM_MAINTENANCE_JOB_TYPES).toEqual(
      expect.arrayContaining([
        "system.update",
        "system.converge",
        "system.revert",
        "backup.schedule.run",
      ]),
    );
    for (const type of BACKUP_MAINTENANCE_JOB_TYPES)
      expect(SYSTEM_MAINTENANCE_JOB_TYPES).toContain(type);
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

  it.each(["system.converge", "system.revert"])("pauses monitoring while a %s job runs", (type) => {
    expect(pausesMonitoring(job(type, {}))).toBe(true);
    expect(pausesMonitoring(job(type, {}, { status: "queued" }))).toBe(false);
  });
});
