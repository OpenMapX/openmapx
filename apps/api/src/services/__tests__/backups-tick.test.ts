import type { AttentionInput } from "@openmapx/core/api-contracts";
import type { JobStatus as AdminJobStatus, AdminJobType } from "@openmapx/core/jobs";
import { services } from "@openmapx/core/server";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveMaintenanceConflict } from "../active-maintenance-conflict";
import type { BackupInventory } from "../backup-inventory";
import {
  BACKUPS_TICK_TASK,
  type BackupsTickDeps,
  backupsTickDeps,
  registerBackupsTick,
  runBackupsTick,
  type TickJob,
} from "../backups-tick";
import { interruptedJobError } from "../job-interruption";
import type { ReleaseStatus, ReleaseStatusUnavailable } from "../release-status";

const registerPeriodicTask = vi.hoisted(() => vi.fn());
vi.mock("../scheduler", () => ({ registerPeriodicTask }));

/** A stand-in for the query builder that records each `where` and answers `limit` with the next rows. */
const query = vi.hoisted(() => ({ wheres: [] as unknown[], rows: [] as unknown[][] }));
vi.mock("../../db", async (importOriginal) => {
  const chain = {
    from: () => chain,
    where: (condition: unknown) => {
      query.wheres.push(condition);
      return chain;
    },
    orderBy: () => chain,
    limit: async () => query.rows.shift() ?? [],
  };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    db: { select: () => chain },
  };
});

type Entry = BackupInventory["backups"][number];

const ACTIVE = new Set<AdminJobStatus>(["queued", "running", "cancel_pending"]);
interface FakeJob {
  type: string;
  status: AdminJobStatus;
  payload?: unknown;
  createdAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  recoveryRequired?: boolean;
  error?: string | null;
}

type StoredJob = TickJob & { startedAt: string | null; error: string | null };

let state: {
  now: Date;
  settings: {
    scheduleEnabled: boolean;
    verifyWeekly: boolean;
  };
  inventory: BackupInventory | Error;
  release: ReleaseStatus | ReleaseStatusUnavailable;
  jobs: StoredJob[];
  installedAt: Date | null | Error;
  staleFallbackSince: string | null;
  operationRuns: Awaited<ReturnType<BackupsTickDeps["latestOperationRuns"]>>;
  enqueueCalls: Array<[AdminJobType, Record<string, unknown>, string | null]>;
  attention: Array<["raise", AttentionInput] | ["resolve", string]>;
  nextId: number;
  targetId: string | null;
  targetNotSetUp: boolean;
  sidecarObjects: Map<string, services.BackupSidecar> | null;
  targetRuns: Array<{
    targetId: string;
    finishedAt: string;
    ok: boolean;
    lastFailedAt: string | null;
  }>;
  raisedCopyFailureKeys: string[];
};

function backupEntry(
  name: string,
  purpose: string,
  day: number,
  extra: Partial<Entry> = {},
): Entry {
  return {
    backupId: name,
    createdAt: `2026-12-${String(day).padStart(2, "0")}T04:00:00.000Z`,
    expiresAt: "2027-01-30T04:00:00.000Z",
    release: null,
    manifestDigest: "a".repeat(64),
    manifestWithoutExpirySha256: "d".repeat(64),
    formatVersion: 1,
    scope: purpose === "pre-update" ? "services" : "instance",
    labels: { "openmapx.purpose": purpose },
    components: [],
    extensions: [],
    checks: { integrity: null, restoreTest: null },
    restorable: true,
    serviceCount: 1,
    volumeCount: 0,
    totalBytes: 1,
    ...extra,
  } as Entry;
}

function inventoryOf(backups: Entry[]): BackupInventory {
  return {
    backups,
    warningCount: 0,
    importLeftovers: [],
    lastPrune: { at: "2026-12-10T03:00:00.000Z", ok: true },
    retentionDays: 30,
    verifying: false,
    instanceId: null,
  };
}

