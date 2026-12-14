import { BackupTargetNotSetUp } from "@openmapx/integration-framework/backup-target";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

const runCliMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const preparedRevision = `cfg1_${"p".repeat(43)}`;
const prepareGenerationMock = vi.hoisted(() => vi.fn());
vi.mock("../service-preparation", () => ({
  prepareServiceGeneration: (...args: unknown[]) => prepareGenerationMock(...args),
}));
const runAdminOperationMock = vi.hoisted(() =>
  vi
    .fn()
    .mockImplementation(async (_ctx, operation) =>
      "backupId" in operation
        ? { backupId: operation.backupId }
        : { completed: true, resourceId: operation.regionId ?? operation.dataTypeId },
    ),
);

// Stub the heavy import chain so the argv-guard tests don't bring in the real
// service registry, postgres client, or CLI runner. We only exercise pure
// validation helpers.
vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => "/repo",
}));
vi.mock("@openmapx/core", () => ({
  validatePublicUrl: (url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error("not a public url");
  },
}));
vi.mock("../admin-cli", () => ({
  assertValidBackupName: vi.fn(),
  runOpenmapxCliJobCommand: runCliMock,
}));
vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: runAdminOperationMock,
}));
const interruption = vi.hoisted(() => ({ now: null as "update" | "handoff" | null }));
vi.mock("../backup-interruption", () => ({
  activeBackupInterruption: async () => interruption.now,
}));
const inventory = vi.hoisted(() => ({
  backups: [] as Array<{
    backupId: string;
    scope?: string;
    foreign?: boolean;
    incompatibleKeys?: boolean;
    checks?: { integrity: { ok: boolean } };
    corrupt?: boolean;
    corruptReason?: string;
  }>,
  read: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock("../release-status", () => ({ readReleaseStatus: async () => ({ open: false }) }));
vi.mock("../backup-status", () => ({
  readBackupSettings: async () => ({ keepLocal: 1 }),
  readBackupInventory: inventory.read,
  invalidateBackupInventory: () => inventory.invalidate(),
}));
const INSTANCE = "11111111-1111-4111-8111-111111111111";
inventory.read.mockImplementation(async () => ({
  backups: inventory.backups,
  instanceId: INSTANCE,
  recipients: [`age1${"q".repeat(58)}`],
}));
const offHost = vi.hoisted(() => ({
  target: null as unknown as
    | import("../../__tests__/support/fake-backup-target").FakeBackupTarget
    | null,
  active: new Set<string>(),
}));
vi.mock("../backup-targets/registry", async (importActual) => ({
  ...(await importActual<typeof import("../backup-targets/registry")>()),
  activeBackupTarget: () =>
    offHost.target ? { id: "backup-target-s3", provider: offHost.target } : null,
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => [
      { manifest: { id: "valhalla" } },
      { manifest: { id: "osrm" } },
      { manifest: { id: "motis" } },
      { manifest: { id: "api" } },
    ],
  }),
}));

const enqueue = vi.fn().mockResolvedValue("queued-job");
const audit = vi.fn();
vi.mock("../job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
    findActive: async (type: string) =>
      offHost.active.has(type) ? { id: `active-${type}`, status: "running" } : null,
  },
}));
const { fakeBackupTarget } = await import("../../__tests__/support/fake-backup-target");
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: (...args: unknown[]) => audit(...args) }));
vi.mock("../../utils/require-admin", () => ({
  requireAdmin: async () => ({ user: { id: "admin" } }),
  getAdminSession: () => ({ user: { id: "admin" } }),
}));
const { adminOperationsRoute } = await import("../../routes/admin-operations");
const { AdminJobFailure } = await import("../admin-job-failure");
const { interruptedJobError } = await import("../job-interruption");

const {
  handleBackupOperationJob,
  handleBackupScheduleJob,
  handleBackupVerifyJob,
  handleDataOperationJob,
  handleServiceBulkJob,
} = await import("../admin-job-handlers");

const BACKUP_JOB_ID = "1d2b29cd-23de-4b19-8c32-86c196833b79";
function backupCtx(payload: Record<string, unknown>) {
  return {
    jobId: BACKUP_JOB_ID,
    payload,
    signal: new AbortController().signal,
    log: vi.fn(),
    setProgress: vi.fn(),
    checkpoint: vi.fn(),
  };
}
function agentCalls(kind: string) {
  return runAdminOperationMock.mock.calls
    .map((call) => call[1] as { kind: string })
    .filter((operation) => operation.kind === kind);
}

function retentionEntries(name: string, ok = true) {
  return [name, "new"].map((backupId, i) => ({
    backupId,
    createdAt: `2026-12-0${i + 1}T00:00:00Z`,
    labels: { "openmapx.purpose": "scheduled" },
    checks: { integrity: { ok: i === 0 || ok } },
  }));
}

