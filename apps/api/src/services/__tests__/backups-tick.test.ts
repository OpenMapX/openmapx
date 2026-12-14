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
    scheduleTime: string;
    keepLocal: number;
    verifyWeekly: boolean;
  };
  inventory: BackupInventory | Error;
  release: ReleaseStatus | ReleaseStatusUnavailable;
  jobs: StoredJob[];
  installedAt: Date | null | Error;
  startedAt: Date;
  staleFallbackSince: string | null;
  operationRuns: Awaited<ReturnType<BackupsTickDeps["latestOperationRuns"]>>;
  enqueueCalls: Array<[AdminJobType, Record<string, unknown>, string | null]>;
  enqueueError: Error | null;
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
const inventoryWithPreUpdate = (names: string[]) => {
  state.inventory = inventoryOf(
    names.map((name, index) => backupEntry(name, "pre-update", index + 1)),
  );
};
const inventoryWithScheduled = (count: number) => {
  state.inventory = inventoryOf(
    Array.from({ length: count }, (_, index) =>
      backupEntry(`scheduled-${String(index + 1).padStart(2, "0")}`, "scheduled", index + 1),
    ),
  );
};
const enqueueThrows = (error: Error) => {
  state.enqueueError = error;
};
const enqueueCalls = (type?: string) =>
  state.enqueueCalls.filter((call) => type === undefined || call[0] === type);