const now = (iso: string) => {
  state.now = new Date(iso);
};
const settings = (values: Partial<typeof state.settings>) => {
  state.settings = { ...state.settings, ...values };
};
const jobs = (rows: FakeJob[]) => {
  state.jobs = rows.map((row, index) => ({
    id: `job-${index + 1}`,
    type: row.type,
    status: row.status,
    payload: row.payload ?? {},
    createdAt: row.createdAt ?? "2026-12-01T00:00:00.000Z",
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    recoveryRequired: row.recoveryRequired ?? false,
    error: row.error ?? null,
  }));
};
const releaseStatus = (value: {
  open: boolean;
  releaseLeaseHeld?: true;
  update?: { backupId: string };
}) => {
  state.release = {
    update: value.update ? ({ backupId: value.update.backupId } as ReleaseStatus["update"]) : null,
    progress: null,
    open: value.open,
    releaseLeaseHeld: value.releaseLeaseHeld,
  } as ReleaseStatus;
};
const releaseStatusUnavailable = () => {
  state.release = { unavailable: true };
};
const inventoryFails = () => {
  state.inventory = new Error("agent unavailable");
};
const inventoryWithScheduled = (count: number) => {
  state.inventory = inventoryOf(
    Array.from({ length: count }, (_, index) =>
      backupEntry(`scheduled-${String(index + 1).padStart(2, "0")}`, "scheduled", index + 1),
    ),
  );
};
const enqueueCalls = (type?: string) =>
  state.enqueueCalls.filter((call) => type === undefined || call[0] === type);
const attentionCalls = () => state.attention;
const raisedKeys = () =>
  state.attention.flatMap((call) => (call[0] === "raise" ? [call[1].key] : []));

const isActive = (job: TickJob) => ACTIVE.has(job.status);

const deps: BackupsTickDeps = {
  now: () => state.now,
  readSettings: async () => state.settings,
  observeSchedule: async () => {},
  readBackupInventory: async () => {
    if (state.inventory instanceof Error) throw state.inventory;
    return state.inventory;
  },
  readReleaseStatus: async () => state.release,
  activeJobs: async () => state.jobs.filter(isActive),
  installedAt: async () => {
    if (state.installedAt instanceof Error) throw state.installedAt;
    return state.installedAt;
  },
  staleFallbackSince: async () => state.staleFallbackSince,
  recentScheduledRuns: async (limit) =>
    state.jobs
      .filter(
        (job) =>
          job.type === "backup.schedule.run" &&
          (job.status === "succeeded" || job.status === "failed" || job.recoveryRequired),
      )
      .reverse()
      .slice(0, limit),
  latestOperationRuns: async () => state.operationRuns,
  enqueue: async (type, payload, createdBy) => {
    state.enqueueCalls.push([type, payload, createdBy]);
    // A yield, so concurrent ticks interleave as they would around the insert.
    await Promise.resolve();
    state.nextId += 1;
    const id = `created-${state.nextId}`;
    state.jobs.push({
      id,
      type,
      status: "queued",
      payload,
      createdAt: state.now.toISOString(),
      startedAt: null,
      finishedAt: null,
      recoveryRequired: false,
      error: null,
    });
    return id;
  },
  activeTargetId: () => state.targetId,
  activeTargetNotSetUp: () => state.targetNotSetUp,
  targetSidecarObjects: async () => state.sidecarObjects,
  failedCopies: async (name) =>
    state.jobs.filter(
      (job) =>
        job.type === "backup.copy.run" &&
        job.status === "failed" &&
        (job.payload as { name?: string }).name === name &&
        !interruptedJobError(job.error),
    ).length,
  recentCopyRuns: async (limit) =>
    state.jobs
      .filter(
        (job) =>
          job.type === "backup.copy.run" && (job.status === "succeeded" || job.status === "failed"),
      )
      .reverse()
      .slice(0, limit)
      .map((job) => ({ status: job.status, error: job.error, finishedAt: job.finishedAt })),
  targetRuns: async () => state.targetRuns.map((run) => ({ error: null, ...run })),
  raisedCopyFailureKeys: async () => state.raisedCopyFailureKeys,
  raiseAttention: async (input) => {
    state.attention.push(["raise", input]);
    return "inserted";
  },
  resolveAttention: async (key) => {
    state.attention.push(["resolve", key]);
  },
};

const signal = new AbortController().signal;

beforeEach(() => {
  state = {
    now: new Date("2026-12-10T12:00:00Z"),
    settings: { scheduleEnabled: true, verifyWeekly: false },
    inventory: inventoryOf([backupEntry("scheduled-10", "scheduled", 10)]),
    release: { update: null, progress: null, open: false } as ReleaseStatus,
    jobs: [],
    installedAt: new Date("2026-01-01T00:00:00Z"),
    staleFallbackSince: null,
    operationRuns: { create: null, delete: null, prune: null },
    enqueueCalls: [],
    attention: [],
    nextId: 0,
    targetId: null,
    targetNotSetUp: false,
    sidecarObjects: new Map(),
    targetRuns: [],
    raisedCopyFailureKeys: [],
  };
  registerPeriodicTask.mockClear();
});