describe("admin job handlers", () => {
  describe("backup operations", () => {
    it.each([
      { operation: "restore", name: "nightly" },
      {
        operation: "restore",
        name: "nightly",
        serviceIds: ["osrm"],
        stopRunning: true,
        leaveStopped: true,
      },
    ])("refuses a stored live restore job before any agent call (%o)", async (payload) => {
      runAdminOperationMock.mockClear();
      runCliMock.mockClear();
      await expect(handleBackupOperationJob(backupCtx(payload))).rejects.toThrow(
        "Unsupported backup operation: restore",
      );
      expect(runAdminOperationMock).not.toHaveBeenCalled();
      expect(runCliMock).not.toHaveBeenCalled();
    });

    it("derives an idempotent bounded backup ID when create omits one", async () => {
      runAdminOperationMock.mockClear();
      const ctx = {
        jobId: "1d2b29cd-23de-4b19-8c32-86c196833b79",
        payload: { operation: "create" },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
      await handleBackupOperationJob(ctx);
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        {
          kind: "backup.create",
          backupId: "job-1d2b29cd-23de-4b19-8c32-86c196833b79",
          labels: { "openmapx.purpose": "manual", "openmapx.job": BACKUP_JOB_ID },
        },
        "admin-job.backup.create",
      );
    });

    it("labels a manual backup and passes its scope", async () => {
      runAdminOperationMock.mockClear();
      await handleBackupOperationJob(
        backupCtx({
          operation: "create",
          name: "before-change",
          scope: { serviceIds: ["osrm"] },
          argv: ["--privileged"],
          path: "/etc",
        }),
      );
      expect(agentCalls("backup.create")[0]).toEqual({
        kind: "backup.create",
        backupId: "before-change",
        scope: { serviceIds: ["osrm"] },
        labels: { "openmapx.purpose": "manual", "openmapx.job": BACKUP_JOB_ID },
      });
    });

    it("refuses a scope naming an unknown service", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "create", name: "b", scope: { serviceIds: ["nope"] } }),
        ),
      ).rejects.toThrow();
      expect(agentCalls("backup.create")).toEqual([]);
    });

    it("rechecks a queued retention delete when the replacement failed verification", async () => {
      runAdminOperationMock.mockClear();
      inventory.backups = retentionEntries("good", false);
      await handleBackupOperationJob(
        backupCtx({ operation: "delete", name: "good", reason: "retention" }),
      );
      expect(agentCalls("backup.delete")).toEqual([]);
    });

    it("deletes for retention and says so in the result", async () => {
      inventory.backups = retentionEntries("2026-12-01T04-23-00Z");
      runAdminOperationMock.mockClear();
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "2026-12-01T04-23-00Z", reason: "retention" }),
        ),
      ).resolves.toEqual({
        operation: "delete",
        backupId: "2026-12-01T04-23-00Z",
        reason: "retention",
      });
      expect(agentCalls("backup.delete")).toEqual([
        { kind: "backup.delete", backupId: "2026-12-01T04-23-00Z" },
      ]);
      await expect(
        handleBackupOperationJob(backupCtx({ operation: "delete", name: "b", reason: "other" })),
      ).rejects.toThrow(/reason/);
    });

    it.each([
      ["create", { operation: "create", name: "b" }],
      ["delete", { operation: "delete", name: "b" }],
    ])("drops the cached inventory when a %s settles, also on failure", async (_name, payload) => {
      runAdminOperationMock.mockClear();
      inventory.invalidate.mockClear();
      await handleBackupOperationJob(backupCtx(payload));
      expect(inventory.invalidate).toHaveBeenCalledTimes(1);
      runAdminOperationMock.mockRejectedValueOnce(new Error("agent failed"));
      await expect(handleBackupOperationJob(backupCtx(payload))).rejects.toThrow("agent failed");
      expect(inventory.invalidate).toHaveBeenCalledTimes(2);
    });
  });

  describe("off-host copies of backup operations", () => {
    const stored = (...names: string[]) => {
      for (const name of names)
        offHost.target?.objects.set(name, {
          bytes: new Uint8Array([1]),
          lastModified: "2026-12-01T00:00:00.000Z",
        });
    };
    const beforeEachCase = () => {
      runAdminOperationMock.mockClear();
      inventory.read.mockClear();
      enqueue.mockClear();
      offHost.target = fakeBackupTarget();
      offHost.active.clear();
    };

    it("enqueues a copy of a new manual backup as its last step when asked", async () => {
      beforeEachCase();
      const ctx = backupCtx({ operation: "create", name: "before-change", copyOffHost: true });
      await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
        operation: "create",
        backupId: "before-change",
        copyJobId: "queued-job",
      });
      expect(enqueue).toHaveBeenCalledWith("backup.copy.run", { name: "before-change" }, null);
      expect(agentCalls("backup.create")).toHaveLength(1);
      expect(inventory.read).toHaveBeenCalledExactlyOnceWith({ maxAgeMs: 0 });
      expect(runAdminOperationMock).toHaveBeenCalledBefore(inventory.read);
      expect(inventory.read).toHaveBeenCalledBefore(enqueue);
    });

    it.each([
      { recipients: [], problem: /no backup recipients/i },
      { recipients: ["unsupported-key"], problem: /cannot encrypt/i },
      { recipients: undefined, problem: /unknown/i },
    ])(
      "keeps the local create and explains unusable host keys (case %#)",
      async ({ recipients, problem }) => {
        beforeEachCase();
        inventory.read.mockResolvedValueOnce({ backups: [], instanceId: INSTANCE, recipients });
        const ctx = backupCtx({ operation: "create", name: "before-change", copyOffHost: true });
        await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
          operation: "create",
          backupId: "before-change",
        });
        expect(agentCalls("backup.create")).toHaveLength(1);
        expect(enqueue).not.toHaveBeenCalled();
        expect(offHost.target?.calls()).toEqual([]);
        const log = ctx.log.mock.calls.flat().join(" ");
        expect(log).toMatch(problem);
        expect(log).toMatch(/before-change.*local/i);
        expect(log).toMatch(/off-host copy.*not queued/i);
        expect(log).toContain("BACKUP_RECIPIENTS");
        expect(log).not.toContain("unsupported-key");
      },
    );

    it("keeps the local create when the agent cannot confirm encryption", async () => {
      beforeEachCase();
      inventory.read.mockRejectedValueOnce(new Error("private agent detail"));
      const ctx = backupCtx({ operation: "create", name: "before-change", copyOffHost: true });
      await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
        operation: "create",
        backupId: "before-change",
      });
      expect(enqueue).not.toHaveBeenCalled();
      const log = ctx.log.mock.calls.flat().join(" ");
      expect(log).toMatch(/off-host copy.*not queued/i);
      expect(log).toMatch(/agent|inventory/i);
      expect(log).not.toContain("private agent detail");
    });

    it("logs a copy it cannot enqueue and still succeeds, leaving the copy to the schedule", async () => {
      beforeEachCase();
      enqueue.mockRejectedValueOnce(new Error("database unavailable"));
      const ctx = backupCtx({ operation: "create", name: "before-change", copyOffHost: true });
      await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
        operation: "create",
        backupId: "before-change",
      });
      expect(ctx.log).toHaveBeenCalledWith(
        expect.stringContaining("database unavailable"),
        "stderr",
      );
    });

    it.each(["backup.copy.run", "backup.verify.run"])(
      "leaves the copy to the schedule while a %s job is active",
      async (type) => {
        beforeEachCase();
        offHost.active.add(type);
        const ctx = backupCtx({ operation: "create", name: "before-change", copyOffHost: true });
        await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
          operation: "create",
          backupId: "before-change",
        });
        expect(enqueue).not.toHaveBeenCalled();
        expect(ctx.log).toHaveBeenCalledWith(expect.stringMatching(/copy or a restore test/));
      },
    );

    it("copies nothing when no target is enabled or the create did not ask", async () => {
      beforeEachCase();
      await handleBackupOperationJob(backupCtx({ operation: "create", name: "b" }));
      offHost.target = null;
      await handleBackupOperationJob(
        backupCtx({ operation: "create", name: "b", copyOffHost: true }),
      );
      expect(enqueue).not.toHaveBeenCalled();
      expect(inventory.read).not.toHaveBeenCalled();
    });

    it("deletes a copy only on the target without asking the agent", async () => {
      beforeEachCase();
      stored(`${INSTANCE}.b1.omxbackup.json`, `${INSTANCE}.b1.omxbackup.age`);
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "b1", locations: ["target"] }),
        ),
      ).resolves.toEqual({
        operation: "delete",
        backupId: "b1",
        locations: ["target"],
        deletedOnTarget: [`${INSTANCE}.b1.omxbackup.json`, `${INSTANCE}.b1.omxbackup.age`],
      });
      expect(agentCalls("backup.delete")).toEqual([]);
      expect(offHost.target?.objects.size).toBe(0);
    });

    it("deletes both copies by default, the target's first", async () => {
      beforeEachCase();
      stored(`${INSTANCE}.b1.omxbackup.json`, `${INSTANCE}.b1.omxbackup`);
      runAdminOperationMock.mockImplementationOnce(async (_ctx, operation) => {
        // The target's copy is gone before the agent is asked.
        expect(offHost.target?.objects.size).toBe(0);
        return { backupId: operation.backupId };
      });
      await expect(
        handleBackupOperationJob(backupCtx({ operation: "delete", name: "b1" })),
      ).resolves.toMatchObject({ backupId: "b1", deletedOnTarget: expect.any(Array) });
      expect(agentCalls("backup.delete")).toEqual([{ kind: "backup.delete", backupId: "b1" }]);
    });

    it("keeps the target's copies when count retention deletes a local backup", async () => {
      beforeEachCase();
      stored(`${INSTANCE}.b1.omxbackup.json`);
      inventory.backups = retentionEntries("b1");
      await handleBackupOperationJob(
        backupCtx({ operation: "delete", name: "b1", reason: "retention" }),
      );
      expect(offHost.target?.calls()).toEqual([]);
      expect(agentCalls("backup.delete")).toHaveLength(1);
    });

    it("fails a delete that names the target while none is enabled, and deletes locally by default", async () => {
      beforeEachCase();
      offHost.target = null;
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "b1", locations: ["target"] }),
        ),
      ).rejects.toThrow("No backup target is enabled");
      await expect(
        handleBackupOperationJob(backupCtx({ operation: "delete", name: "b1" })),
      ).resolves.toEqual({ operation: "delete", backupId: "b1" });
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "b1", locations: ["elsewhere"] }),
        ),
      ).rejects.toThrow(/location/);
    });

    it("treats a target that is not set up like none, failing only a delete that names it", async () => {
      beforeEachCase();
      const refusal = new BackupTargetNotSetUp("Set the endpoint and the bucket");
      const waiting = { ...fakeBackupTarget(), notSetUp: () => refusal };
      offHost.target = waiting;
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "b1", locations: ["target"] }),
        ),
      ).rejects.toBe(refusal);
      const ctx = backupCtx({ operation: "delete", name: "b1" });
      await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
        operation: "delete",
        backupId: "b1",
      });
      expect(agentCalls("backup.delete")).toEqual([{ kind: "backup.delete", backupId: "b1" }]);
      expect(ctx.log).not.toHaveBeenCalledWith(expect.anything(), "stderr");
      expect(waiting.calls()).toEqual([]);

      const created = backupCtx({ operation: "create", name: "b2", copyOffHost: true });
      await expect(handleBackupOperationJob(created)).resolves.toEqual({
        operation: "create",
        backupId: "b2",
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(created.log).not.toHaveBeenCalledWith(expect.anything(), "stderr");
    });

    it("leaves the local backup when the target's delete fails on a delete that names both", async () => {
      beforeEachCase();
      stored(`${INSTANCE}.b1.omxbackup.json`);
      offHost.target?.failing("delete", new Error("Access denied"));
      await expect(
        handleBackupOperationJob(
          backupCtx({ operation: "delete", name: "b1", locations: ["local", "target"] }),
        ),
      ).rejects.toThrow("Access denied");
      expect(agentCalls("backup.delete")).toEqual([]);
    });

    it.each([
      ["list", new Error("connect ETIMEDOUT")],
      ["delete", new Error("Access denied")],
    ] as const)(
      "deletes locally by default when the target's %s fails, and reports the failure",
      async (call, error) => {
        beforeEachCase();
        stored(`${INSTANCE}.b1.omxbackup.json`);
        offHost.target?.failing(call, error);
        const ctx = backupCtx({ operation: "delete", name: "b1" });
        await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
          operation: "delete",
          backupId: "b1",
          targetError: error.message,
        });
        expect(agentCalls("backup.delete")).toEqual([{ kind: "backup.delete", backupId: "b1" }]);
        expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining(error.message), "stderr");
      },
    );
  });

  describe("scheduled backups", () => {
    it("creates a scheduled instance backup named after the slot even without export keys", async () => {
      runAdminOperationMock.mockClear();
      inventory.backups = [];
      inventory.read
        .mockClear()
        .mockResolvedValueOnce({ backups: [], instanceId: INSTANCE, recipients: [] });
      const ctx = backupCtx({ slot: "2026-12-01T04:23:00.000Z" });
      await expect(handleBackupScheduleJob(ctx)).resolves.toEqual({
        backupId: "2026-12-01T04-23-00Z",
        slot: "2026-12-01T04:23:00.000Z",
      });
      expect(inventory.read).toHaveBeenCalledWith({ maxAgeMs: 0 });
      expect(runAdminOperationMock).toHaveBeenCalledTimes(1);
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        {
          kind: "backup.create",
          backupId: "2026-12-01T04-23-00Z",
          labels: { "openmapx.purpose": "scheduled", "openmapx.job": BACKUP_JOB_ID },
        },
        "admin-job.backup.schedule",
      );
    });

    it("does not create again when the slot's backup exists", async () => {
      runAdminOperationMock.mockClear();
      inventory.backups = [{ backupId: "2026-12-01T04-23-00Z", scope: "instance" }];
      await expect(
        handleBackupScheduleJob(backupCtx({ slot: "2026-12-01T04:23:00.000Z" })),
      ).resolves.toEqual({ backupId: "2026-12-01T04-23-00Z", slot: "2026-12-01T04:23:00.000Z" });
      expect(agentCalls("backup.create")).toEqual([]);
      inventory.backups = [];
    });

    it.each([
      [{ corrupt: true, corruptReason: "missing_manifest" }, "missing_manifest"],
      [{ corrupt: true, corruptReason: "missing_file", scope: "instance" }, "missing_file"],
      [{ scope: "services" }, "scope services"],
      [{ scope: "instance", foreign: true }, "another instance"],
      [{ scope: "instance", incompatibleKeys: true }, "incompatible keys"],
      [{ scope: "instance", checks: { integrity: { ok: false } } }, "failed integrity check"],
    ])(
      "fails when an entry that is not a usable instance backup holds the slot's name: %o",
      async (entry, reason) => {
        runAdminOperationMock.mockClear();
        inventory.backups = [{ backupId: "2026-12-01T04-23-00Z", ...entry }];
        await expect(
          handleBackupScheduleJob(backupCtx({ slot: "2026-12-01T04:23:00.000Z" })),
        ).rejects.toThrow(
          `The entry 2026-12-01T04-23-00Z holds this slot's name but is not a usable instance backup (${reason})`,
        );
        expect(agentCalls("backup.create")).toEqual([]);
        inventory.backups = [];
      },
    );

    it.each([undefined, "", "yesterday", "2026-12-01T04:23:00Z"])(
      "refuses a slot that is not an ISO time: %s",
      async (slot) => {
        runAdminOperationMock.mockClear();
        await expect(handleBackupScheduleJob(backupCtx({ slot }))).rejects.toThrow(/slot/);
        expect(runAdminOperationMock).not.toHaveBeenCalled();
      },
    );

    it("drops the cached inventory when it settles", async () => {
      inventory.invalidate.mockClear();
      await handleBackupScheduleJob(backupCtx({ slot: "2026-12-02T04:23:00.000Z" }));
      expect(inventory.invalidate).toHaveBeenCalledTimes(1);
    });
  });

  describe("backup verification", () => {
    const restorePayload = {
      name: "nightly",
      level: "restore",
      manifestWithoutExpirySha256: "a".repeat(64),
    };

    it("binds the test to the selected manifest and excludes a replacement from failures", async () => {
      const ctx = backupCtx(restorePayload);
      runAdminOperationMock.mockResolvedValueOnce({
        integrity: null,
        restoreTestCancelled: "replacement",
      });
      const failure = await handleBackupVerifyJob(ctx).catch((error: Error) => error);
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        {
          kind: "backup.verify",
          backupId: "nightly",
          level: "restore",
          manifestWithoutExpirySha256: "a".repeat(64),
        },
        "admin-job.backup.verify",
      );
      expect(failure).toBeInstanceOf(AdminJobFailure);
      expect(interruptedJobError((failure as Error).message)).toBe(true);
    });

    it("asks the agent to verify the named backup at the given level", async () => {
      runAdminOperationMock.mockClear();
      runAdminOperationMock.mockResolvedValueOnce({
        integrity: { at: "2026-12-01T05:00:00.000Z", ok: true },
      });
      const ctx = backupCtx({ name: "nightly", level: "integrity" });
      await expect(handleBackupVerifyJob(ctx)).resolves.toEqual({
        backupId: "nightly",
        level: "integrity",
        integrity: { at: "2026-12-01T05:00:00.000Z", ok: true },
      });
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        { kind: "backup.verify", backupId: "nightly", level: "integrity" },
        "admin-job.backup.verify",
      );
    });

    it("fails when the backup does not pass, keeping the check", async () => {
      runAdminOperationMock.mockResolvedValueOnce({
        integrity: { at: "2026-12-01T05:00:00.000Z", ok: false },
      });
      await expect(
        handleBackupVerifyJob(backupCtx({ name: "nightly", level: "integrity" })),
      ).rejects.toMatchObject({
        message: "Backup nightly failed its integrity check",
        result: { integrity: { ok: false } },
      });
    });

    it.each([
      ["after integrity passed", { at: "2026-12-01T05:00:00.000Z", ok: true }],
      ["before integrity was read", null],
    ] as const)(
      "ends a verification an update cancelled %s as interrupted by update, which no failure count includes",
      async (_when, integrity) => {
        runAdminOperationMock.mockResolvedValueOnce({ integrity, restoreTestCancelled: "update" });
        const failure = (await handleBackupVerifyJob(backupCtx(restorePayload)).catch(
          (error: unknown) => error,
        )) as InstanceType<typeof AdminJobFailure>;
        expect(failure).toBeInstanceOf(AdminJobFailure);
        expect(failure.message).toBe("interrupted by update");
        expect(failure.result).toEqual({
          backupId: "nightly",
          level: "restore",
          integrity,
          restoreTestCancelled: "update",
        });
        expect(interruptedJobError(failure.message)).toBe(true);
      },
    );

    it.each([
      [
        "after integrity passed",
        { at: "2026-12-01T05:00:00.000Z", ok: true },
        "deletion",
        "the backup's deletion",
      ],
      ["before integrity was read", null, "deletion", "the backup's deletion"],
    ] as const)(
      "fails a verification cancelled %s, never reporting it as passed",
      async (_when, integrity, reason, cause) => {
        runAdminOperationMock.mockResolvedValueOnce({ integrity, restoreTestCancelled: reason });
        await expect(handleBackupVerifyJob(backupCtx(restorePayload))).rejects.toMatchObject({
          message: `The verification of backup nightly was cancelled by ${cause}`,
          result: {
            backupId: "nightly",
            level: "restore",
            integrity,
            restoreTestCancelled: reason,
          },
        });
      },
    );

    it("ends a restore test that failed without a result while an update is active as interrupted by update", async () => {
      interruption.now = "update";
      try {
        runAdminOperationMock.mockRejectedValueOnce(new Error("The operations agent is busy"));
        await expect(handleBackupVerifyJob(backupCtx(restorePayload))).rejects.toThrow(
          /^interrupted by update$/,
        );
        // An integrity check is not cut short by an update's prepare; its failure is its own.
        runAdminOperationMock.mockRejectedValueOnce(new Error("The operations agent is busy"));
        await expect(
          handleBackupVerifyJob(backupCtx({ name: "nightly", level: "integrity" })),
        ).rejects.toThrow("The operations agent is busy");
      } finally {
        interruption.now = null;
      }
    });

    it.each([null, "handoff"] as const)(
      "keeps the failure of a restore test without a result while %s is active",
      async (active) => {
        interruption.now = active;
        try {
          runAdminOperationMock.mockRejectedValueOnce(new Error("Backup not found: nightly"));
          await expect(handleBackupVerifyJob(backupCtx(restorePayload))).rejects.toThrow(
            "Backup not found: nightly",
          );
        } finally {
          interruption.now = null;
        }
      },
    );

    it("leaves a pending observation and a cancelled job to the runner", async () => {
      interruption.now = "update";
      try {
        const { JobObservationPending } = await import("../admin-job-failure");
        const pending = new JobObservationPending("transport");
        runAdminOperationMock.mockRejectedValueOnce(pending);
        await expect(handleBackupVerifyJob(backupCtx(restorePayload))).rejects.toBe(pending);
        const controller = new AbortController();
        controller.abort();
        const aborted = new Error("cancelled");
        runAdminOperationMock.mockRejectedValueOnce(aborted);
        await expect(
          handleBackupVerifyJob({
            ...backupCtx(restorePayload),
            signal: controller.signal,
          }),
        ).rejects.toBe(aborted);
      } finally {
        interruption.now = null;
      }
    });

    it("refuses an unknown level", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleBackupVerifyJob(backupCtx({ name: "nightly", level: "deep" })),
      ).rejects.toThrow(/level/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });
  });

  describe("data operations", () => {
    function dataCtx(payload: Record<string, unknown>) {
      return {
        jobId: "job",
        payload,
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
    }

    // Queuing normalized countries makes the actual execution parser reject a valid request.
    it.each([
      [
        { region: "europe/germany", countries: "de, at", failFast: true },
        {
          kind: "data.update",
          regionId: "europe/germany",
          countryCodes: ["DE", "AT"],
          failFast: true,
        },
      ],
      [{ countries: "  , " }, { kind: "data.update" }],
      [{}, { kind: "data.update" }],
    ])("executes actual update route payload %j exactly once", async (raw, effect) => {
      enqueue.mockClear();
      audit.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const preview = await app.inject({
          method: "POST",
          url: "/admin/operations/update/preview",
          payload: raw,
        });
        expect(preview.statusCode).toBe(200);
        expect(preview.json().preview.length).toBeGreaterThan(0);
        const response = await app.inject({
          method: "POST",
          url: "/admin/operations/update/run",
          payload: raw,
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        const ctx = dataCtx(payload);
        await handleDataOperationJob(ctx);
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect, "admin-job.data.update"]]);
        expect(payload).toEqual({ operation: "update", version: 1, input: raw });
        expect(audit.mock.calls[0]?.[0].details).toEqual(preview.json().input);
      } finally {
        await app.close();
      }
    });

    it.each([
      ["download-osm", { region: "  " }, { kind: "data.downloadOsm" }],
      [
        "convert-overpass",
        { region: " europe/germany " },
        { kind: "data.convertOverpass", regionId: "europe/germany" },
      ],
      ["clean", { target: " osm " }, { kind: "data.clean", dataTypeId: "osm" }],
      [
        "overture-sync",
        { region: " europe/germany " },
        { kind: "data.overtureSync", regionId: "europe/germany" },
      ],
      [
        "overture-conflate",
        { region: " europe/germany " },
        { kind: "data.overtureConflate", regionId: "europe/germany" },
      ],
      [
        "search-index-build",
        { region: " europe/germany " },
        { kind: "data.searchIndexBuild", regionId: "europe/germany" },
      ],
    ])("round trips other transforming catalogue input %s", async (id, raw, effect) => {
      enqueue.mockClear();
      audit.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const response = await app.inject({
          method: "POST",
          url: `/admin/operations/${id}/run`,
          payload: raw,
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        expect(payload).toEqual({
          operation: id,
          version: 1,
          input: raw,
        });
        const ctx = dataCtx(payload);
        const result = await handleDataOperationJob(ctx);
        if (id === "overture-sync")
          expect(result).toEqual({ operation: "overture-sync", resourceId: "europe/germany" });
        expect(runCliMock).not.toHaveBeenCalled();
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect, `admin-job.data.${id}`]]);
        if (id === "overture-conflate")
          expect(audit.mock.calls[0]?.[0].details).toEqual({
            region: "europe/germany",
            restart: false,
          });
        if (id === "clean") expect(audit.mock.calls[0]?.[0].details).toEqual({ target: "osm" });
      } finally {
        await app.close();
      }
    });

    it.each([undefined, null])("executes a parameterless raw %j route payload", async (raw) => {
      enqueue.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/admin/operations/download-fonts/run",
          ...(raw === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, payload: "null" }),
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        expect(payload).toEqual({ operation: "download-fonts", version: 1, input: {} });
        await handleDataOperationJob(dataCtx(payload));
        expect(runAdminOperationMock.mock.calls.map((call) => call[1])).toEqual([
          { kind: "data.downloadFonts" },
        ]);
      } finally {
        await app.close();
      }
    });

    it("rejects extra keys and transformed-array forgeries before enqueue or execution", async () => {
      enqueue.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        for (const input of [{ countries: ["DE"] }, { argv: ["--privileged"] }]) {
          const response = await app.inject({
            method: "POST",
            url: "/admin/operations/update/run",
            payload: input,
          });
          expect(response.statusCode).toBe(400);
          await expect(
            handleDataOperationJob(dataCtx({ operation: "update", version: 1, input })),
          ).rejects.toThrow(/Invalid input/);
        }
        expect(enqueue).not.toHaveBeenCalled();
        expect(runAdminOperationMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("re-validates the stored input before submitting", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({ operation: "overture-conflate", version: 1, input: { region: "../etc" } }),
        ),
      ).rejects.toThrow(/region/);
      await expect(
        handleDataOperationJob(dataCtx({ operation: "search-index-build", version: 1, input: {} })),
      ).rejects.toThrow(/region/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });

    it("rejects conflation jobs of another catalog version and forwards both modes exactly", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({
            operation: "overture-conflate",
            version: 2,
            input: { region: "europe/germany", restart: true },
          }),
        ),
      ).rejects.toThrow(/catalog version 2; current is 1/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
      for (const restart of [false, true]) {
        const ctx = dataCtx({
          operation: "overture-conflate",
          version: 1,
          input: { region: "europe/germany", restart },
        });
        await handleDataOperationJob(ctx);
        expect(runAdminOperationMock).toHaveBeenLastCalledWith(
          ctx,
          {
            kind: "data.overtureConflate",
            regionId: "europe/germany",
            ...(restart ? { restart: true } : {}),
          },
          "admin-job.data.overture-conflate",
        );
      }
    });

    it("rejects unknown operations and stale catalog versions", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(dataCtx({ operation: "rm-rf", version: 1, input: {} })),
      ).rejects.toThrow("Unsupported data operation: rm-rf");
      await expect(
        handleDataOperationJob(dataCtx({ operation: "link", version: 99, input: {} })),
      ).rejects.toThrow(/catalog version 99; current is 1/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });

    it("does not forward caller URL, output path, argv, or environment for API-key generation", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({
            operation: "generate-api-keys",
            version: 1,
            input: {
              repoUrl: "https://attacker.example/catalog.git",
              output: "/tmp/attacker",
              argv: ["--output", "/etc/passwd"],
              environment: { NODE_OPTIONS: "--require=/tmp/payload" },
            },
          }),
        ),
      ).rejects.toThrow();
      expect(runAdminOperationMock).not.toHaveBeenCalled();

      const ctx = dataCtx({ operation: "generate-api-keys", version: 1, input: {} });
      await expect(handleDataOperationJob(ctx)).rejects.toThrow();
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });
  });

  describe("bulk service operations", () => {
    it.each(["update", "pull", "stage", "recreate"])(
      "refuses a stored %s before any generation or service action",
      async (action) => {
        prepareGenerationMock.mockClear();
        runAdminOperationMock.mockClear();
        const checkpoint = vi.fn();
        await expect(
          handleServiceBulkJob({
            jobId: "retired-bulk-job",
            payload: { action, serviceIds: ["valhalla"] },
            signal: new AbortController().signal,
            log: vi.fn(),
            setProgress: vi.fn(),
            checkpoint,
          }),
        ).rejects.toThrow("Unsupported bulk service action");
        expect(prepareGenerationMock).not.toHaveBeenCalled();
        expect(runAdminOperationMock).not.toHaveBeenCalled();
        expect(checkpoint).not.toHaveBeenCalled();
      },
    );
    it("prepares one full generation before bulk Start and carries it to deterministic target children", async () => {
      prepareGenerationMock.mockReset().mockResolvedValue({
        revisionId: preparedRevision,
        coordinatorMode: "ensure-running",
        hardlinks: { applied: true, entries: 0, linked: 0, skipped: 0, pruned: 0 },
      });
      runAdminOperationMock.mockClear();
      const ctx = {
        jobId: "bulk-start-fixture",
        payload: { action: "start", serviceIds: ["valhalla", "osrm"] },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
      await handleServiceBulkJob(ctx);
      expect(prepareGenerationMock).toHaveBeenCalledTimes(1);
      expect(prepareGenerationMock).toHaveBeenCalledWith(ctx, "bulk-start", {
        coordinatorMode: "ensure-running",
      });
      expect(runAdminOperationMock.mock.calls.map((call) => call[1])).toEqual([
        {
          kind: "service.start",
          serviceId: "valhalla",
          expectedConfigurationRevisionId: preparedRevision,
        },
        {
          kind: "service.start",
          serviceId: "osrm",
          expectedConfigurationRevisionId: preparedRevision,
        },
      ]);
      expect(runAdminOperationMock.mock.calls.map((call) => call[3])).toEqual([
        { durableIdentity: "valhalla" },
        { durableIdentity: "osrm" },
      ]);
    });
    it("starts no bulk target when full preparation or hardlinks fail", async () => {
      prepareGenerationMock.mockReset().mockRejectedValue(new Error("synthetic hardlink failure"));
      runAdminOperationMock.mockClear();
      await expect(
        handleServiceBulkJob({
          jobId: "bulk-start-refusal",
          payload: { action: "start", serviceIds: ["valhalla", "osrm"] },
          signal: new AbortController().signal,
          log: vi.fn(),
          setProgress: vi.fn(),
          checkpoint: vi.fn(),
        }),
      ).rejects.toThrow("synthetic hardlink failure");
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });
    it("does not continue a batch after unknown admission even with continueOnError", async () => {
      const { OpsObservationPending } = await import("../ops-client");
      const pending = new OpsObservationPending(
        { kind: "service.build", operationKey: "opk1_abcdefghijklmnop" },
        "transport",
      );
      runAdminOperationMock.mockClear();
      runAdminOperationMock.mockRejectedValueOnce(pending);
      await expect(
        handleServiceBulkJob({
          jobId: "job",
          payload: { action: "build", serviceIds: ["valhalla", "osrm"], continueOnError: true },
          signal: new AbortController().signal,
          log: vi.fn(),
          setProgress: vi.fn(),
          checkpoint: vi.fn(),
        }),
      ).rejects.toBe(pending);
      expect(runAdminOperationMock).toHaveBeenCalledTimes(1);
    });

    it.each(["continue", "fail-fast", "all-failed", "unknown", "cancel"] as const)(
      "checkpoints exact batch results before failure: %s",
      async (mode) => {
        const { ApiOpsError, OpsObservationPending } = await import("../ops-client");
        const { AdminJobFailure } = await import("../admin-job-failure");
        const controller = new AbortController();
        const pending = new OpsObservationPending(
          { kind: "service.build", operationKey: "opk1_abcdefghijklmnop" },
          "transport",
        );
        runAdminOperationMock.mockClear();
        runAdminOperationMock.mockImplementationOnce(async () => {
          if (mode === "all-failed") throw new ApiOpsError("runtime");
          return { completed: true };
        });
        runAdminOperationMock.mockImplementationOnce(async () => {
          if (mode === "unknown") throw pending;
          if (mode === "cancel") {
            controller.abort();
            throw new DOMException("Aborted", "AbortError");
          }
          throw new ApiOpsError("runtime");
        });
        if (mode === "continue" || mode === "all-failed")
          runAdminOperationMock.mockImplementationOnce(async () => {
            if (mode === "all-failed") throw new ApiOpsError("runtime");
            return { completed: true };
          });
        const checkpoints: Record<string, unknown>[] = [];
        const ctx = {
          jobId: "batch",
          payload: {
            action: "build",
            serviceIds: ["valhalla", "osrm", "api"],
            ...(mode === "fail-fast" ? {} : { continueOnError: true }),
          },
          signal: controller.signal,
          log: vi.fn(),
          setProgress: vi.fn(),
          checkpointResult: { retained: true } as Record<string, unknown>,
          checkpoint: async (value: Record<string, unknown>) => {
            checkpoints.push(structuredClone(value));
            ctx.checkpointResult = value;
          },
        };
        const failure = await handleServiceBulkJob(ctx).catch((error) => error);
        if (mode === "unknown") expect(failure).toBe(pending);
        else if (mode === "cancel") expect(failure.name).toBe("AbortError");
        else expect(failure).toBeInstanceOf(AdminJobFailure);
        const batch = {
          outcome: mode === "all-failed" ? "failed" : "partial",
          completedServiceIds:
            mode === "all-failed" ? [] : mode === "continue" ? ["valhalla", "api"] : ["valhalla"],
          failedServiceIds:
            mode === "all-failed"
              ? ["valhalla", "osrm", "api"]
              : mode === "unknown" || mode === "cancel"
                ? []
                : ["osrm"],
          skippedServiceIds:
            mode === "unknown" || mode === "cancel" ? ["api"] : mode === "fail-fast" ? ["api"] : [],
        };
        expect(checkpoints[0]).toMatchObject({
          retained: true,
          serviceBatch: { completedServiceIds: mode === "all-failed" ? [] : ["valhalla"] },
        });
        expect(checkpoints.at(-1)).toMatchObject({ retained: true, serviceBatch: batch });
        if (mode !== "unknown" && mode !== "cancel")
          expect(failure.result.serviceBatch).toEqual(batch);
        expect(runAdminOperationMock.mock.calls.map((call) => call[1].serviceId)).toEqual(
          mode === "continue" || mode === "all-failed"
            ? ["valhalla", "osrm", "api"]
            : ["valhalla", "osrm"],
        );
      },
    );

    it("submits one typed lifecycle operation per exact service ID", async () => {
      runAdminOperationMock.mockClear();
      const ctx = {
        jobId: "job",
        payload: { action: "restart", serviceIds: ["valhalla", "osrm"] },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
      await handleServiceBulkJob(ctx);
      expect(runAdminOperationMock.mock.calls.map((call) => call.slice(1))).toEqual([
        [
          { kind: "service.restart", serviceId: "valhalla" },
          "admin-job.service.restart",
          { durableIdentity: "valhalla" },
        ],
        [
          { kind: "service.restart", serviceId: "osrm" },
          "admin-job.service.restart",
          { durableIdentity: "osrm" },
        ],
      ]);
      expect(runCliMock).not.toHaveBeenCalled();
    });

    it("records the services a stop batch stopped before it failed", async () => {
      runAdminOperationMock.mockClear();
      runAdminOperationMock
        .mockResolvedValueOnce({ completed: true })
        .mockRejectedValueOnce(new Error("stop failed"));
      const checkpoints: Record<string, unknown>[] = [];
      const ctx = {
        jobId: "job",
        payload: { action: "stop", serviceIds: ["valhalla", "osrm"] },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(async (value: Record<string, unknown>) => {
          checkpoints.push(structuredClone(value));
        }),
      };
      await expect(handleServiceBulkJob(ctx)).rejects.toThrow("stop failed");
      expect(checkpoints).toEqual([
        { action: "stop", completedServiceIds: ["valhalla"], failedServiceIds: [] },
      ]);
    });

    it("uses the bounded build-all variant and typed region options", async () => {
      runAdminOperationMock.mockClear();
      runAdminOperationMock.mockResolvedValueOnce({
        completedServiceIds: ["osrm"],
        failedServiceIds: [],
      });
      const ctx = {
        jobId: "job",
        payload: {
          action: "build",
          all: true,
          region: "europe/germany",
          continueOnError: false,
        },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
      await handleServiceBulkJob(ctx);
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        { kind: "services.buildAll", regionId: "europe/germany", failFast: true },
        "admin-job.services.build-all",
      );
    });

    it.each(["--all", "missing-service"])(
      "rejects service ID %s before submitting",
      async (serviceId) => {
        runAdminOperationMock.mockClear();
        await expect(
          handleServiceBulkJob({
            jobId: "job",
            payload: { action: "start", serviceIds: [serviceId] },
            signal: new AbortController().signal,
            log: vi.fn(),
            setProgress: vi.fn(),
            checkpoint: vi.fn(),
          }),
        ).rejects.toThrow();
        expect(runAdminOperationMock).not.toHaveBeenCalled();
      },
    );
  });
});