const createdJobs = (type: string) =>
  state.jobs.filter((job) => job.type === type && job.id.startsWith("created-"));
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
  scheduleSlotServed: async (slot) =>
    state.jobs.some(
      (job) =>
        job.type === "backup.schedule.run" &&
        ((job.payload as { slot?: string })?.slot === slot.toISOString() ||
          (job.startedAt !== null && Date.parse(job.startedAt) >= slot.getTime())),
    ),
  failedRetentionDeletesSince: async (since) =>
    state.jobs.flatMap((job) => {
      const payload = job.payload as { operation?: string; name?: string; reason?: string };
      return job.type === "backup.operation.run" &&
        job.status === "failed" &&
        payload.operation === "delete" &&
        payload.reason === "retention" &&
        job.finishedAt !== null &&
        Date.parse(job.finishedAt) >= since.getTime() &&
        payload.name !== undefined
        ? [payload.name]
        : [];
    }),
  installedAt: async () => {
    if (state.installedAt instanceof Error) throw state.installedAt;
    return state.installedAt;
  },
  startedAt: () => state.startedAt,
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
    if (state.enqueueError) throw state.enqueueError;
    if (
      type === "backup.schedule.run" &&
      state.jobs.some((job) => isActive(job) && job.type === type)
    )
      throw new ActiveMaintenanceConflict();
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
  restoreVerifyRunsSince: async (since) =>
    state.jobs
      .filter(
        (job) =>
          job.type === "backup.verify.run" &&
          (job.payload as { level?: string }).level === "restore" &&
          (job.status === "succeeded" || job.status === "failed") &&
          job.finishedAt !== null &&
          Date.parse(job.finishedAt) >= since.getTime(),
      )
      .reverse()
      .map((job) => ({
        status: job.status,
        error: job.error,
        finishedAt: job.finishedAt,
        name: (job.payload as { name?: string }).name ?? null,
      })),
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
    settings: { scheduleEnabled: true, scheduleTime: "04:00", keepLocal: 3, verifyWeekly: false },
    inventory: inventoryOf([backupEntry("scheduled-10", "scheduled", 10)]),
    release: { update: null, progress: null, open: false } as ReleaseStatus,
    jobs: [],
    installedAt: new Date("2026-01-01T00:00:00Z"),
    startedAt: new Date("2026-01-01T00:00:00Z"),
    staleFallbackSince: null,
    operationRuns: { create: null, delete: null, prune: null },
    enqueueCalls: [],
    enqueueError: null,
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
  it("enqueues exactly one catch-up after a long outage, without an actor", async () => {
    now("2026-12-10T12:00:00Z");
    jobs([]);
    await runBackupsTick(deps, signal);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("does not enqueue again for a slot whose job already ended", async () => {
    jobs([
      {
        type: "backup.schedule.run",
        status: "failed",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("enqueues nothing while the schedule is off", async () => {
    settings({ scheduleEnabled: false });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("one job per slot when two runs see the same inventory", async () => {
    await Promise.all([runBackupsTick(deps, signal), runBackupsTick(deps, signal)]);
    expect(createdJobs("backup.schedule.run")).toHaveLength(1);
  });

  it.each(["platform.apply", "extension.install", "extension.remove", "backup.operation.run"])(
    "waits while %s is active",
    async (type) => {
      jobs([{ type, status: "running", payload: { operation: "apply" } }]);
      await runBackupsTick(deps, signal);
      expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    },
  );

  it("waits while release.status reports an open update, and while it cannot be read", async () => {
    releaseStatus({ open: true, update: { backupId: "pre-update-a" } });
    await runBackupsTick(deps, signal);
    releaseStatusUnavailable();
    await runBackupsTick(deps, signal);
    state.release = { unavailable: true, unreadable: true };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("does not wait for a data job", async () => {
    jobs([{ type: "data.operation.run", status: "running" }]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toHaveLength(1);
  });

  it("starts one scheduled backup even when an update check is running", async () => {
    jobs([{ type: "system.update", status: "running", payload: { operation: "check" } }]);
    await runBackupsTick(deps, signal);
    expect(state.jobs.filter((job) => job.type === "backup.schedule.run")).toHaveLength(1);
  });

  it("treats a maintenance-slot refusal as waiting", async () => {
    enqueueThrows(new ActiveMaintenanceConflict());
    await expect(runBackupsTick(deps, signal)).resolves.toBeUndefined();
  });

  it("still reports through attention items when an enqueue fails otherwise, and then fails", async () => {
    enqueueThrows(new Error("database unavailable"));
    await expect(runBackupsTick(deps, signal)).rejects.toThrow("database unavailable");
    expect(attentionCalls().length).toBeGreaterThan(0);
  });

  it("supersedes a slot whose job never started", async () => {
    jobs([
      {
        type: "backup.schedule.run",
        status: "queued",
        payload: { slot: "2026-12-09T04:00:00.000Z" },
      },
    ]);
    now("2026-12-10T05:00:00Z");
    await runBackupsTick(deps, signal);
    // The queued job holds the maintenance slot; backup-stale reports the gap.
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("counts a slot as served by an older slot's run that started after it", async () => {
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-09T04:00:00.000Z" },
        startedAt: "2026-12-10T04:10:00.000Z",
        finishedAt: "2026-12-10T09:00:00.000Z",
      },
    ]);
    now("2026-12-10T09:05:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("enqueues the next slot after a run that started before it", async () => {
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-09T04:00:00.000Z" },
        startedAt: "2026-12-09T04:01:00.000Z",
        finishedAt: "2026-12-09T05:00:00.000Z",
      },
    ]);
    now("2026-12-10T05:00:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("uses the instance's offset for an empty schedule time", async () => {
    settings({ scheduleTime: "" });
    state.inventory = {
      ...inventoryOf([]),
      instanceId: "2b1f9a0e-0000-4000-8000-000000000000",
    };
    const { slotOffsetMinutes } = await import("../backup-schedule");
    const offset = slotOffsetMinutes("2b1f9a0e-0000-4000-8000-000000000000");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      [
        "backup.schedule.run",
        { slot: new Date(Date.UTC(2026, 11, 10, 4, offset)).toISOString() },
        null,
      ],
    ]);
  });

  it("takes no slot from before the install and the next slot when it arrives", async () => {
    state.installedAt = new Date("2026-12-10T11:00:00Z");
    now("2026-12-10T11:01:00Z");
    await runBackupsTick(deps, signal);
    now("2026-12-11T03:59:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    now("2026-12-11T04:01:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-11T04:00:00.000Z" }, null],
    ]);
  });

  it("takes today's slot on an instance installed before it", async () => {
    state.installedAt = new Date("2026-12-10T03:00:00Z");
    now("2026-12-10T04:02:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("catches up exactly once on an instance installed long ago and down for days", async () => {
    state.installedAt = new Date("2025-06-01T00:00:00Z");
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-05T04:00:00.000Z" },
        startedAt: "2026-12-05T04:00:10.000Z",
        finishedAt: "2026-12-05T05:00:00.000Z",
      },
    ]);
    now("2026-12-10T12:00:00Z");
    await runBackupsTick(deps, signal);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("catches up as before when the install time cannot be read", async () => {
    state.installedAt = new Error("database unavailable");
    now("2026-12-10T12:00:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("takes no slot from before the API started on an instance without an account yet", async () => {
    state.installedAt = null;
    state.startedAt = new Date("2026-12-10T05:00:00Z");
    now("2026-12-10T05:01:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
  });

  it("takes a slot after the API started on an instance without an account yet", async () => {
    state.installedAt = null;
    state.startedAt = new Date("2026-12-10T03:00:00Z");
    now("2026-12-10T04:01:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-10T04:00:00.000Z" }, null],
    ]);
  });

  it("counts from the oldest remaining account once the first one is deleted", async () => {
    // The first account dated 2026-01-01; the oldest left was created after the missed slot.
    state.installedAt = new Date("2026-12-10T08:00:00Z");
    now("2026-12-10T12:00:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    now("2026-12-11T04:01:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([
      ["backup.schedule.run", { slot: "2026-12-11T04:00:00.000Z" }, null],
    ]);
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

  it("waits for the release lease before scheduling a backup during host update preparation", async () => {
    releaseStatus({ open: false, releaseLeaseHeld: true });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    releaseStatus({ open: false });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toHaveLength(1);
  });

  it("waits for the release lease before pruning during host update preparation", async () => {
    settings({ scheduleEnabled: false });
    inventoryWithPreUpdate(["pre-update-a", "pre-update-b", "pre-update-c", "pre-update-d"]);
    releaseStatus({ open: false, releaseLeaseHeld: true });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
    expect(enqueueCalls("backup.schedule.run")).toEqual([]);
    releaseStatus({ open: false });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").length).toBeGreaterThan(0);
  });

  it("enqueues retention deletes once, without an actor, and keeps the backup an open update names", async () => {
    inventoryWithPreUpdate(["pre-update-a", "pre-update-b", "pre-update-c", "pre-update-d"]);
    releaseStatus({ open: true, update: { backupId: "pre-update-a" } });
    await runBackupsTick(deps, signal);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([
      [
        "backup.operation.run",
        { operation: "delete", name: "pre-update-b", reason: "retention" },
        null,
      ],
    ]);
  });

  it("deletes the oldest scheduled backups beyond the count to keep", async () => {
    inventoryWithScheduled(5);
    settings({ keepLocal: 3 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([
      [
        "backup.operation.run",
        { operation: "delete", name: "scheduled-01", reason: "retention" },
        null,
      ],
      [
        "backup.operation.run",
        { operation: "delete", name: "scheduled-02", reason: "retention" },
        null,
      ],
    ]);
  });

  it("never deletes unsafe or incomplete entries, nor reads import leftovers", async () => {
    const broken = (name: string, corruptReason: Entry["corruptReason"]): Entry =>
      ({
        backupId: name,
        createdAt: "2026-12-01T04:00:00.000Z",
        labels: { "openmapx.purpose": "scheduled" },
        serviceCount: 0,
        volumeCount: 0,
        totalBytes: 0,
        corrupt: true,
        corruptReason,
      }) as Entry;
    state.inventory = {
      ...inventoryOf([
        broken("scheduled-00", "unsafe_entry"),
        broken("scheduled-000", "missing_file"),
        backupEntry("scheduled-08", "scheduled", 8),
        backupEntry("scheduled-09", "scheduled", 9),
      ]),
      importLeftovers: [".import-0123456789abcdef"],
    };
    settings({ keepLocal: 1 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([
      [
        "backup.operation.run",
        { operation: "delete", name: "scheduled-08", reason: "retention" },
        null,
      ],
    ]);
  });

  it("counts pre-extension-update backups per extension from their label", async () => {
    const ext = (name: string, day: number, extension?: string) =>
      backupEntry(name, "pre-extension-update", day, {
        labels: {
          "openmapx.purpose": "pre-extension-update",
          ...(extension ? { "openmapx.extension": extension } : {}),
        },
      });
    state.inventory = inventoryOf([
      ext("x1", 1, "alpha"),
      ext("x2", 2, "alpha"),
      ext("x3", 3, "alpha"),
      ext("y1", 1, "beta"),
      ext("n1", 1),
      ext("n2", 2),
    ]);
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual(["x1"]);
  });

  it("skips a retention delete of a name whose delete is already active", async () => {
    inventoryWithScheduled(5);
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
      {
        type: "backup.operation.run",
        status: "running",
        payload: { operation: "delete", name: "scheduled-01" },
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
      "scheduled-02",
    ]);
  });

  it.each([
    { type: "backup.copy.run", payload: { name: "scheduled-01" } },
    { type: "backup.verify.run", payload: { name: "scheduled-01", level: "restore" } },
  ])(
    "skips only the backup an active $type reads and deletes the rest",
    async ({ type, payload }) => {
      inventoryWithScheduled(5);
      jobs([
        {
          type: "backup.schedule.run",
          status: "succeeded",
          payload: { slot: "2026-12-10T04:00:00.000Z" },
          finishedAt: "2026-12-10T04:30:00.000Z",
        },
        { type, status: "running", payload },
      ]);
      await runBackupsTick(deps, signal);
      expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
        "scheduled-02",
      ]);
    },
  );

  it("plans no retention delete while a scheduled backup is active", async () => {
    inventoryWithScheduled(10);
    settings({ keepLocal: 3 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "running",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
  });

  it("plans no retention delete behind the scheduled backup it has just enqueued", async () => {
    inventoryWithScheduled(10);
    settings({ keepLocal: 3 });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.schedule.run")).toHaveLength(1);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
  });

  it("plans no retention delete while a manual create is active", async () => {
    inventoryWithScheduled(10);
    settings({ keepLocal: 3 });
    jobs([{ type: "backup.operation.run", status: "queued", payload: { operation: "create" } }]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
  });

  it("plans no retention delete while an extension install is active", async () => {
    inventoryWithScheduled(10);
    settings({ keepLocal: 3 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
      { type: "extension.install", status: "running", payload: { extensionId: "demo-ext" } },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
  });

  it("plans retention deletes during an update check", async () => {
    inventoryWithScheduled(4);
    settings({ keepLocal: 3 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
      { type: "system.update", status: "running", payload: { operation: "check" } },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
      "scheduled-01",
    ]);
  });

  it("leaves a backup whose retention delete failed within the hour, and tries it again later", async () => {
    inventoryWithScheduled(5);
    settings({ keepLocal: 3 });
    const scheduled: FakeJob = {
      type: "backup.schedule.run",
      status: "succeeded",
      payload: { slot: "2026-12-10T04:00:00.000Z" },
      finishedAt: "2026-12-10T04:30:00.000Z",
    };
    const failedDelete: FakeJob = {
      type: "backup.operation.run",
      status: "failed",
      payload: { operation: "delete", name: "scheduled-01", reason: "retention" },
      finishedAt: "2026-12-10T11:30:00.000Z",
    };
    jobs([scheduled, failedDelete]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
      "scheduled-02",
    ]);

    state.enqueueCalls = [];
    jobs([scheduled, failedDelete]);
    now("2026-12-10T12:31:00Z");
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
      "scheduled-01",
      "scheduled-02",
    ]);
  });

  it("does not back off for a failed manual delete of the same name", async () => {
    inventoryWithScheduled(4);
    settings({ keepLocal: 3 });
    jobs([
      {
        type: "backup.schedule.run",
        status: "succeeded",
        payload: { slot: "2026-12-10T04:00:00.000Z" },
        finishedAt: "2026-12-10T04:30:00.000Z",
      },
      {
        type: "backup.operation.run",
        status: "failed",
        payload: { operation: "delete", name: "scheduled-01" },
        finishedAt: "2026-12-10T11:30:00.000Z",
      },
    ]);
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run").map((call) => call[1].name)).toEqual([
      "scheduled-01",
    ]);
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

  it("plans no count deletion when release.status cannot be read", async () => {
    releaseStatusUnavailable();
    inventoryWithScheduled(10);
    settings({ keepLocal: 3 });
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
    state.release = { unavailable: true, unreadable: true };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls()).toEqual([]);
  });

  it("still takes the scheduled backup when the observation cannot be saved", async () => {
    state.inventory = inventoryOf([]);
    state.staleFallbackSince = "2026-12-05T12:00:00.000Z";
    const error = new Error("Cannot record the schedule");
    const observeSchedule = vi.fn().mockRejectedValue(error);
    await expect(runBackupsTick({ ...deps, observeSchedule }, signal)).rejects.toBe(error);
    expect(observeSchedule).toHaveBeenCalledWith(true, state.now);
    expect(enqueueCalls("backup.schedule.run")).toHaveLength(1);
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

  it("does not replace or copy local backups with foreign imports", async () => {
    settings({ keepLocal: 1 });
    state.inventory = {
      ...inventoryOf([
        backupEntry("local", "scheduled", 9),
        backupEntry("import", "scheduled", 10, { foreign: true }),
      ]),
      instanceId: ME,
      recipients: [`age1${"q".repeat(58)}`],
    };
    await runBackupsTick(deps, signal);
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
    expect(enqueueCalls("backup.copy.run")).toEqual([["backup.copy.run", { name: "local" }, null]]);
  });

  it("excludes failed integrity checks from count retention and copying", async () => {
    settings({ keepLocal: 1 });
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
    expect(enqueueCalls("backup.operation.run")).toEqual([]);
    expect(enqueueCalls("backup.copy.run")).toEqual([["backup.copy.run", { name: "good" }, null]]);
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
    "holds only copying when host keys are unusable (case %#)",
    async ({ recipients }) => {
      state.inventory = { ...(state.inventory as BackupInventory), recipients };
      settings({ keepLocal: 1 });
      await runBackupsTick(deps, signal);
      expect(enqueueCalls("backup.copy.run")).toEqual([]);
      expect(enqueueCalls("backup.operation.run")).toHaveLength(1);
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

describe("runBackupsTick, verify step", () => {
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
    state.enqueueCalls = [];
    await runBackupsTick(deps, signal);
    return enqueueCalls("backup.verify.run");
  };
  const failedVerify = (finishedAt: string, error: string) => ({
    type: "backup.verify.run",
    status: "failed" as const,
    payload: { name: "s3", level: "restore" },
    finishedAt,
    error,
  });

  beforeEach(() => {
    settings({ scheduleEnabled: false, verifyWeekly: true });
    state.inventory = { ...inventoryOf([]), restoreTests: [] };
  });

  it("tests once per ISO week even after the tested backup was deleted", async () => {
    restoreTests([test("s1", MONDAY_W49)]);
    // s1 was pruned on Thursday by count retention.
    inventory(["s2", "s3"]);
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    expect(await tickAt(MONDAY_W50)).toEqual([
      [
        "backup.verify.run",
        { name: "s3", level: "restore", manifestWithoutExpirySha256: "d".repeat(64) },
        null,
      ],
    ]);
  });

  it.each(["failed", "skipped"] as const)(
    "counts a %s test as this week's test",
    async (outcome) => {
      restoreTests([test("s2", MONDAY_W49, outcome)]);
      inventory(["s2", "s3"]);
      expect(await tickAt(THURSDAY_W49)).toEqual([]);
    },
  );

  it("tests the newest instance backup, not a corrupt or services-scope one", async () => {
    state.inventory = {
      ...inventoryOf([
        backupEntry("s2", "scheduled", 2),
        backupEntry("pre-update-3", "pre-update", 3),
        backupEntry("broken-4", "scheduled", 4, { corrupt: true }),
        backupEntry("foreign-5", "scheduled", 5, { foreign: true }),
      ]),
      restoreTests: [],
    };
    expect(await tickAt(THURSDAY_W49)).toEqual([
      [
        "backup.verify.run",
        { name: "s2", level: "restore", manifestWithoutExpirySha256: "d".repeat(64) },
        null,
      ],
    ]);
  });

  it("enqueues none while one runs or an update is active", async () => {
    inventory(["s2", "s3"]);
    state.inventory = { ...(state.inventory as BackupInventory), verifying: true };
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    state.inventory = { ...(state.inventory as BackupInventory), verifying: false };
    for (const active of [
      { type: "backup.verify.run", status: "queued" as const, payload: { name: "s2" } },
      { type: "backup.copy.run", status: "running" as const, payload: { name: "s2" } },
      { type: "platform.apply", status: "running" as const },
    ]) {
      jobs([active]);
      expect(await tickAt(THURSDAY_W49)).toEqual([]);
    }
    jobs([]);
    releaseStatus({ open: false, releaseLeaseHeld: true });
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    releaseStatus({ open: true });
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    releaseStatusUnavailable();
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
  });

  it("enqueues none with the weekly test off or from an agent that reports no tests", async () => {
    inventory(["s2", "s3"]);
    settings({ verifyWeekly: false });
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    settings({ verifyWeekly: true });
    const { restoreTests: _absent, ...older } = state.inventory as BackupInventory;
    state.inventory = older;
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
  });

  it("keeps local failures when a foreign import reuses the tested name", async () => {
    state.inventory = {
      ...inventoryOf([
        backupEntry("s2", "scheduled", 2),
        backupEntry("s3", "scheduled", 3, { foreign: true }),
      ]),
      restoreTests: [],
    };
    jobs([
      failedVerify("2026-12-01T05:00:00.000Z", "failed"),
      failedVerify("2026-12-02T05:00:00.000Z", "failed"),
    ]);
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    expect(raisedKeys()).toContain("backup-verify-failed");
  });

  it("stops after two failed verify jobs in a week and ignores interrupted ones", async () => {
    inventory(["s2", "s3"]);
    jobs([
      failedVerify("2026-12-01T05:00:00.000Z", "The operations agent is busy"),
      failedVerify("2026-12-02T05:00:00.000Z", "interrupted by update"),
      failedVerify("2026-12-02T06:00:00.000Z", "interrupted by restart"),
      failedVerify("2026-12-02T07:00:00.000Z", "interrupted by backup replacement"),
    ]);
    expect(await tickAt(THURSDAY_W49)).toHaveLength(1);
    jobs([
      failedVerify("2026-12-01T05:00:00.000Z", "The operations agent is busy"),
      failedVerify("2026-12-02T05:00:00.000Z", "Backup s3 not found"),
    ]);
    expect(await tickAt(THURSDAY_W49)).toEqual([]);
    expect(raisedKeys()).toContain("backup-verify-failed");
    // A new week starts afresh.
    expect(await tickAt(MONDAY_W50)).toEqual([
      [
        "backup.verify.run",
        { name: "s3", level: "restore", manifestWithoutExpirySha256: "d".repeat(64) },
        null,
      ],
    ]);
  });

  it("waits when another long job won the race to the queue", async () => {
    inventory(["s2", "s3"]);
    enqueueThrows(new ActiveMaintenanceConflict());
    await expect(tickAt(THURSDAY_W49)).resolves.toHaveLength(1);
  });

  it("raises two weeks without a pass from the setup time, though retention keeps only three days of backups", async () => {
    settings({ keepLocal: 3 });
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

describe("backupsTickDeps().scheduleSlotServed", () => {
  beforeEach(() => {
    query.wheres = [];
    query.rows = [];
  });

  it("matches the slot's own run or a scheduled run started at or after the slot", async () => {
    query.rows = [[{ id: "job-late" }]];
    await expect(
      backupsTickDeps().scheduleSlotServed(new Date("2026-12-10T04:00:00.000Z")),
    ).resolves.toBe(true);
    const source = new PgDialect().sqlToQuery(query.wheres[0] as SQL);
    expect(source.sql).toContain(`"admin_job"."type" = $1`);
    expect(source.sql).toContain(`"admin_job"."payload"->>'slot' = $2`);
    expect(source.sql).toContain(`"admin_job"."started_at" >= $3`);
    expect(source.params.slice(0, 2)).toEqual(["backup.schedule.run", "2026-12-10T04:00:00.000Z"]);
    query.rows = [[]];
    await expect(
      backupsTickDeps().scheduleSlotServed(new Date("2026-12-10T04:00:00.000Z")),
    ).resolves.toBe(false);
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