describe("runBackupsTick", () => {
  it("leaves missed daily backups to the host, including across simultaneous ticks", async () => {
    now("2026-12-10T12:00:00Z");
    jobs([]);
    await Promise.all([runBackupsTick(deps, signal), runBackupsTick(deps, signal)]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("reads the setup time for restore test warnings before the first account exists", async () => {
    const setup = new Date("2026-12-10T03:00:00Z");
    query.wheres = [];
    query.rows = [[{ at: setup }]];
    await runBackupsTick({ ...deps, installedAt: backupsTickDeps().installedAt }, signal);
    expect(query.wheres).toHaveLength(1);
    const origin = new PgDialect().sqlToQuery(query.wheres[0] as SQL);
    expect(origin.params).toEqual(["backup-schedule-origin"]);
  });

  it("leaves count retention and the weekly restore test to the host", async () => {
    inventoryWithScheduled(10);
    settings({ verifyWeekly: true });
    state.inventory = { ...(state.inventory as BackupInventory), restoreTests: [] };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls()).toEqual([]);
    expect(attentionCalls().length).toBeGreaterThan(0);
  });

  it("does not report a fresh instance as stale before its first slot", async () => {
    state.installedAt = new Date("2026-12-10T04:05:00Z");
    state.inventory = inventoryOf([]);
    state.staleFallbackSince = "2026-12-10T04:05:00.000Z";
    now("2026-12-11T03:59:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    expect(raisedKeys()).not.toContain("backup-stale");
  });

  it("reports an instance that never made a backup as stale from the fallback time", async () => {
    state.inventory = inventoryOf([]);
    settings({ scheduleEnabled: true });
    releaseStatusUnavailable();
    state.staleFallbackSince = "2026-12-05T12:00:00.000Z";
    await runBackupsTick(deps, signal);
    expect(raisedKeys()).toContain("backup-stale");
  });

  it("raises no stale item while a schedule switched on over old history is young", async () => {
    state.inventory = inventoryOf([]);
    settings({ scheduleEnabled: true });
    releaseStatusUnavailable();
    state.staleFallbackSince = new Date(state.now.getTime() - 3_600_000).toISOString();
    await runBackupsTick(deps, signal);
    expect(raisedKeys()).not.toContain("backup-stale");
  });

  it("does not invent a stale warning when the observation cannot be saved", async () => {
    state.inventory = inventoryOf([]);
    state.staleFallbackSince = "2026-12-05T12:00:00.000Z";
    const error = new Error("Cannot record the schedule");
    const observeSchedule = vi.fn().mockRejectedValue(error);
    await expect(runBackupsTick({ ...deps, observeSchedule }, signal)).rejects.toBe(error);
    expect(observeSchedule).toHaveBeenCalledWith(true, state.now);
    expect(enqueueCalls("backup.schedule.run")).toHaveLength(0);
    expect(raisedKeys()).not.toContain("backup-stale");
  });

  it("still reports a stale backup with a known creation time when observation fails", async () => {
    state.inventory = inventoryOf([backupEntry("scheduled-01", "scheduled", 1)]);
    const error = new Error("Cannot record the schedule");
    const observeSchedule = vi.fn().mockRejectedValue(error);
    await expect(runBackupsTick({ ...deps, observeSchedule }, signal)).rejects.toBe(error);
    expect(raisedKeys()).toContain("backup-stale");
  });

  it("observes the host schedule even when the inventory cannot be read", async () => {
    inventoryFails();
    settings({ scheduleEnabled: false });
    const observeSchedule = vi.fn(async () => {});
    await runBackupsTick({ ...deps, observeSchedule }, signal);
    expect(observeSchedule).toHaveBeenCalledWith(false, state.now);
    expect(enqueueCalls()).toEqual([]);
    expect(attentionCalls()).toEqual([]);
  });

  it("does nothing once aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await runBackupsTick(deps, controller.signal);
    expect(enqueueCalls()).toEqual([]);
    expect(attentionCalls()).toEqual([]);
  });

  it("raises and resolves the items from the inventory and the job table", async () => {
    now("2026-12-20T12:00:00Z");
    settings({ scheduleEnabled: true });
    state.inventory = {
      ...inventoryOf([backupEntry("scheduled-10", "scheduled", 10)]),
      lastPrune: { at: "2026-12-20T03:00:00.000Z", ok: true },
    };
    jobs([
      {
        type: "backup.schedule.run",
        status: "failed",
        payload: { slot: "2026-12-19T04:00:00.000Z" },
        finishedAt: "2026-12-19T04:30:00.000Z",
      },
      {
        type: "backup.schedule.run",
        status: "failed",
        payload: { slot: "2026-12-20T04:00:00.000Z" },
        finishedAt: "2026-12-20T04:30:00.000Z",
      },
    ]);
    state.operationRuns = {
      create: { failed: false, at: "2026-12-19T10:00:00.000Z" },
      delete: { failed: true, at: "2026-12-19T10:00:00.000Z" },
      prune: null,
    };
    await runBackupsTick(deps, signal);
    expect(raisedKeys().sort()).toEqual([
      "backup-failed:scheduled",
      "backup-operation-failed:delete",
      "backup-stale",
    ]);
    const scheduled = state.attention.find(
      (call) => call[0] === "raise" && call[1].key === "backup-failed:scheduled",
    );
    expect(scheduled?.[1]).toMatchObject({ severity: "critical", source: "backups" });
    expect(state.attention).toContainEqual(["resolve", "backup-operation-failed:create"]);
  });
});

describe("runBackupsTick, copy step", () => {
  const ME = "11111111-1111-4111-8111-111111111111";
  const TARGET = "backup-target-s3";
  const copied = (
    manifestSha256: string,
    expiresAt = "2027-01-30T04:00:00.000Z",
    encrypted = true,
  ) =>
    services.buildBackupSidecar({
      instance: ME,
      manifestSha256,
      manifestWithoutExpirySha256: "d".repeat(64),
      manifest: {
        name: "scheduled-10",
        createdAt: "2026-12-10T04:00:00.000Z",
        expiresAt,
        labels: { "openmapx.purpose": "scheduled" },
        scope: "instance",
        release: null,
      },
      payload: {
        file: services.payloadObjectName(ME, "scheduled-10", encrypted),
        sizeBytes: 1,
        sha256: "c".repeat(64),
        encrypted,
        recipients: encrypted ? [`age1${"q".repeat(58)}`] : [],
      },
    });
  const sidecarOf = (name: string) => `${ME}.${name}.omxbackup.json`;
  const failedCopy = (name: string, error: string) => ({
    type: "backup.copy.run",
    status: "failed" as const,
    payload: { name },
    finishedAt: "2026-12-10T05:00:00.000Z",
    error,
  });

  beforeEach(() => {
    state.targetId = TARGET;
    state.inventory = {
      ...inventoryOf([
        backupEntry("scheduled-09", "scheduled", 9),
        backupEntry("scheduled-10", "scheduled", 10),
        backupEntry("pre-update-x", "pre-update", 11),
        backupEntry("broken-12", "scheduled", 12, { corrupt: true }),
      ]),
      instanceId: ME,
      recipients: [`age1${"q".repeat(58)}`],
    };
    // The scheduled slot of the day is served, so only copies are enqueued.
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:10:00.000Z",
      },
    ]);
  });

  it("does not copy foreign imports", async () => {
    state.inventory = {
      ...inventoryOf([
        backupEntry("local", "scheduled", 9),
        backupEntry("import", "scheduled", 10, { foreign: true }),
      ]),
      instanceId: ME,
      recipients: [`age1${"q".repeat(58)}`],
    };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls()).toEqual([["backup.copy.run", { name: "local" }, null]]);
  });

  it("excludes failed integrity checks from copying", async () => {
    state.inventory = {
      ...inventoryOf([
        backupEntry("good", "scheduled", 9),
        backupEntry("broken", "scheduled", 10, {
          checks: { integrity: { ok: false, at: "2026-12-10T05:00:00.000Z" }, restoreTest: null },
        }),
      ]),
      instanceId: ME,
      recipients: [`age1${"q".repeat(58)}`],
    };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls()).toEqual([["backup.copy.run", { name: "good" }, null]]);
  });

  it("waits when another long job won the race to the queue", async () => {
    const enqueue = vi.fn().mockRejectedValue(new ActiveMaintenanceConflict());
    await expect(runBackupsTick({ ...deps, enqueue }, signal)).resolves.toBeUndefined();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith("backup.copy.run", expect.anything(), null);
  });

  it("enqueues one copy of the newest instance backup and none after two failures", async () => {
    await runBackupsTick(deps, signal);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([
      ["backup.copy.run", { name: "scheduled-10" }, null],
    ]);

    state.enqueueCalls = [];
    jobs([failedCopy("scheduled-10", "Access denied"), failedCopy("scheduled-10", "Timeout")]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);

    state.enqueueCalls = [];
    jobs([failedCopy("scheduled-10", "Access denied")]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toHaveLength(1);
  });

  it.each(["interrupted by restart", "interrupted by update", "interrupted by handoff"])(
    "does not count a copy that ended %s",
    async (error) => {
      jobs([failedCopy("scheduled-10", error), failedCopy("scheduled-10", "Access denied")]);
      await runBackupsTick(deps, signal);
      expect(enqueueCalls("backup.copy.run")).toEqual([
        ["backup.copy.run", { name: "scheduled-10" }, null],
      ]);
    },
  );

  it("does not keep scheduling a copy after local expiry was shortened", async () => {
    state.sidecarObjects = new Map([
      [sidecarOf("scheduled-10"), copied("b".repeat(64), "2027-02-01T04:00:00.000Z")],
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
  });

  it("does not skip work for an exact plaintext manifest match", async () => {
    state.sidecarObjects = new Map([
      [sidecarOf("scheduled-10"), copied("a".repeat(64), undefined, false)],
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toHaveLength(1);
  });

  it.each([{ recipients: [] }, { recipients: undefined }, { recipients: ["unsupported"] }])(
    "holds copying when host keys are unusable (case %#)",
    async ({ recipients }) => {
      state.inventory = { ...(state.inventory as BackupInventory), recipients };
      await runBackupsTick(deps, signal);
      expect(enqueueCalls()).toEqual([]);
      expect(raisedKeys()).toContain("backup-offhost-unencrypted");
    },
  );

  it("does not skip a same-name copy with a different manifest", async () => {
    state.sidecarObjects = new Map([[sidecarOf("scheduled-10"), copied("b".repeat(64))]]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toHaveLength(1);
  });

  it("enqueues nothing once this instance's sidecar of the newest backup exists", async () => {
    state.sidecarObjects = new Map([[sidecarOf("scheduled-10"), copied("a".repeat(64))]]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
    state.sidecarObjects = new Map([
      [`22222222-2222-4222-8222-222222222222.scheduled-10.omxbackup.json`, copied("a".repeat(64))],
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toHaveLength(1);
  });

  it.each(["backup.copy.run", "backup.verify.run"])("waits while a %s is active", async (type) => {
    jobs([{ type, status: "running", payload: { name: "scheduled-09" } }]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
  });

  it("enqueues no copy while a release lease is held or an update is open", async () => {
    releaseStatus({ open: false, releaseLeaseHeld: true });
    await runBackupsTick(deps, signal);
    releaseStatus({ open: true });
    await runBackupsTick(deps, signal);
    releaseStatusUnavailable();
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
  });

  it("enqueues nothing without a target, an instance id or a readable listing", async () => {
    state.targetId = null;
    await runBackupsTick(deps, signal);
    state.targetId = TARGET;
    state.sidecarObjects = null;
    await runBackupsTick(deps, signal);
    state.sidecarObjects = new Map();
    state.inventory = { ...(state.inventory as BackupInventory), instanceId: null };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
  });

  it("raises the copy failure and missing recipient warning from stored state", async () => {
    state.inventory = { ...(state.inventory as BackupInventory), recipients: [] };
    state.sidecarObjects = new Map([[sidecarOf("scheduled-10"), copied("a".repeat(64))]]);
    state.targetRuns = [
      {
        targetId: TARGET,
        finishedAt: "2026-12-10T06:00:00.000Z",
        ok: false,
        lastFailedAt: "2026-12-10T06:00:00.000Z",
      },
      {
        targetId: "backup-target-old",
        finishedAt: "2026-12-01T06:00:00.000Z",
        ok: false,
        lastFailedAt: "2026-12-01T06:00:00.000Z",
      },
    ];
    await runBackupsTick(deps, signal);
    expect(raisedKeys()).toEqual(
      expect.arrayContaining([`backup-copy-failed:${TARGET}`, "backup-offhost-unencrypted"]),
    );
    expect(state.attention).toContainEqual(["resolve", "backup-copy-failed:backup-target-old"]);
  });

  it("treats a target that waits for its settings as not set up: no copy, no copy failure", async () => {
    state.targetNotSetUp = true;
    state.inventory = { ...(state.inventory as BackupInventory), recipients: [] };
    state.raisedCopyFailureKeys = [`backup-copy-failed:${TARGET}`];
    jobs([failedCopy("scheduled-10", "Access denied")]);
    state.targetRuns = [
      {
        targetId: TARGET,
        finishedAt: "2026-12-10T06:00:00.000Z",
        ok: false,
        lastFailedAt: "2026-12-10T06:00:00.000Z",
      },
    ];
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
    expect(raisedKeys()).not.toContain(`backup-copy-failed:${TARGET}`);
    expect(raisedKeys()).not.toContain("backup-offhost-unencrypted");
    expect(state.attention).toContainEqual(["resolve", `backup-copy-failed:${TARGET}`]);
    expect(state.attention).toContainEqual(["resolve", "backup-offhost-unencrypted"]);

    state.targetNotSetUp = false;
    state.attention = [];
    await runBackupsTick(deps, signal);
    expect(raisedKeys()).toContain(`backup-copy-failed:${TARGET}`);
  });

  it("resolves the raised copy failure of a disabled target that never stored a retention run", async () => {
    state.targetId = null;
    state.raisedCopyFailureKeys = [`backup-copy-failed:${TARGET}`];
    await runBackupsTick(deps, signal);
    expect(state.attention).toContainEqual(["resolve", `backup-copy-failed:${TARGET}`]);
  });

  it("waits while a configuration handoff is active, and does not count a copy it cut", async () => {
    jobs([{ type: "platform.apply", status: "running" }]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toEqual([]);
    jobs([
      failedCopy("scheduled-10", "interrupted by handoff"),
      failedCopy("scheduled-10", "interrupted by handoff"),
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.copy.run")).toHaveLength(1);
  });
});

describe("runBackupsTick, restore test attention", () => {
  const MONDAY_W49 = "2026-11-30T06:00:00.000Z";
  const THURSDAY_W49 = "2026-12-03T12:00:00.000Z";
  const MONDAY_W50 = "2026-12-07T06:00:00.000Z";
  type RestoreTest = NonNullable<BackupInventory["restoreTests"]>[number];
  const test = (backup: string, at: string, outcome: "passed" | "failed" | "skipped" = "passed") =>
    ({
      at,
      backup,
      ok: outcome === "passed",
      durationMs: 1000,
      skipped: outcome === "skipped" ? "disk" : null,
      message: null,
    }) satisfies RestoreTest;
  const restoreTests = (tests: RestoreTest[]) => {
    state.inventory = { ...(state.inventory as BackupInventory), restoreTests: tests };
  };
  const inventory = (names: string[]) => {
    const tests = (state.inventory as BackupInventory).restoreTests;
    state.inventory = {
      ...inventoryOf(names.map((name) => backupEntry(name, "scheduled", Number(name.slice(1))))),
      ...(tests ? { restoreTests: tests } : {}),
    };
  };
  const tickAt = async (at: string) => {
    now(at);
    await runBackupsTick(deps, signal);
  };
  beforeEach(() => {
    settings({ scheduleEnabled: false, verifyWeekly: true });
    state.inventory = { ...inventoryOf([]), restoreTests: [] };
  });

  it("enqueues no restore test, whatever the record holds", async () => {
    inventory(["s2", "s3"]);
    await tickAt(THURSDAY_W49);
    restoreTests([test("s3", MONDAY_W49, "failed")]);
    await tickAt(MONDAY_W50);
    expect(enqueueCalls()).toEqual([]);
  });

  it("raises two weeks without a pass from the setup time, though retention keeps only three days of backups", async () => {
    // Thursday of 2026-W50; count retention has left the three newest daily backups.
    inventory(["s8", "s9", "s10"]);
    const verifyFailedRaise = (): AttentionInput | undefined =>
      state.attention.flatMap((call) =>
        call[0] === "raise" && call[1].key === "backup-verify-failed" ? [call[1]] : [],
      )[0];

    // Installed three weeks ago, in 2026-W47.
    state.installedAt = new Date("2026-11-19T10:00:00.000Z");
    await tickAt("2026-12-10T12:00:00.000Z");
    expect(verifyFailedRaise()).toMatchObject({
      title: "No restore test passed for two weeks",
      occurrenceRef: "2026-W49",
    });

    // Without a setup time the oldest backup, two days old, is all there is: nothing yet.
    for (const installedAt of [null, new Error("database unavailable")]) {
      state.attention = [];
      state.installedAt = installedAt;
      await tickAt("2026-12-10T12:00:00.000Z");
      expect(verifyFailedRaise()).toBeUndefined();
    }

    // An integrity failure does not erase the evidence of when the instance existed.
    if (state.inventory instanceof Error) throw state.inventory;
    state.inventory.backups.push(
      backupEntry("broken", "scheduled", 1, {
        createdAt: "2026-11-19T10:00:00.000Z",
        checks: { integrity: { ok: false, at: "2026-12-10T05:00:00.000Z" }, restoreTest: null },
      }),
    );
    await tickAt("2026-12-10T12:00:00.000Z");
    expect(verifyFailedRaise()).toMatchObject({ occurrenceRef: "2026-W49" });
  });

  it("raises the failed test from the record", async () => {
    inventory(["s2", "s3"]);
    restoreTests([test("s3", MONDAY_W49, "failed")]);
    await tickAt(THURSDAY_W49);
    expect(state.attention).toContainEqual([
      "raise",
      expect.objectContaining({
        key: "backup-verify-failed",
        clearance: "acknowledge",
        occurrenceRef: MONDAY_W49,
      }),
    ]);
  });
});

describe("backupsTickDeps().latestOperationRuns", () => {
  const rendered = (condition: unknown) => new PgDialect().sqlToQuery(condition as SQL);
  const row = (id: string, status: AdminJobStatus, recoveryRequired = false) => ({
    id,
    type: "backup.operation.run",
    status,
    payload: {},
    finishedAt: status === "running" ? null : new Date("2026-12-09T05:00:00.000Z"),
    createdAt: new Date("2026-12-09T04:00:00.000Z"),
    recoveryRequired,
  });

  beforeEach(() => {
    query.wheres = [];
    query.rows = [];
  });

  it("reads create and delete from backup.operation.run by operation, and prune from backup.prune", async () => {
    query.rows = [[row("job-create", "failed")], [row("job-delete", "running", true)], []];
    const runs = await backupsTickDeps().latestOperationRuns();
    expect(runs).toEqual({
      create: { failed: true, at: "2026-12-09T05:00:00.000Z", jobId: "job-create" },
      delete: { failed: true, at: "2026-12-09T04:00:00.000Z", jobId: "job-delete" },
      prune: null,
    });
    expect(query.wheres).toHaveLength(3);
    const [create, del, prune] = query.wheres.map(rendered);
    for (const [source, operation] of [
      [create, "create"],
      [del, "delete"],
    ] as const) {
      expect(source?.sql).toContain(`"admin_job"."type" = $1`);
      expect(source?.sql).toContain(`"admin_job"."payload"->>'operation' = $2`);
      expect(source?.params.slice(0, 2)).toEqual(["backup.operation.run", operation]);
      expect(source?.sql).toContain("recovery_required");
    }
    expect(prune?.sql).toContain(`"admin_job"."type" = $1`);
    expect(prune?.sql).not.toContain("'operation'");
    expect(prune?.params[0]).toBe("backup.prune");
    expect(prune?.sql).toContain("recovery_required");
  });

  it("reads a finished backup.prune job as the prune run", async () => {
    query.rows = [[], [], [{ ...row("job-prune", "failed"), type: "backup.prune" }]];
    expect((await backupsTickDeps().latestOperationRuns()).prune).toEqual({
      failed: true,
      at: "2026-12-09T05:00:00.000Z",
      jobId: "job-prune",
    });
  });
});

describe("registerBackupsTick", () => {
  it("registers a five-minute periodic task", () => {
    registerBackupsTick();
    expect(registerPeriodicTask).toHaveBeenCalledWith({
      name: BACKUPS_TICK_TASK,
      intervalMs: 300_000,
      run: expect.any(Function),
    });
    expect(BACKUPS_TICK_TASK).toBe("backups-tick");
  });
});
