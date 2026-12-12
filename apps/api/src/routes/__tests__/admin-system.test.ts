import { createApiClient } from "@openmapx/core";
import { downloadAdminDiagnosticsReport } from "@openmapx/core/api-admin-sdk";
import { AUDIT_ACTION_NAMES } from "@openmapx/core/api-contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActiveMaintenanceConflict } from "../../services/active-maintenance-conflict";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../../services/open-update-guard";
import { mockAdminSession } from "../../test/auth.js";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const session = mockAdminSession();
const requireAdmin = vi.fn().mockResolvedValue(session);
const enqueue = vi.fn().mockResolvedValue("job-system-1");
const findActive = vi.fn().mockResolvedValue(null);
const audit = vi.fn().mockResolvedValue(undefined);
const storedReportRows = vi.fn().mockResolvedValue([]);
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => storedReportRows() }) }) }) },
}));
const apiService = {
  serviceId: "api",
  containerState: "running",
  pinnedImage: `ghcr.io/openmapx/api@sha256:${"a".repeat(64)}`,
  runningImageId: `sha256:${"b".repeat(64)}`,
  localImageId: `sha256:${"a".repeat(64)}`,
  releaseMember: true,
  state: "update_available",
};
const systemInspection = {
  dockerReachable: true,
  composeReady: true,
  maintenanceReady: true,
  release: {
    configuredSelector: "preview",
    currentReleaseId: "release-old",
    availableReleaseId: "release-123",
    availableVersion: "0.1.0-alpha.1",
    availableDigest: "a".repeat(64),
    currentSourceRevision: "c".repeat(40),
    currentCreatedAt: "2026-11-01T00:00:00.000Z",
  },
  services: [apiService],
};
const runningRelease = { currentReleaseId: "release-old", currentImagesBytes: 3e9 };
const serviceDrift: { services: Array<{ serviceId: string; drift?: string }> } = {
  services: [
    { serviceId: "api", drift: "current" },
    { serviceId: "web", drift: "definition" },
    { serviceId: "redis", drift: "missing" },
    { serviceId: "traefik" },
  ],
};
const backupInventory = {
  backups: [
    { backupId: "pre-update-0", createdAt: "2026-11-30T04:23:00.000Z" },
    { backupId: "pre-update-1", createdAt: "2026-12-01T04:23:00.000Z" },
  ],
  nextCursor: null,
};
const executeAndWait = vi.fn(
  async (_client: unknown, operation: { kind: string }): Promise<unknown> =>
    operation.kind === "release.inspect"
      ? runningRelease
      : operation.kind === "services.inspect"
        ? serviceDrift
        : operation.kind === "backup.list"
          ? backupInventory
          : systemInspection,
);
const checkRow = vi.fn(async (): Promise<unknown> => null);
const resolveSetting = vi.fn(async (_key: string): Promise<unknown> => true);
const nextCheck = new Date("2026-12-09T05:12:00.000Z");
const scheduledUpdateCheckAt = vi.fn((_lastAttemptAt: Date | null) => nextCheck);
vi.mock("../../services/update-check-store", () => ({
  readUpdateCheck: () => checkRow(),
  readSavedPlatformConfiguration: async () => undefined,
}));
vi.mock("../../services/settings", () => ({
  resolveSetting: (key: string) => resolveSetting(key),
}));
vi.mock("../../services/update-check", () => ({
  scheduledUpdateCheckAt: (lastAttemptAt: Date | null) => scheduledUpdateCheckAt(lastAttemptAt),
}));
const opsClient = {};
const roomyFilesystem = (id: string, sharedWith: string[] = []) => ({
  id,
  totalBytes: 100e9,
  freeBytes: 50e9,
  totalInodes: null,
  freeInodes: null,
  sharedWith,
  level: "ok",
});
const roomyStorage = {
  measuredAt: "2026-12-08T10:00:00.000Z",
  filesystems: [roomyFilesystem("data", ["docker"]), roomyFilesystem("state")],
};
const readStorageStatus = vi.fn().mockResolvedValue(roomyStorage);

