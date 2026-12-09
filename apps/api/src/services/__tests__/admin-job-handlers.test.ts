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
const inventory = vi.hoisted(() => ({
  backups: [] as Array<{
    backupId: string;
    scope?: string;
    corrupt?: boolean;
    corruptReason?: string;
  }>,
  read: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock("../backup-status", () => ({
  readBackupInventory: (...args: unknown[]) => {
    inventory.read(...args);
    return Promise.resolve({ backups: inventory.backups });
  },
  invalidateBackupInventory: () => inventory.invalidate(),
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
  jobRunner: { enqueue: (...args: unknown[]) => enqueue(...args) },
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: (...args: unknown[]) => audit(...args) }));
vi.mock("../../utils/require-admin", () => ({
  requireAdmin: async () => ({ user: { id: "admin" } }),
  getAdminSession: () => ({ user: { id: "admin" } }),
}));
const { adminOperationsRoute } = await import("../../routes/admin-operations");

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

describe("admin job handlers", () => {
  describe("backup operations", () => {
    it("submits only typed backup IDs and options to the operations agent", async () => {
      runAdminOperationMock.mockClear();
      const ctx = {
        jobId: "1d2b29cd-23de-4b19-8c32-86c196833b79",
        payload: {
          operation: "restore",
          name: "nightly",
          serviceIds: ["valhalla", "osrm"],
          stopRunning: true,
          argv: ["--privileged"],
          path: "/etc",
        },
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };

      await expect(handleBackupOperationJob(ctx)).resolves.toEqual({
        operation: "restore",
        backupId: "nightly",
      });
      expect(runAdminOperationMock).toHaveBeenCalledWith(
        ctx,
        {
          kind: "backup.restore",
          backupId: "nightly",
          serviceIds: ["valhalla", "osrm"],
          stopRunning: true,
        },
        "admin-job.backup.restore",
      );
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
        backupCtx({ operation: "create", name: "before-change", scope: { serviceIds: ["osrm"] } }),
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

    it("deletes for retention and says so in the result", async () => {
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

    it("passes leaveStopped to a restore", async () => {
      runAdminOperationMock.mockClear();
      await handleBackupOperationJob(
        backupCtx({ operation: "restore", name: "nightly", leaveStopped: true }),
      );
      expect(agentCalls("backup.restore")).toEqual([
        { kind: "backup.restore", backupId: "nightly", leaveStopped: true },
      ]);
    });

    it.each([
      ["create", { operation: "create", name: "b" }],
      ["restore", { operation: "restore", name: "b" }],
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

  describe("scheduled backups", () => {
    it("creates a scheduled instance backup named after the slot", async () => {
      runAdminOperationMock.mockClear();
      inventory.backups = [];
      inventory.read.mockClear();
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