vi.mock("../../utils/require-admin", () => ({
  requireAdmin: (...args: unknown[]) => requireAdmin(...args),
  getAdminSession: () => session,
}));
vi.mock("../../utils/audit-log", () => ({
  writeAuditLog: (...args: unknown[]) => audit(...args),
}));
vi.mock("../../utils/rate-limit", () => ({
  systemMaintenanceLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  systemUpdateCheckLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  diagnosticsReportDownloadLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("../../services/ops-client", () => ({
  createApiOpsClient: () => opsClient,
  createDurableOpsKey: () => `opk1_${"a".repeat(43)}`,
  executeAndWait: (client: unknown, operation: { kind: string }) =>
    executeAndWait(client, operation),
}));
const installedManifests = vi.fn(async (): Promise<Array<{ id: string; manifest: unknown }>> => []);
vi.mock("../../services/extension-state", () => ({
  installedExtensionManifests: () => installedManifests(),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
    findActive: (...args: unknown[]) => findActive(...args),
  },
}));
vi.mock("../../services/storage-status", () => ({
  readStorageStatus: () => readStorageStatus(),
}));
const closedRelease = { update: null, progress: null, open: false };
const readReleaseStatus = vi.fn().mockResolvedValue(closedRelease);
vi.mock("../../services/release-status", () => ({
  readReleaseStatus: (...args: unknown[]) => readReleaseStatus(...args),
}));

type RetainedRow = {
  id: string;
  type: string;
  protocol: { updateRequest?: { actorId: string; key: string } };
};
/** Jobs another request retained, which this route's enqueue calls do not show. */
const concurrentRequests: RetainedRow[] = [];
/** The jobs enqueued with a request identity, as the job table keeps them. */
function retainedRequests(): RetainedRow[] {
  return [
    ...concurrentRequests,
    ...enqueue.mock.calls.flatMap((call, index) => {
      const protocol = call[4] as RetainedRow["protocol"] | undefined;
      const result = enqueue.mock.settledResults[index];
      return protocol?.updateRequest && result?.type === "fulfilled"
        ? [{ id: result.value as string, type: call[0] as string, protocol }]
        : [];
    }),
  ];
}
vi.mock("../../services/system-update-request", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/system-update-request")>();
  return {
    ...actual,
    findSystemUpdateRequest: async (request: { actorId: string; key: string; digest: string }) =>
      actual.matchSystemUpdateRequest(
        request,
        retainedRequests().filter(
          (row) =>
            row.protocol.updateRequest?.actorId === request.actorId &&
            row.protocol.updateRequest?.key === request.key,
        ),
      ),
  };
});

let app: FastifyInstance;

beforeAll(async () => {
  const { adminSystemRoute } = await import("../admin-system");
  app = Fastify({ logger: false });
  await app.register(adminSystemRoute);
  await app.ready();
});

afterAll(() => app?.close());
afterEach(async () => {
  (await import("../../services/backup-status")).invalidateBackupInventory();
  enqueue.mockClear();
  concurrentRequests.length = 0;
  findActive.mockReset().mockResolvedValue(null);
  audit.mockClear();
  readStorageStatus.mockReset().mockResolvedValue(roomyStorage);
  readReleaseStatus.mockReset().mockResolvedValue(closedRelease);
  checkRow.mockReset().mockResolvedValue(null);
  resolveSetting.mockReset().mockResolvedValue(true);
  scheduledUpdateCheckAt.mockClear();
  executeAndWait.mockClear();
});

describe("admin system routes", () => {
  it.each([
    ["/admin/system/updates/check", {}],
    ["/admin/system/converge", {}],
    [
      "/admin/system/updates/apply",
      {
        confirmation: "UPDATE OPENMAPX",
        createBackup: true,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
    ],
  ])("answers the enqueue's open-update refusal of %s with 409", async (url, payload) => {
    enqueue.mockRejectedValueOnce(
      new UpdateOpenConflict("0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f", "1.0.0", "1.1.0"),
    );
    const response = await app.inject({ method: "POST", url, payload });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(audit).not.toHaveBeenCalled();
  });

  it("answers the enqueue's refusal with 409 when the agent does not report whether an update is open", async () => {
    enqueue.mockRejectedValueOnce(new UpdateOpenUnknown());
    const response = await app.inject({ method: "POST", url: "/admin/system/updates/check" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "The operations agent did not report whether an update is open; try again.",
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it("leaves the open-update check to the enqueue, asking the agent at most once", async () => {
    const response = await app.inject({ method: "POST", url: "/admin/system/updates/check" });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(readReleaseStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["/admin/system/updates/check", { image: "attacker/image:latest" }],
    ["/admin/system/diagnostics", { argv: ["--host", "/"] }],
    ["/admin/system/converge", { serviceIds: ["api"] }],
    [
      "/admin/system/updates/apply",
      { confirmation: "UPDATE OPENMAPX", createBackup: true, container: "api" },
    ],
  ])("rejects forbidden effect fields on %s before enqueue", async (url, payload) => {
    const response = await app.inject({ method: "POST", url, payload });
    expect(response.statusCode).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("returns host readiness and core image state", async () => {
    const response = await app.inject({ method: "GET", url: "/admin/system" });
    expect(response.statusCode).toBe(200);
    expect(response.json().deployment.maintenanceReady).toBe(true);
    expect(response.json().release).toEqual(systemInspection.release);
    // The running release's revision and build time survive the response schema.
    expect(response.json().release.currentSourceRevision).toBe("c".repeat(40));
    expect(response.json().release.currentCreatedAt).toBe("2026-11-01T00:00:00.000Z");
    expect(response.json().images[0]).toEqual({
      id: "api",
      name: "api",
      image: apiService.pinnedImage,
      containerState: "running",
      runningImageId: apiService.runningImageId,
      localImageId: apiService.localImageId,
      updateAvailable: true,
      releaseMember: true,
      status: "update-available",
    });
    // No update is recorded, so the backup list is not read.
    expect(
      executeAndWait.mock.calls.map((call) => (call[1] as { kind: string }).kind).sort(),
    ).toEqual(["services.inspect", "system.inspect"]);
  });

  describe("the update state the Updates page shows", () => {
    const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
    const recordedUpdate = (backupId: string | null) => ({
      updateId,
      apiJobId: null,
      maintenanceId: null,
      from: { releaseId: "1.0.0" },
      to: { releaseId: "1.1.0" },
      backupId,
      createdAt: "2026-12-01T04:20:00.000Z",
    });
    const progressOf = (outcome: string | null, phase = "replacing") => ({
      outcome,
      phase,
      failedService: "api",
      message: "api did not become healthy",
      updatedAt: "2026-12-01T04:40:00.000Z",
    });

    it("accepts every outcome the agent reports", async () => {
      const { ADMIN_SYSTEM_UPDATE_OUTCOMES } = await import("@openmapx/core/api-contracts");
      const { RELEASE_OUTCOMES } = await import("@openmapx/core/ops");
      expect(ADMIN_SYSTEM_UPDATE_OUTCOMES).toEqual(RELEASE_OUTCOMES);
    });

    it("fills environmentChanged from release.status, false when the agent leaves it out", async () => {
      readReleaseStatus.mockResolvedValueOnce({ ...closedRelease, environmentChanged: true });
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        environmentChanged: true,
      });
      readReleaseStatus.mockResolvedValueOnce(closedRelease);
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        environmentChanged: false,
      });
    });

    it("reports no update, the drift count and the scheduled check", async () => {
      checkRow.mockResolvedValueOnce({
        lastAttemptAt: new Date("2026-12-08T05:00:00.000Z"),
        lastSuccessAt: new Date("2026-12-07T05:00:00.000Z"),
        lastError: "The registry did not answer",
        lastReportedUpdateId: null,
        resolveOperationKey: null,
      });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body).toMatchObject({
        update: null,
        drift: { count: 2 },
        environmentChanged: false,
        lastCheck: {
          at: "2026-12-08T05:00:00.000Z",
          outcome: "failed",
          lastSuccessAt: "2026-12-07T05:00:00.000Z",
          error: "The registry did not answer",
        },
        nextCheckAt: nextCheck.toISOString(),
      });
      expect(body).not.toHaveProperty("lastUpdateUnreadable");
      expect(body).not.toHaveProperty("lastCheckUnreadable");
      expect(scheduledUpdateCheckAt).toHaveBeenCalledWith(new Date("2026-12-08T05:00:00.000Z"));
    });

    it("reports a running check without the last finished attempt's error", async () => {
      checkRow.mockResolvedValueOnce({
        lastAttemptAt: new Date("2026-12-08T05:00:00.000Z"),
        lastSuccessAt: null,
        lastError: "The registry did not answer",
        lastReportedUpdateId: null,
        resolveOperationKey: `opk1_${"b".repeat(43)}`,
      });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body.lastCheck).toEqual({
        at: "2026-12-08T05:00:00.000Z",
        outcome: "checking",
        lastSuccessAt: null,
        error: null,
      });
    });

    it("has no next check while automatic checks are off, and none known when the check cannot be read", async () => {
      resolveSetting.mockResolvedValueOnce(false);
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        lastCheck: null,
        nextCheckAt: null,
      });
      checkRow.mockRejectedValueOnce(new Error("database unavailable"));
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        lastCheck: null,
        lastCheckUnreadable: true,
        nextCheckAt: null,
      });
    });

    it("reports the update state as unreadable, never as no update, when the agent does not say", async () => {
      readReleaseStatus.mockResolvedValueOnce({ unavailable: true, unreadable: true });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body).toMatchObject({ update: null, lastUpdateUnreadable: true });
    });

    it("reports an open update with its backup's time, its held roots and engine holds", async () => {
      const heldRoot = {
        leaseId: "33333333-3333-4333-8333-333333333333",
        reason: "attempts_unreadable",
        since: "2026-12-08T10:00:00.000Z",
      };
      const engineHold = {
        serviceId: "postgis",
        imageMajor: 19,
        foundMajors: [18],
        heldImage: `ghcr.io/baosystems/postgis:18-3.6@sha256:${"d".repeat(64)}`,
      };
      readReleaseStatus.mockResolvedValueOnce({
        update: recordedUpdate("pre-update-1"),
        progress: progressOf("partial"),
        open: true,
        heldRoots: [heldRoot],
        engineHolds: [engineHold],
        environmentChanged: true,
      });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body).toMatchObject({
        update: {
          updateId,
          fromRelease: "1.0.0",
          toRelease: "1.1.0",
          outcome: "partial",
          phase: "replacing",
          open: true,
          failedService: "api",
          message: "api did not become healthy",
          backup: { name: "pre-update-1", createdAt: "2026-12-01T04:23:00.000Z" },
        },
        heldRoots: [heldRoot],
        engineHolds: [engineHold],
        environmentChanged: true,
      });
    });

    it("reports the revert's .env comparison while open, and null when the agent cannot compare", async () => {
      const open = {
        update: recordedUpdate("pre-update-1"),
        progress: progressOf("partial"),
        open: true,
      };
      const revertVariableNames = { added: ["NEW_VAR"], removed: ["OLD_VAR"] };
      readReleaseStatus.mockResolvedValueOnce({
        ...open,
        revertEnvironmentChanged: true,
        revertVariableNames,
      });
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        revertEnvironmentChanged: true,
        revertVariableNames,
      });
      readReleaseStatus.mockResolvedValueOnce({ ...open, revertEnvironmentChanged: false });
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        revertEnvironmentChanged: false,
      });
      readReleaseStatus.mockResolvedValueOnce(open);
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        revertEnvironmentChanged: null,
      });
      readReleaseStatus.mockResolvedValueOnce({ unavailable: true, unreadable: true });
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        revertEnvironmentChanged: null,
      });
    });

    it.each(["partial", "unknown"])(
      "reports a closed update's earlier %s outcome as none while the next attempt starts",
      async (outcome) => {
        // Right after Finish or Return the agent wrote the new attempt, whose
        // helper has not written progress yet: the progress is the earlier
        // attempt's, and the update reads as closed.
        readReleaseStatus.mockResolvedValueOnce({
          update: recordedUpdate("pre-update-1"),
          progress: progressOf(outcome),
          open: false,
        });
        const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
        expect(body.update).toMatchObject({
          outcome: null,
          phase: null,
          open: false,
          failedService: null,
          message: null,
        });
      },
    );

    it("keeps a closed update's final outcome", async () => {
      readReleaseStatus.mockResolvedValueOnce({
        update: recordedUpdate("pre-update-1"),
        progress: progressOf("rolled_back"),
        open: false,
      });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body.update).toMatchObject({ outcome: "rolled_back", failedService: "api" });
    });

    it("names the backup without a time when the backup list cannot be read or lacks it", async () => {
      readReleaseStatus.mockResolvedValueOnce({
        update: recordedUpdate("pre-update-9"),
        progress: progressOf("unknown"),
        open: true,
      });
      expect(
        (await app.inject({ method: "GET", url: "/admin/system" })).json().update,
      ).toMatchObject({ backup: { name: "pre-update-9", createdAt: null } });
    });

    const backupListReads = () =>
      executeAndWait.mock.calls.filter(
        (call) => (call[1] as { kind: string }).kind === "backup.list",
      ).length;

    it("reads the backup list afresh when the shared list predates the update's backup", async () => {
      const open = {
        update: recordedUpdate("pre-update-2"),
        progress: progressOf("unknown"),
        open: true,
      };
      // The shared list was read before the update made its backup.
      readReleaseStatus.mockResolvedValueOnce({ ...open, update: recordedUpdate("pre-update-1") });
      await app.inject({ method: "GET", url: "/admin/system" });
      expect(backupListReads()).toBe(1);

      const withNewBackup = {
        backups: [
          ...backupInventory.backups,
          { backupId: "pre-update-2", createdAt: "2026-12-02T04:23:00.000Z" },
        ],
        nextCursor: null,
      };
      const usual = executeAndWait.getMockImplementation();
      executeAndWait.mockImplementation(async (client, operation) =>
        operation.kind === "backup.list" ? withNewBackup : usual?.(client, operation),
      );
      try {
        readReleaseStatus.mockResolvedValueOnce(open);
        expect(
          (await app.inject({ method: "GET", url: "/admin/system" })).json().update,
        ).toMatchObject({
          backup: { name: "pre-update-2", createdAt: "2026-12-02T04:23:00.000Z" },
        });
        expect(backupListReads()).toBe(2);

        // The fresh read replaced the shared list.
        readReleaseStatus.mockResolvedValueOnce(open);
        expect(
          (await app.inject({ method: "GET", url: "/admin/system" })).json().update,
        ).toMatchObject({ backup: { createdAt: "2026-12-02T04:23:00.000Z" } });
        expect(backupListReads()).toBe(2);
      } finally {
        if (usual) executeAndWait.mockImplementation(usual);
      }
    });

    it("reads afresh at most once per cache period for a backup that stays missing", async () => {
      const open = {
        update: recordedUpdate("pre-update-8"),
        progress: progressOf("unknown"),
        open: true,
      };
      for (let poll = 0; poll < 3; poll += 1) {
        readReleaseStatus.mockResolvedValueOnce(open);
        expect(
          (await app.inject({ method: "GET", url: "/admin/system" })).json().update,
        ).toMatchObject({ backup: { name: "pre-update-8", createdAt: null } });
      }
      // The cached read, then one fresh read; later polls use the cache.
      expect(backupListReads()).toBe(2);
    });

    it("does not read afresh again within the cache period after a fresh read fails", async () => {
      const open = {
        update: recordedUpdate("pre-update-7"),
        progress: progressOf("unknown"),
        open: true,
      };
      const usual = executeAndWait.getMockImplementation();
      let listReads = 0;
      executeAndWait.mockImplementation(async (client, operation) => {
        if (operation.kind === "backup.list") {
          listReads += 1;
          if (listReads > 1) throw new Error("agent busy");
        }
        return usual?.(client, operation);
      });
      try {
        for (let poll = 0; poll < 3; poll += 1) {
          readReleaseStatus.mockResolvedValueOnce(open);
          expect(
            (await app.inject({ method: "GET", url: "/admin/system" })).json().update,
          ).toMatchObject({ backup: { name: "pre-update-7", createdAt: null } });
        }
        expect(backupListReads()).toBe(2);
      } finally {
        if (usual) executeAndWait.mockImplementation(usual);
      }
    });

    it("starts one fresh read for overlapping polls", async () => {
      const open = {
        update: recordedUpdate("pre-update-6"),
        progress: progressOf("unknown"),
        open: true,
      };
      readReleaseStatus.mockResolvedValueOnce(open).mockResolvedValueOnce(open);
      await Promise.all([
        app.inject({ method: "GET", url: "/admin/system" }),
        app.inject({ method: "GET", url: "/admin/system" }),
      ]);
      expect(backupListReads()).toBe(2);
    });

    it("reads no backup list for an update in progress, and reports its phase without an outcome", async () => {
      readReleaseStatus.mockResolvedValueOnce({
        update: recordedUpdate("pre-update-1"),
        progress: progressOf(null, "migrating"),
        open: false,
      });
      const body = (await app.inject({ method: "GET", url: "/admin/system" })).json();
      expect(body.update).toMatchObject({
        outcome: null,
        phase: "migrating",
        open: false,
        backup: { name: "pre-update-1", createdAt: null },
      });
      expect(
        executeAndWait.mock.calls.map((call) => (call[1] as { kind: string }).kind),
      ).not.toContain("backup.list");
    });

    it("reports the drift as unknown when the agent cannot inspect the services", async () => {
      executeAndWait.mockImplementationOnce(async (_client, operation) => {
        if (operation.kind === "services.inspect") throw new Error("agent unavailable");
        return systemInspection;
      });
      executeAndWait.mockImplementationOnce(async (_client, operation) => {
        if (operation.kind === "services.inspect") throw new Error("agent unavailable");
        return systemInspection;
      });
      expect((await app.inject({ method: "GET", url: "/admin/system" })).json()).toMatchObject({
        drift: null,
      });
    });
  });

  it("adds the installed extensions' own requirements the checked release does not meet", async () => {
    const agentEntry = {
      extensionId: "maps",
      kind: "service",
      id: "maps-tiles",
      reason: "platform",
      required: "2.0",
    };
    installedManifests.mockResolvedValue([
      { id: "maps", manifest: { id: "maps", platform: "1.0" } },
      { id: "weather", manifest: { id: "weather", platform: "1.3", webPlatform: "2.0" } },
      { id: "radar", manifest: { id: "radar", platform: "1.0", webPlatform: "2.1" } },
    ]);
    executeAndWait.mockResolvedValueOnce({
      ...systemInspection,
      release: {
        ...systemInspection.release,
        availableExtensionProtocols: { platform: "1.2", webPlatform: "2.0" },
        availableIncompatibleExtensions: [agentEntry],
      } as typeof systemInspection.release,
    });
    const response = await app.inject({ method: "GET", url: "/admin/system" });
    expect(response.statusCode).toBe(200);
    expect(response.json().release.availableIncompatibleExtensions).toEqual([
      agentEntry,
      {
        extensionId: "weather",
        kind: "extension",
        id: "weather",
        reason: "platform",
        required: "1.3",
      },
      {
        extensionId: "radar",
        kind: "extension",
        id: "radar",
        reason: "webPlatform",
        required: "2.1",
      },
    ]);
  });

  it("leaves a release without protocol numbers unknown and reads no extension", async () => {
    installedManifests.mockClear();
    const response = await app.inject({ method: "GET", url: "/admin/system" });
    expect(response.json().release).toEqual(systemInspection.release);
    expect(installedManifests).not.toHaveBeenCalled();
  });

  it("answers unknown, never compatible, when the installed extensions cannot be read", async () => {
    installedManifests.mockRejectedValueOnce(new Error("database unavailable"));
    executeAndWait.mockResolvedValueOnce({
      ...systemInspection,
      release: {
        ...systemInspection.release,
        availableExtensionProtocols: { platform: "1.2", webPlatform: "2.0" },
        availableIncompatibleExtensions: [],
      } as typeof systemInspection.release,
    });
    const response = await app.inject({ method: "GET", url: "/admin/system" });
    expect(response.statusCode).toBe(200);
    expect(response.json().release).toEqual(systemInspection.release);
  });

  it.each([
    ["current", "up-to-date", false],
    ["update_available", "update-available", true],
    ["not_running", "not-running", false],
    ["unknown", "unknown", false],
  ] as const)(
    "projects the agent-owned %s state without inventing success",
    async (state, status, updateAvailable) => {
      executeAndWait.mockResolvedValueOnce({
        ...systemInspection,
        services: [
          {
            ...apiService,
            state,
            ...(state === "not_running" || state === "unknown"
              ? { runningImageId: undefined }
              : {}),
            ...(state === "unknown" ? { localImageId: undefined } : {}),
          },
        ],
      });
      const response = await app.inject({ method: "GET", url: "/admin/system" });
      expect(response.statusCode).toBe(200);
      expect(response.json().images[0]).toMatchObject({ status, updateAvailable });
    },
  );

  it("requires an exact confirmation phrase before updating", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/apply",
      payload: { confirmation: "update" },
    });
    expect(response.statusCode).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("queues and audits a backup-first update", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/apply",
      payload: {
        confirmation: "UPDATE OPENMAPX",
        createBackup: true,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledWith(
      "system.update",
      {
        operation: "apply",
        workflow: "guarded-release",
        createBackup: true,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
      session.user.id,
    );
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "system.update" }));
  });

  describe("with an Idempotency-Key", () => {
    const key = "update:0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
    const body = {
      confirmation: "UPDATE OPENMAPX",
      createBackup: true,
      releaseId: "release-123",
      expectedDigest: "a".repeat(64),
    };
    const apply = (payload: Record<string, unknown>, idempotencyKey = key) =>
      app.inject({
        method: "POST",
        url: "/admin/system/updates/apply",
        headers: { "idempotency-key": idempotencyKey },
        payload,
      });

    it("answers a replay with the job the first request started, while that job runs", async () => {
      const first = await apply(body);
      expect(first.statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledWith(
        "system.update",
        expect.objectContaining({ operation: "apply", releaseId: "release-123" }),
        session.user.id,
        undefined,
        {
          updateRequest: {
            actorId: session.user.id,
            key,
            digest: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        },
      );
      findActive.mockImplementation(async (type: string) =>
        type === "system.update" ? { id: first.json().jobId } : null,
      );

      const replay = await apply(body);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ ok: true, jobId: first.json().jobId });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
    });

    it("answers a replay with the first job after that job ended, without a second update", async () => {
      const first = await apply(body);
      const replay = await apply(body);
      expect(replay.json()).toEqual({ ok: true, jobId: first.json().jobId });
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it("refuses the key with another body", async () => {
      await apply(body);
      const response = await apply({ ...body, createBackup: false });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Idempotency-Key belongs to another update request",
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
    });

    it("starts a new job for another key", async () => {
      await apply(body);
      const response = await apply(body, "update:1c8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70");
      expect(response.statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledTimes(2);
    });

    it("answers with the job a concurrent request under the same key started", async () => {
      enqueue.mockImplementationOnce(async (...args: unknown[]) => {
        // The concurrent request's job is retained before this one's insert fails.
        concurrentRequests.push({
          id: "job-concurrent",
          type: "system.update",
          protocol: args[4] as { updateRequest: { actorId: string; key: string } },
        });
        throw new ActiveMaintenanceConflict();
      });
      findActive.mockResolvedValueOnce(null);
      const response = await apply(body);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, jobId: "job-concurrent" });
      expect(audit).not.toHaveBeenCalled();
    });

    it("refuses a malformed key before enqueue", async () => {
      const response = await apply(body, "short");
      expect(response.statusCode).toBe(400);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["/admin/system/updates/check", { image: "attacker/image:latest" }],
    ["/admin/system/diagnostics", { argv: ["--host", "/"] }],
    ["/admin/system/updates/apply", {}],
  ])("answers an unauthenticated %s with 401 before validating its body", async (url, payload) => {
    const signedIn = await app.inject({ method: "POST", url, payload });
    expect(signedIn.statusCode).toBe(400);

    requireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );
    const response = await app.inject({ method: "POST", url, payload });
    expect(response.statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses impersonated release application before enqueue", async () => {
    const original = session.user.id;
    session.session.impersonatedBy = "another-admin";
    try {
      const response = await app.inject({
        method: "POST",
        url: "/admin/system/updates/apply",
        payload: {
          confirmation: "UPDATE OPENMAPX",
          releaseId: "release-123",
          expectedDigest: "a".repeat(64),
        },
      });
      expect(response.statusCode).toBe(403);
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      session.user.id = original;
      session.session.impersonatedBy = null;
    }
  });

  it("allows an operator to skip the optional backup", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/apply",
      payload: {
        confirmation: "UPDATE OPENMAPX",
        createBackup: false,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledWith(
      "system.update",
      {
        operation: "apply",
        workflow: "guarded-release",
        createBackup: false,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
      session.user.id,
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "system.update",
        details: { createBackup: false, releaseId: "release-123", expectedDigest: "a".repeat(64) },
      }),
    );
  });

  describe("the update's free-space preflight", () => {
    const apply = () =>
      app.inject({
        method: "POST",
        url: "/admin/system/updates/apply",
        payload: {
          confirmation: "UPDATE OPENMAPX",
          createBackup: true,
          releaseId: "release-123",
          expectedDigest: "a".repeat(64),
        },
      });
    const enqueued = () => enqueue.mock.calls;

    it("answers 409 with the preflight message before enqueuing", async () => {
      readStorageStatus.mockResolvedValue({ unavailable: "timeout" });
      const response = await apply();
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "The update was refused: the host's free space could not be read (timeout).",
      });
      expect(enqueued()).toEqual([]);
      expect(audit).not.toHaveBeenCalled();
    });

    it("answers 409 naming the space docker lacks for twice the running release's images", async () => {
      readStorageStatus.mockResolvedValue({
        ...roomyStorage,
        filesystems: [
          { ...roomyFilesystem("data", ["docker"]), totalBytes: 10e9, freeBytes: 5e9 },
          roomyFilesystem("state"),
        ],
      });
      const response = await apply();
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain("5.0 GB free and needs 6.0 GB");
      expect(enqueued()).toEqual([]);
    });

    it("hands the preflight's log to the job when docker was not measured", async () => {
      readStorageStatus.mockResolvedValue({
        ...roomyStorage,
        filesystems: [roomyFilesystem("data"), roomyFilesystem("state")],
      });
      const response = await apply();
      expect(response.statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledWith(
        "system.update",
        expect.objectContaining({
          preflightLog: [
            "The docker filesystem was not measured; the image-size check was skipped.",
          ],
        }),
        session.user.id,
      );
    });

    it("runs no preflight for an update check", async () => {
      readStorageStatus.mockResolvedValue({ unavailable: "timeout" });
      const response = await app.inject({ method: "POST", url: "/admin/system/updates/check" });
      expect(response.statusCode).toBe(200);
      expect(readStorageStatus).not.toHaveBeenCalled();
    });
  });

  describe("converging drifted services", () => {
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/admin/system/converge", payload });

    it("enqueues system.converge and records the audit action system.converge", async () => {
      const response = await post({});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, jobId: expect.any(String) });
      expect(enqueue).toHaveBeenCalledWith(
        "system.converge",
        { actorId: session.user.id },
        session.user.id,
      );
      expect(audit).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: "system.converge", targetId: "openmapx" }),
      );
      expect(AUDIT_ACTION_NAMES).toContain("system.converge");
    });

    it("refuses while another maintenance job holds the maintenance slot", async () => {
      findActive.mockImplementation(async (type: string) =>
        type === "system.update" ? { id: "update-running", status: "running" } : null,
      );
      const response = await post({});
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "A maintenance operation is already active",
        jobId: "update-running",
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it("refuses while a backup runs", async () => {
      findActive.mockImplementation(async (type: string) =>
        type === "backup.operation.run" ? { id: "backup-running", status: "running" } : null,
      );
      const response = await post({});
      expect(response.statusCode).toBe(409);
      expect(response.json().jobId).toBe("backup-running");
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("refuses with 409 while an update is open, and records nothing", async () => {
      enqueue.mockRejectedValueOnce(
        new UpdateOpenConflict("0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f", "1.0.0", "1.1.0"),
      );
      const response = await post({});
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
      });
      expect(enqueue).toHaveBeenCalledWith(
        "system.converge",
        { actorId: session.user.id },
        session.user.id,
      );
      expect(audit).not.toHaveBeenCalled();
    });

    it("refuses an impersonated converge before enqueue", async () => {
      session.session.impersonatedBy = "another-admin";
      try {
        expect((await post({})).statusCode).toBe(403);
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        session.session.impersonatedBy = null;
      }
    });
  });

  describe("finishing or reverting an open update", () => {
    const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
    const openRelease = {
      update: {
        updateId,
        backupId: "pre-update-1",
        from: { releaseId: "1.0.0" },
        to: { releaseId: "1.1.0" },
      },
      progress: null,
      open: true,
    };
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/admin/system/updates/${url}`, payload });
    const revertBody = { updateId, confirmation: "REVERT OPENMAPX" };

    it("refuses a backup-free revert before queuing and still admits finish", async () => {
      readReleaseStatus.mockResolvedValue({
        ...openRelease,
        update: { ...openRelease.update, backupId: null },
      });
      const response = await post("revert", revertBody);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain("openmapx update finish");
      expect(enqueue).not.toHaveBeenCalled();
      expect((await post("finish", { updateId })).statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it("directs an interrupted revert back to revert without queuing a finish", async () => {
      readReleaseStatus.mockResolvedValue({ ...openRelease, revertRequired: true });
      const response = await post("finish", { updateId });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toContain("Admin → System → Updates");
      expect(response.json().error).toContain("openmapx update revert");
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("queues and audits the finish of the open update", async () => {
      readReleaseStatus.mockResolvedValue(openRelease);
      const response = await post("finish", { updateId });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, jobId: "job-system-1" });
      expect(readReleaseStatus).toHaveBeenCalledWith({ updateId });
      expect(enqueue).toHaveBeenCalledWith(
        "system.update",
        { operation: "finish", updateId },
        session.user.id,
      );
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "system.update.finish", details: { updateId } }),
      );
    });

    it("queues and audits the return to the previous release", async () => {
      readReleaseStatus.mockResolvedValue(openRelease);
      const response = await post("revert", revertBody);
      expect(response.statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledWith("system.revert", { updateId }, session.user.id);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "system.revert", details: { updateId } }),
      );
    });

    it("refuses revert without the confirmation and for an update that is not open", async () => {
      readReleaseStatus.mockResolvedValue(openRelease);
      expect((await post("revert", { updateId })).statusCode).toBe(400);
      expect((await post("revert", { ...revertBody, confirmation: "revert" })).statusCode).toBe(
        400,
      );
      readReleaseStatus.mockResolvedValue({ ...openRelease, open: false });
      const response = await post("revert", revertBody);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "The update to 1.1.0 is not open, so it cannot be reverted.",
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it("refuses to finish an update that is not open, or not recorded", async () => {
      readReleaseStatus.mockResolvedValue({ ...openRelease, open: false });
      const closed = await post("finish", { updateId });
      expect(closed.statusCode).toBe(409);
      expect(closed.json()).toEqual({
        error: "The update to 1.1.0 is not open, so it cannot be finished.",
      });
      readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
      const missing = await post("finish", { updateId });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toEqual({
        error: `No update ${updateId} is recorded, so it cannot be finished.`,
      });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("refuses when the agent does not say whether the update is open", async () => {
      readReleaseStatus.mockResolvedValue({ unavailable: true });
      const response = await post("finish", { updateId });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "The operations agent did not report whether an update is open; try again.",
      });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it.each([
      ["finish", { updateId }],
      ["revert", revertBody],
    ])("refuses an impersonated %s before asking the agent", async (url, payload) => {
      session.session.impersonatedBy = "another-admin";
      try {
        const response = await post(url, payload);
        expect(response.statusCode).toBe(403);
        expect(readReleaseStatus).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        session.session.impersonatedBy = null;
      }
    });

    it.each([
      ["finish", { updateId: "not-a-uuid" }],
      ["finish", { updateId, operation: "apply" }],
      ["revert", { ...revertBody, createBackup: false }],
    ])("rejects a malformed %s body", async (url, payload) => {
      expect((await post(url, payload)).statusCode).toBe(400);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("refuses while another host-changing job is active", async () => {
      readReleaseStatus.mockResolvedValue(openRelease);
      findActive.mockImplementation(async (type: string) =>
        type === "backup.operation.run" ? { id: "backup-running", status: "running" } : null,
      );
      const response = await post("revert", revertBody);
      expect(response.statusCode).toBe(409);
      expect(response.json().jobId).toBe("backup-running");
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it("names the deployment state when host maintenance is unavailable", async () => {
    executeAndWait.mockResolvedValueOnce({ ...systemInspection, maintenanceReady: false });
    const response = await app.inject({ method: "POST", url: "/admin/system/updates/check" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Host maintenance is unavailable through the operations agent.",
      deployment: {
        dockerAvailable: true,
        composeRendered: true,
        hostControlConfigured: expect.any(Boolean),
        maintenanceReady: false,
      },
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects concurrent update operations", async () => {
    findActive.mockResolvedValueOnce({ id: "already-running", status: "running" });
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/check",
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().jobId).toBe("already-running");
  });

  it.each([
    ["/admin/system/updates/check", undefined],
    [
      "/admin/system/updates/apply",
      {
        confirmation: "UPDATE OPENMAPX",
        createBackup: false,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
    ],
  ])("answers 409 on %s when a concurrent request wins admission", async (url, payload) => {
    let lost = false;
    findActive.mockImplementation(async () => (lost ? { id: "winner", status: "queued" } : null));
    enqueue.mockImplementationOnce(async () => {
      lost = true;
      throw new ActiveMaintenanceConflict();
    });
    const response = await app.inject({ method: "POST", url, payload });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "A maintenance operation is already active",
      jobId: "winner",
    });
    expect(audit).not.toHaveBeenCalled();
  });

  describe("while a backup job runs", () => {
    const applyBody = () => ({
      confirmation: "UPDATE OPENMAPX",
      createBackup: false,
      releaseId: "release-123",
      expectedDigest: "a".repeat(64),
    });
    function activeJob(activeType: string): string {
      const jobId = `${activeType}-job`;
      findActive.mockImplementation(async (type: string) =>
        type === activeType ? { id: jobId, status: "running" } : null,
      );
      return jobId;
    }

    it("answers an update requested during a scheduled backup with that job's id", async () => {
      const jobId = activeJob("backup.schedule.run");
      const response = await app.inject({
        method: "POST",
        url: "/admin/system/updates/apply",
        payload: applyBody(),
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().jobId).toBe(jobId);
      expect(enqueue).not.toHaveBeenCalled();
    });

    const openUpdateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
    it.each([
      ["/admin/system/converge", {}],
      ["/admin/system/updates/finish", { updateId: openUpdateId }],
      ["/admin/system/updates/revert", { updateId: openUpdateId, confirmation: "REVERT OPENMAPX" }],
    ])("answers %s during a scheduled backup with that job's id", async (url, payload) => {
      readReleaseStatus.mockResolvedValue({
        update: {
          updateId: openUpdateId,
          from: { releaseId: "1.0.0" },
          to: { releaseId: "1.1.0" },
        },
        progress: null,
        open: true,
      });
      const jobId = activeJob("backup.schedule.run");
      const response = await app.inject({ method: "POST", url, payload });
      expect(response.statusCode).toBe(409);
      expect(response.json().jobId).toBe(jobId);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("names the scheduled backup when the slot's index refuses an update", async () => {
      let lost = false;
      findActive.mockImplementation(async (type: string) =>
        lost && type === "backup.schedule.run" ? { id: "scheduled", status: "running" } : null,
      );
      enqueue.mockImplementationOnce(async () => {
        lost = true;
        throw new ActiveMaintenanceConflict();
      });
      const response = await app.inject({
        method: "POST",
        url: "/admin/system/updates/apply",
        payload: applyBody(),
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().jobId).toBe("scheduled");
    });

    it.each([
      ["backup.schedule.run", "/admin/system/diagnostics"],
      ["backup.schedule.run", "/admin/system/updates/check"],
      ["backup.operation.run", "/admin/system/diagnostics"],
      ["backup.operation.run", "/admin/system/updates/check"],
      ["backup.verify.run", "/admin/system/updates/check"],
    ])("admits %s's neighbour %s, which only reads", async (activeType, url) => {
      activeJob(activeType);
      const response = await app.inject({ method: "POST", url });
      expect(response.statusCode).toBe(200);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(findActive).not.toHaveBeenCalledWith(activeType);
    });

    it("admits diagnostics beside an update", async () => {
      activeJob("system.update");
      const response = await app.inject({ method: "POST", url: "/admin/system/diagnostics" });
      expect(response.statusCode).toBe(200);
      expect(findActive).toHaveBeenCalledExactlyOnceWith("system.diagnostics.collect");
    });
  });

  describe("diagnostics admission", () => {
    it("streams the JSON attachment through the exported generated SDK without parsing its report format", async () => {
      const { adminSystemRoute } = await import("../admin-system");
      const mounted = Fastify({ logger: false });
      await mounted.register(adminSystemRoute, { prefix: "/api" });
      const report = { formatVersion: 99, extra: "Future report bytes" };
      storedReportRows.mockResolvedValueOnce([
        {
          type: "system.diagnostics.collect",
          status: "succeeded",
          report: JSON.stringify(report),
          finishedAt: new Date("2026-12-10T12:34:56Z"),
        },
      ]);
      vi.stubGlobal("fetch", administrationSdkFetch(mounted));
      try {
        const chunks: Uint8Array[] = [];
        const response = await downloadAdminDiagnosticsReport(
          "00000000-0000-4000-8000-000000000001",
          {
            client: createApiClient({ baseUrl: "https://app.test" }),
            onByteChunk: (chunk) => {
              chunks.push(chunk);
            },
          },
        );
        expect(response.status).toBe(200);
        expect(response.data).toBeUndefined();
        expect(Buffer.concat(chunks).toString("utf8")).toBe(JSON.stringify(report));
      } finally {
        vi.unstubAllGlobals();
        await mounted.close();
      }
    });
    it("downloads stored report fields from later formats without parsing and audits first", async () => {
      // PostgreSQL's jsonb text form, with a number beyond double precision.
      const stored =
        '{"format": "openmapx-diagnostics", "future": {"retained": true}, "formatVersion": 99, "big": 12345678901234567890123}';
      storedReportRows.mockResolvedValueOnce([
        {
          type: "system.diagnostics.collect",
          status: "succeeded",
          report: stored,
          finishedAt: new Date("2026-12-10T12:34:56Z"),
        },
      ]);
      const response = await app.inject({
        method: "GET",
        url: "/admin/system/diagnostics/00000000-0000-4000-8000-000000000001/report",
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(stored);
      expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(stored)));
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
      expect(response.headers["content-disposition"]).toBe(
        'attachment; filename="openmapx-diagnostics-20261210T123456Z.json"',
      );
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "diagnostics.report.download",
          targetId: "00000000-0000-4000-8000-000000000001",
        }),
      );
    });
    it.each([
      [],
      [{ type: "service.restart", status: "succeeded", report: "{}" }],
      [{ type: "system.diagnostics.collect", status: "running", report: "{}" }],
      [{ type: "system.diagnostics.collect", status: "failed", report: "{}" }],
      [{ type: "system.diagnostics.collect", status: "succeeded", report: null }],
      [{ type: "system.diagnostics.collect", status: "succeeded", report: "null" }],
    ])("refuses a report that is unavailable: %j", async (...rows) => {
      storedReportRows.mockResolvedValueOnce(rows.flat());
      const response = await app.inject({
        method: "GET",
        url: "/admin/system/diagnostics/00000000-0000-4000-8000-000000000001/report",
      });
      expect(response.statusCode).toBe(404);
      expect(audit).not.toHaveBeenCalled();
    });
    it("does not send report bytes when audit persistence fails", async () => {
      storedReportRows.mockResolvedValueOnce([
        {
          type: "system.diagnostics.collect",
          status: "succeeded",
          report: '{"private": "contents"}',
        },
      ]);
      audit.mockRejectedValueOnce(new Error("unavailable"));
      const response = await app.inject({
        method: "GET",
        url: "/admin/system/diagnostics/00000000-0000-4000-8000-000000000001/report",
      });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain("contents");
    });
    it("requires administrator authentication before reading a report", async () => {
      requireAdmin.mockRejectedValueOnce(
        Object.assign(new Error("Admin required"), { statusCode: 403 }),
      );
      const response = await app.inject({
        method: "GET",
        url: "/admin/system/diagnostics/00000000-0000-4000-8000-000000000001/report",
      });
      expect(response.statusCode).toBe(403);
      expect(audit).not.toHaveBeenCalled();
    });
    it.each([undefined, {}, { report: false }, { report: true }])(
      "queues the report flag from %j without inspecting maintenance readiness",
      async (payload) => {
        const response = await app.inject({
          method: "POST",
          url: "/admin/system/diagnostics",
          payload,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, jobId: "job-system-1" });
        expect(enqueue).toHaveBeenCalledWith(
          "system.diagnostics.collect",
          { report: payload?.report ?? false },
          session.user.id,
        );
        expect(executeAndWait).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({ action: "system.diagnostics.collect" }),
        );
      },
    );

    it.each(["queued", "running", "cancel_pending"])(
      "refuses another %s diagnostics job",
      async (status) => {
        findActive.mockResolvedValueOnce({ id: "diagnostics-active", status });
        const response = await app.inject({ method: "POST", url: "/admin/system/diagnostics" });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: "A diagnostics job is already active",
          jobId: "diagnostics-active",
        });
        expect(enqueue).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
      },
    );

    it("names only the diagnostics winner when concurrent admission loses", async () => {
      findActive
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "winner", status: "queued" });
      enqueue.mockRejectedValueOnce(new ActiveMaintenanceConflict());
      const response = await app.inject({ method: "POST", url: "/admin/system/diagnostics" });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "A diagnostics job is already active",
        jobId: "winner",
      });
      expect(findActive.mock.calls).toEqual([
        ["system.diagnostics.collect"],
        ["system.diagnostics.collect"],
      ]);
      expect(audit).not.toHaveBeenCalled();
    });

    it.each([{ report: "true" }, { report: true, operation: "apply" }])(
      "refuses invalid diagnostics input %j",
      async (payload) => {
        const response = await app.inject({
          method: "POST",
          url: "/admin/system/diagnostics",
          payload,
        });
        expect(response.statusCode).toBe(400);
        expect(enqueue).not.toHaveBeenCalled();
      },
    );

    it("does not block an update check behind diagnostics", async () => {
      findActive.mockImplementation(async (type: string) =>
        type === "system.diagnostics.collect" ? { id: "diagnostics", status: "running" } : null,
      );
      const response = await app.inject({ method: "POST", url: "/admin/system/updates/check" });
      expect(response.statusCode).toBe(200);
      expect(findActive).not.toHaveBeenCalledWith("system.diagnostics.collect");
    });
  });

  it("does not hide other enqueue failures behind a conflict answer", async () => {
    enqueue.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await app.inject({ method: "POST", url: "/admin/system/diagnostics" });
    expect(response.statusCode).toBe(500);
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects updates while another host-mutating job is active", async () => {
    findActive.mockImplementation(async (type: string) =>
      type === "backup.operation.run" ? { id: "backup-running", status: "running" } : null,
    );
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/apply",
      payload: {
        confirmation: "UPDATE OPENMAPX",
        createBackup: false,
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().jobId).toBe("backup-running");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("returns the storage status to an administrator", async () => {
    const storage = {
      measuredAt: "2026-11-25T10:00:00.000Z",
      filesystems: [
        {
          id: "data",
          totalBytes: 100_000_000_000,
          freeBytes: 40_000_000_000,
          totalInodes: 1_000_000,
          freeInodes: 800_000,
          sharedWith: ["docker"],
          level: "ok",
        },
        {
          id: "backups",
          totalBytes: 500_000_000_000,
          freeBytes: 20_000_000_000,
          totalInodes: null,
          freeInodes: null,
          sharedWith: [],
          level: "warning",
        },
      ],
    };
    readStorageStatus.mockResolvedValueOnce(storage);
    const response = await app.inject({ method: "GET", url: "/admin/system/storage" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(storage);
  });

  it("answers 503 with the reason when the agent cannot measure", async () => {
    readStorageStatus.mockResolvedValueOnce({ unavailable: "timeout" });
    const response = await app.inject({ method: "GET", url: "/admin/system/storage" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ unavailable: "timeout" });
  });

  it("refuses the storage status to a non-administrator", async () => {
    requireAdmin.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { statusCode: 403 }));
    expect((await app.inject({ method: "GET", url: "/admin/system/storage" })).statusCode).toBe(
      403,
    );
  });
});

it.each([{ registry: "attacker.invalid" }, { createBackup: "false" }, { releaseId: 123 }])(
  "rejects unknown or coerced fields before validation can discard/change them: %j",
  async (extra) => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/system/updates/apply",
      payload: {
        confirmation: "UPDATE OPENMAPX",
        releaseId: "release-123",
        expectedDigest: "a".repeat(64),
        createBackup: false,
        ...extra,
      },
    });
    expect(response.statusCode).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  },
);
