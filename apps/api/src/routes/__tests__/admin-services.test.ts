import { SERVICE_ACTIONS } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { BackupTargetNotSetUp } from "@openmapx/integration-framework/backup-target";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBackupTarget } from "../../__tests__/support/fake-backup-target";
import { ActiveMaintenanceConflict } from "../../services/active-maintenance-conflict";
import { applyTrustedConfiguration } from "../../services/trusted-config-operations";
import { TrustedConfigurationApplyError } from "../../services/trusted-config-outcome";
import { callArg } from "../../test/mock-calls";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";
import { serviceDataFixture, serviceSelectionFixture } from "./helpers/service-admin-fixtures";

const {
  session: fakeSession,
  requireAdmin: mockRequireAdmin,
  getAdminSession: mockGetAdminSession,
  writeAuditLog: mockWriteAuditLog,
} = installAdminRouteMocks();

// Docker compose helpers
const mockDockerComposePs = vi.fn().mockResolvedValue([]);
const mockDockerComposeLogs = vi.fn((...args: unknown[]) => {
  (args[1] as NodeJS.WritableStream).end();
});
vi.mock("../../utils/docker-compose.js", () => ({
  dockerComposePs: (...args: unknown[]) => mockDockerComposePs(...args),
  dockerComposeLogs: (...args: unknown[]) => mockDockerComposeLogs(...args),
}));

// Service registry
const mockRegistryList = vi.fn().mockReturnValue([]);
const extensionEnabled = vi.hoisted(() =>
  vi.fn(async (_id: string): Promise<boolean | null> => true),
);
vi.mock("../../services/extension-state.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-state.js")>()),
  extensionEnabled,
}));
const mockRegistryGet = vi.fn().mockReturnValue(null);
const mockGetServiceRegistry = vi.fn().mockReturnValue({
  list: mockRegistryList,
  get: mockRegistryGet,
});
vi.mock("../../services/service-registry.js", () => ({
  getServiceRegistry: (...args: unknown[]) => mockGetServiceRegistry(...args),
}));

// Job runner
const mockJobRunnerEnqueue = vi.fn().mockResolvedValue("job-123");
const mockJobRunnerFindActive = vi
  .fn<(type: string) => Promise<{ id: string; status: string } | null>>()
  .mockResolvedValue(null);
vi.mock("../../services/job-runner.js", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
    enqueueMaintenance: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
    findActive: (type: string) => mockJobRunnerFindActive(type),
  },
}));

const closedRelease = { update: null, progress: null, open: false };
const mockReadReleaseStatus = vi.fn().mockResolvedValue(closedRelease);
vi.mock("../../services/release-status.js", () => ({
  readReleaseStatus: (...args: unknown[]) => mockReadReleaseStatus(...args),
}));
const interruption = vi.hoisted(() => ({ now: null as "update" | "handoff" | null }));
vi.mock("../../services/backup-interruption.js", () => ({
  activeBackupInterruption: async () => interruption.now,
}));
const mockLookupMaintenanceJob = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
);

// Extension settings: which component key a setting manages.
const mockManagedSettingFor = vi.fn().mockResolvedValue(null);
const mockManagedCapabilityTokenFor = vi.fn().mockResolvedValue(null);
const mockManagedSettingsFor = vi.fn(async (component: string, keys: string[]) => {
  const managed = new Map<string, unknown>();
  for (const key of keys) {
    const setting = await mockManagedSettingFor(component, key);
    if (setting) managed.set(key, setting);
  }
  return managed;
});
vi.mock("../../services/extension-settings.js", () => ({
  EXTENSION_SETTING_MANAGED_CODE: "MANAGED_BY_EXTENSION_SETTING",
  managedSettingFor: (...args: unknown[]) => mockManagedSettingFor(...args),
  managedSettingsFor: (component: string, keys: string[]) =>
    mockManagedSettingsFor(component, keys),
  managedCapabilityTokenFor: (...args: unknown[]) => mockManagedCapabilityTokenFor(...args),
}));

/** What a `backup.list` page reports beside its backups. */
const BACKUP_STORE = {
  nextCursor: null,
  warningCount: 0,
  importLeftovers: [] as string[],
  lastPrune: null,
  retentionDays: 30,
  verifying: false,
  instanceId: null,
};
const mockExecuteAndWait = vi.fn().mockResolvedValue({ backups: [], ...BACKUP_STORE });
const mockOpsClient = {};
vi.mock("../../services/ops-client.js", () => ({
  createApiOpsClient: () => mockOpsClient,
  createDurableOpsKey: () => `opk1_${"a".repeat(43)}`,
  executeAndWait: (...args: unknown[]) => mockExecuteAndWait(...args),
}));

const mockReadAdminBackupStatus = vi.hoisted(() => vi.fn());
vi.mock("../../services/backup-status.js", async (importActual) => {
  const actual = await importActual<typeof import("../../services/backup-status.js")>();
  return {
    ...actual,
    readAdminBackupStatus: mockReadAdminBackupStatus.mockImplementation(
      actual.readAdminBackupStatus,
    ),
  };
});
vi.mock("../../services/backup-job-reads.js", () => ({
  SCHEDULED_RUNS_READ: 8,
  readLastFailedCreateAt: async () => null,
  readLastCreateRun: async () => null,
  readActiveBackupJob: async () => null,
  readRecentScheduledRuns: async () => [],
  readStaleFallbackSince: async () => null,
  readActiveVerification: async () => null,
  readLastCopyRun: async () => null,
}));
vi.mock("../../services/settings.js", async (importActual) => ({
  ...(await importActual<typeof import("../../services/settings.js")>()),
  resolveSettingValues: async () => ({ "backups.scheduleEnabled": false }),
}));
vi.mock("../../services/storage-status.js", () => ({
  readStorageStatus: async () => ({ unavailable: "not-configured" }),
}));
vi.mock("../../services/backup-targets/retention.js", () => ({
  readTargetRuns: async () => [],
}));

// The off-host target: none unless a test enables one.
const offHost = vi.hoisted(() => ({
  target: null as { id: string; provider: unknown } | null,
  view: null as unknown,
  status: null as unknown,
}));
vi.mock("../../services/backup-targets/registry.js", async (importActual) => ({
  ...(await importActual<typeof import("../../services/backup-targets/registry.js")>()),
  activeBackupTarget: () => offHost.target,
}));
vi.mock("../../services/backup-targets/target-view.js", async (importActual) => {
  const actual =
    await importActual<typeof import("../../services/backup-targets/target-view.js")>();
  return {
    ...actual,
    readTargetView: async () => offHost.view,
    readOffHostStatus: async (...args: Parameters<typeof actual.readOffHostStatus>) =>
      offHost.status ?? actual.readOffHostStatus(...args),
  };
});

// DB (needed for service config routes)
const mockDbSelect = vi.fn();
const mockDbInsert = vi.fn();
const dbChain = {
  from: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  limit: vi.fn().mockResolvedValue([]),
  values: vi.fn().mockReturnThis(),
  onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
};
mockDbSelect.mockReturnValue(dbChain);
mockDbInsert.mockReturnValue(dbChain);
vi.mock("../../db/index.js", () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
    insert: (...args: unknown[]) => mockDbInsert(...args),
  },
}));
vi.mock("../../db/schema.js", () => ({
  serviceConfig: { serviceId: "serviceId", config: "config" },
}));

// admin-cli helpers
const mockGetServiceSelectionSummary = vi.fn().mockReturnValue({
  ...serviceSelectionFixture,
});
const mockListBackupSummaries = vi
  .fn()
  .mockReturnValue({ backups: [], warnings: [], root: "/data" });
const mockAssertValidBackupName = vi.fn();
vi.mock("../../services/admin-cli.js", () => ({
  getServiceSelectionSummary: (...args: unknown[]) => mockGetServiceSelectionSummary(...args),
  listBackupSummaries: (...args: unknown[]) => mockListBackupSummaries(...args),
  assertValidBackupName: (...args: unknown[]) => mockAssertValidBackupName(...args),
}));

// Rate limiter — no-op the preHandler
vi.mock("../../utils/rate-limit.js", () => ({
  serviceActionLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  emailTestLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  publicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  authLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  expensivePublicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  tilePublicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
}));

// Route-only fixture: the installed coherent ownership reader owns acquisition.
// Its source/DB invariants are tested in prospective-configuration tests.
const mockResolveServiceConfigWithSources = vi.fn().mockResolvedValue({});
vi.mock("../../services/service-config-resolver.js", () => ({
  resolveServiceConfigWithSources: (...args: unknown[]) =>
    mockResolveServiceConfigWithSources(...args),
}));

vi.mock("../../services/configuration-ownership-view.js", async (importActual) => ({
  ...(await importActual<typeof import("../../services/configuration-ownership-view.js")>()),
  inspectServiceConfiguration: async (...args: unknown[]) => ({
    resolved: await mockResolveServiceConfigWithSources(...args),
    ownership: {},
  }),
}));

const mockMergeServiceConfig = vi.fn().mockResolvedValue(undefined);
vi.mock("../../services/service-config-writer.js", () => ({
  mergeServiceConfig: (...args: unknown[]) => mockMergeServiceConfig(...args),
}));
vi.mock("../../services/trusted-config-operations.js", () => ({
  applyTrustedConfiguration: vi.fn().mockResolvedValue({ revisionId: "revision_1" }),
}));

// @openmapx/core/server — getProvidedCapabilityNames + serviceConfigEnvPrefix
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  services: {
    ...(await original<typeof import("@openmapx/core/server")>()).services,
    getProvidedCapabilityNames: vi.fn().mockReturnValue([]),
    serviceConfigEnvPrefix: vi.fn().mockReturnValue("SERVICE_ID"),
  },
}));

// validate-config-body — keep the real `getSecretFields` (pure), mock only the
// config validator.
const mockValidateConfigBody = vi.fn().mockReturnValue({ updates: {}, errors: [] });
vi.mock("../../utils/validate-config-body.js", async (importActual) => ({
  ...(await importActual<typeof import("../../utils/validate-config-body.js")>()),
  validateConfigBody: (...args: unknown[]) => mockValidateConfigBody(...args),
}));

// Service secret vault + apply plumbing
const mockIsSecretsConfigured = vi.fn().mockReturnValue(true);
vi.mock("../../services/secrets.js", () => ({
  isSecretsConfigured: (...args: unknown[]) => mockIsSecretsConfigured(...args),
  secretsKeyProblem: () => (mockIsSecretsConfigured() ? null : "Synthetic secrets key reason"),
}));

const mockIsDockerAvailable = vi.fn().mockResolvedValue(true);
vi.mock("../../services/admin-ops.js", () => ({
  isDockerAvailable: (...args: unknown[]) => mockIsDockerAvailable(...args),
}));

const mockSetServiceSecret = vi.fn().mockResolvedValue(undefined);
const mockDeleteServiceSecret = vi.fn().mockResolvedValue(undefined);
const mockListServiceSecrets = vi.fn().mockResolvedValue([]);
vi.mock("../../services/service-secrets.js", () => ({
  setServiceSecret: (...args: unknown[]) => mockSetServiceSecret(...args),
  deleteServiceSecret: (...args: unknown[]) => mockDeleteServiceSecret(...args),
  listServiceSecrets: (...args: unknown[]) => mockListServiceSecrets(...args),
}));

// Fixtures
const MOCK_SERVICE_RUNNING = {
  manifest: {
    id: "motis",
    name: "MOTIS",
    version: "2.11.3",
    description: "Transit routing engine",
    quality: "built-in",
    provides: [],
    container: { image: "example/service", tag: "1.0.0" },
  },
  directory: "/synthetic/service",
  enabled: true,
  isBuiltIn: true,
};

const MOCK_SERVICE_STOPPED = {
  manifest: {
    id: "valhalla",
    name: "Valhalla",
    version: "3.4.0",
    description: "Street routing",
    quality: "built-in",
    provides: [],
    container: { image: "example/service", tag: "1.0.0" },
  },
  directory: "/synthetic/service",
  enabled: true,
  isBuiltIn: true,
};

const MOCK_COMMUNITY_RUNNING = {
  manifest: {
    id: "community-weather",
    name: "Community weather",
    version: "1.0.0",
    description: "Community service",
    quality: "community",
    provides: [],
    container: { image: "example/service", tag: "1.0.0" },
  },
  directory: "/synthetic/service",
  enabled: true,
  isBuiltIn: false,
};

const MOCK_COMMUNITY_WITH_PORTS = {
  ...MOCK_COMMUNITY_RUNNING,
  manifest: {
    ...MOCK_COMMUNITY_RUNNING.manifest,
    exposure: {
      hostPorts: [
        { container: 80, host: 8080, protocol: "tcp", bindAddress: "127.0.0.1" },
        { container: 53, host: 5353, protocol: "udp", bindAddress: "::1" },
      ],
    },
  },
};

let app: FastifyInstance;

beforeAll(async () => {
  const { adminServicesRoute } = await import("../admin-services.js");
  app = await createAdminTestApp(adminServicesRoute);
});

afterAll(() => app?.close());
afterEach(async () => {
  (await import("../../services/backup-status")).invalidateBackupInventory();
  (await import("../../services/agent-read-cache")).resetAgentReadCacheForTests();
  offHost.target = null;
  offHost.view = null;
  offHost.status = null;
  vi.clearAllMocks();
  mockRegistryGet.mockReset();
  mockRegistryGet.mockReturnValue(null);
  vi.mocked(applyTrustedConfiguration)
    .mockReset()
    .mockResolvedValue({ jobId: "job-secret", revisionId: `cfg1_${"a".repeat(43)}` } as never);
});

describe("GET /admin/services", () => {
  it("returns running/stopped summary with normalised service fields", async () => {
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_RUNNING, MOCK_SERVICE_STOPPED]);
    mockExecuteAndWait.mockResolvedValueOnce({
      services: [
        {
          serviceId: "motis",
          state: "running",
          actions: Object.fromEntries(
            SERVICE_ACTIONS.map((action) => [
              action,
              { available: false, execution: "direct", reason: "unavailable", workflow: null },
            ]),
          ),
        },
      ],
    });

    const res = await app.inject({ method: "GET", url: "/admin/services" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ running: 1, stopped: 1, unverified: 0, unknown: 0, total: 2 });
    expect(body.services).toHaveLength(2);
    const motis = body.services.find((s: { id: string }) => s.id === "motis");
    expect(motis).toMatchObject({ id: "motis", status: "running", enabled: true });
    const valhalla = body.services.find((s: { id: string }) => s.id === "valhalla");
    expect(valhalla).toMatchObject({ id: "valhalla", status: "not-running" });
  });

  it("serializes each host-port bind address through the response schema", async () => {
    mockRegistryList.mockReturnValueOnce([MOCK_COMMUNITY_WITH_PORTS]);
    mockExecuteAndWait.mockResolvedValueOnce({ services: [] });

    const res = await app.inject({ method: "GET", url: "/admin/services" });

    expect(res.statusCode).toBe(200);
    expect(res.json().services[0].exposure.hostPorts).toEqual(
      MOCK_COMMUNITY_WITH_PORTS.manifest.exposure.hostPorts,
    );
  });

  it("returns the runtime facts in the service list and detail", async () => {
    const inspection = {
      services: [
        {
          serviceId: "motis",
          state: "running",
          restartCount: 2,
          startedAt: "2026-11-25T09:00:00.000Z",
          actions: Object.fromEntries(
            SERVICE_ACTIONS.map((action) => [
              action,
              { available: false, execution: "direct", reason: "unavailable", workflow: null },
            ]),
          ),
        },
      ],
    };
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_RUNNING]);
    mockExecuteAndWait.mockResolvedValueOnce(inspection);

    const listRes = await app.inject({ method: "GET", url: "/admin/services" });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().services[0]).toMatchObject({
      status: "running",
      restartCount: 2,
      startedAt: "2026-11-25T09:00:00.000Z",
      drift: null,
    });

    // The detail reads the list's shared inspection instead of asking the agent again.
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_RUNNING]);
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);

    const detailRes = await app.inject({ method: "GET", url: "/admin/services/motis" });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json()).toMatchObject({
      status: "running",
      restartCount: 2,
      startedAt: "2026-11-25T09:00:00.000Z",
      drift: null,
    });
    expect(mockExecuteAndWait).toHaveBeenCalledTimes(1);
  });

  it("returns unverified status in the service list and detail", async () => {
    const inspection = {
      services: [
        {
          serviceId: "valhalla",
          state: "unverified",
          actions: Object.fromEntries(
            SERVICE_ACTIONS.map((action) => [
              action,
              { available: false, execution: "direct", reason: "unavailable", workflow: null },
            ]),
          ),
        },
      ],
    };
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_STOPPED]);
    mockExecuteAndWait.mockResolvedValueOnce(inspection);

    const listRes = await app.inject({ method: "GET", url: "/admin/services" });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().summary).toMatchObject({ stopped: 0, unverified: 1 });
    expect(listRes.json().services[0]).toMatchObject({
      id: "valhalla",
      status: "unverified",
      health: "unknown",
      restartCount: null,
      startedAt: null,
      drift: null,
    });

    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_STOPPED]);
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_STOPPED);

    const detailRes = await app.inject({ method: "GET", url: "/admin/services/valhalla" });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json()).toMatchObject({
      status: "unverified",
      health: "unknown",
      restartCount: null,
      startedAt: null,
      drift: null,
    });
  });

  it("returns empty summary when registry has no services", async () => {
    mockRegistryList.mockReturnValueOnce([]);
    mockExecuteAndWait.mockResolvedValueOnce({ services: [] });

    const res = await app.inject({ method: "GET", url: "/admin/services" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ running: 0, stopped: 0, unverified: 0, unknown: 0, total: 0 });
    expect(body.services).toHaveLength(0);
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockRequireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );

    const res = await app.inject({ method: "GET", url: "/admin/services" });

    expect(res.statusCode).toBe(401);
  });
});

describe("strict administrative effect bodies", () => {
  it.each([
    ["/admin/services/bulk-action", { action: "build", all: true, argv: ["--privileged"] }],
    ["/admin/services/backups", { name: "nightly", output: "/etc/passwd" }],
  ])("rejects forbidden control fields on %s", async (url, payload) => {
    const response = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url,
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /admin/services/data", () => {
  it("loads a kind-only inventory from ops-agent without passing a host path", async () => {
    const inventory = serviceDataFixture;
    mockExecuteAndWait.mockResolvedValueOnce(inventory);

    const response = await app.inject({ method: "GET", url: "/admin/services/data" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(inventory);
    expect(response.json().fetchedAt).toEqual(expect.any(String));
    expect(mockExecuteAndWait).toHaveBeenCalledWith(
      mockOpsClient,
      { kind: "data.inspect" },
      expect.stringMatching(/^opk1_/),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});

describe("backup administration", () => {
  it("reads the bounded agent-owned backup inventory through a kind-only request", async () => {
    mockExecuteAndWait.mockResolvedValueOnce({
      backups: [
        {
          backupId: "nightly",
          createdAt: "2026-08-25T00:00:00.000Z",
          release: "1.2.3",
          serviceCount: 2,
          volumeCount: 3,
          totalBytes: 42,
        },
      ],
      ...BACKUP_STORE,
    });

    const response = await app.inject({ method: "GET", url: "/admin/services/backups" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      backups: [
        {
          name: "nightly",
          createdAt: "2026-08-25T00:00:00.000Z",
          release: "1.2.3",
          serviceCount: 2,
          volumeCount: 3,
          totalBytes: 42,
          locations: ["local"],
        },
      ],
      warnings: [],
      invalidEntryCount: 0,
      root: "ops-agent-managed",
      importLeftovers: [],
      retentionDays: 30,
      target: null,
    });
    expect(mockExecuteAndWait).toHaveBeenCalledWith(
      mockOpsClient,
      { kind: "backup.list" },
      expect.stringMatching(/^opk1_/),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockListBackupSummaries).not.toHaveBeenCalled();
  });

  it("does not expose a live restore to a signed-in administrator", async () => {
    await mockExecuteAndWait.withImplementation(
      async () => ({
        backups: [
          {
            backupId: "nightly",
            createdAt: "2026-08-25T00:00:00.000Z",
            serviceCount: 1,
            volumeCount: 1,
            totalBytes: 42,
          },
        ],
        nextCursor: null,
        warningCount: 0,
      }),
      async () => {
        const response = await app.inject({
          headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
          method: "POST",
          url: "/admin/services/backups/nightly/restore",
          payload: { serviceIds: ["valhalla"], stopRunning: true },
        });
        expect(response.statusCode).toBe(404);
        expect(app.hasRoute({ method: "POST", url: "/admin/services/backups/:name/restore" })).toBe(
          false,
        );
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
        expect(mockJobRunnerFindActive).not.toHaveBeenCalled();
        expect(mockExecuteAndWait).not.toHaveBeenCalled();
        expect(mockReadReleaseStatus).not.toHaveBeenCalled();
        expect(mockListBackupSummaries).not.toHaveBeenCalled();
        expect(mockWriteAuditLog).not.toHaveBeenCalled();
      },
    );
  });

  it("lists from the shared inventory cache but checks a delete against a fresh read", async () => {
    const { invalidateBackupInventory } = await import("../../services/backup-status");
    invalidateBackupInventory();
    const listing = (backupIds: string[]) => ({
      backups: backupIds.map((backupId) => ({
        backupId,
        createdAt: "2026-08-25T00:00:00.000Z",
        serviceCount: 1,
        volumeCount: 1,
        totalBytes: 42,
      })),
      ...BACKUP_STORE,
    });
    const lists = () =>
      mockExecuteAndWait.mock.calls.filter((call) => call[1]?.kind === "backup.list").length;
    mockExecuteAndWait.mockClear();
    mockExecuteAndWait.mockResolvedValueOnce(listing(["nightly"]));
    await app.inject({ method: "GET", url: "/admin/services/backups" });
    await app.inject({ method: "GET", url: "/admin/services/backups" });
    expect(lists()).toBe(1);

    // The cached list still names the backup; the agent no longer has it.
    mockExecuteAndWait.mockResolvedValueOnce(listing([]));
    const missing = await app.inject({
      method: "DELETE",
      url: "/admin/services/backups/nightly",
      headers: { "idempotency-key": "route-retained-mutation-fixture-0002" },
      payload: {},
    });
    expect(missing.statusCode).toBe(404);
    expect(lists()).toBe(2);

    mockExecuteAndWait.mockResolvedValueOnce(listing(["nightly"]));
    const deleted = await app.inject({
      method: "DELETE",
      url: "/admin/services/backups/nightly",
      headers: { "idempotency-key": "route-retained-mutation-fixture-0003" },
      payload: {},
    });
    expect(deleted.statusCode).toBe(200);
    expect(lists()).toBe(3);

    // The delete dropped the cache, so the next listing asks the agent.
    mockExecuteAndWait.mockResolvedValueOnce(listing([]));
    const after = await app.inject({ method: "GET", url: "/admin/services/backups" });
    expect(after.json().backups).toEqual([]);
    expect(lists()).toBe(4);
  });

  describe("while a job holds the backup store", () => {
    afterEach(() => mockJobRunnerFindActive.mockResolvedValue(null));

    const requests = [
      {
        operation: "create",
        method: "POST" as const,
        url: "/admin/services/backups",
        payload: { name: "manual-1" },
      },
      {
        operation: "delete",
        method: "DELETE" as const,
        url: "/admin/services/backups/nightly",
        payload: {},
      },
    ];

    it.each(
      requests.map((request) => ({
        ...request,
        holder: "backup.schedule.run",
        label: "A scheduled backup",
      })),
    )(
      "refuses a manual $operation behind $holder with a 409 naming it",
      async ({ method, url, payload, holder, label }) => {
        mockJobRunnerFindActive.mockImplementation(async (type) =>
          type === holder ? { id: "holder-job", status: "running" } : null,
        );
        mockExecuteAndWait.mockClear();
        const response = await app.inject({
          method,
          url,
          headers: { "idempotency-key": "route-retained-mutation-fixture-0004" },
          payload,
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: `${label} is running; try again when it has finished`,
          jobId: "holder-job",
        });
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
        expect(mockWriteAuditLog).not.toHaveBeenCalled();
        expect(mockReadReleaseStatus).not.toHaveBeenCalled();
        expect(mockExecuteAndWait).not.toHaveBeenCalled();
      },
    );

    it("admits a manual create when no job holds the store", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/admin/services/backups",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0005" },
        payload: { name: "manual-1" },
      });
      expect(response.statusCode).toBe(200);
      // A copy or a verification only reads, so it holds no manual operation back.
      expect(mockJobRunnerFindActive.mock.calls.map(([type]) => type)).toEqual([
        "backup.schedule.run",
      ]);
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "backup.operation.run",
        { operation: "create", name: "manual-1" },
        fakeSession.user.id,
        expect.any(String),
      );
    });
  });

  it("refuses to delete a link or file listed under a backup's name", async () => {
    mockExecuteAndWait.mockResolvedValueOnce({
      backups: [
        {
          backupId: "linked",
          createdAt: "1970-01-01T00:00:00.000Z",
          serviceCount: 0,
          volumeCount: 0,
          totalBytes: 0,
          corrupt: true,
          corruptReason: "unsafe_entry",
        },
      ],
      nextCursor: null,
      warningCount: 0,
    });
    const response = await app.inject({
      method: "DELETE",
      url: "/admin/services/backups/linked",
      headers: { "idempotency-key": "route-retained-mutation-fixture-0006" },
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error:
        "'linked' is not a backup directory (for example a link or a file); remove it on the host",
    });
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  const status = {
    lastSucceededAt: "2026-12-09T04:23:00.000Z",
    lastInstanceBackupAt: "2026-12-09T04:23:00.000Z",
    lastFailedAt: null,
    lastRun: {
      jobId: "job-run",
      type: "backup.schedule.run",
      outcome: "succeeded",
      at: "2026-12-09T05:00:00.000Z",
    },
    scheduleEnabled: true,
    scheduleTime: "",
    nextScheduledAt: "2026-12-10T04:23:00.000Z",
    backupsFilesystem: { freeBytes: 50, totalBytes: 100, level: "ok" },
    lastPrune: { at: "2026-12-09T03:00:00.000Z", ok: false, problems: ["old-1"] },
    stale: { severity: "warning", since: "2026-12-07T04:23:00.000Z" },
    slotHolder: {
      jobId: "job-verify",
      type: "backup.verify.run",
      operation: null,
      status: "running",
      startedAt: "2026-12-09T10:00:00.000Z",
    },
    verifying: false,
    verifyWeekly: true,
    lastRestoreTest: {
      at: "2026-12-07T05:00:00.000Z",
      backup: "b0",
      ok: true,
      durationMs: 412000,
      skipped: null,
      message: "Free space on the Docker filesystem could not be measured",
      reason: null,
    },
    verification: {
      jobId: "job-verify",
      name: "b1",
      level: "restore",
      status: "running",
      startedAt: "2026-12-09T10:00:00.000Z",
    },
    count: 3,
    totalBytes: 300,
    inventoryAvailable: true,
  };

  it("serves the backup status to an admin with every field", async () => {
    mockReadAdminBackupStatus.mockResolvedValueOnce(status);
    const response = await app.inject({ method: "GET", url: "/admin/services/backups/status" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      scheduleEnabled: true,
      backupsFilesystem: { level: "ok" },
    });
    expect(response.json()).toEqual({
      ...status,
      newestOffHostCopyAt: null,
      encryption: null,
      target: null,
    });
    expect(mockRequireAdmin).toHaveBeenCalled();
  });

  it("adds the off-host target's state to the backup status", async () => {
    const target = {
      id: "backup-target-s3",
      label: "S3 (Example Storage)",
      prefix: "openmapx/",
      state: "listed",
      error: null,
      copyCount: 2,
      lifecycleRule: "unchecked",
      refusal: "Locked buckets keep deleted backups; use a bucket without Object Lock",
      expiryDays: 31,
      copiesNeedingRemovedKey: { count: 1, until: "2027-01-06T04:00:00.000Z" },
      unreadable: [{ object: "x.omxbackup.json", reason: "Backup sidecar is not JSON" }],
      lastCopy: {
        jobId: "job-copy",
        name: "b1",
        outcome: "failed",
        at: "2026-12-09T05:00:00.000Z",
        error: "Access denied",
      },
      lastRetention: { at: "2026-12-09T06:00:00.000Z", ok: true, error: null },
    };
    offHost.status = {
      newestOffHostCopyAt: "2026-12-09T04:23:00.000Z",
      encryption: "off",
      target,
    };
    mockReadAdminBackupStatus.mockResolvedValueOnce(status);
    const response = await app.inject({ method: "GET", url: "/admin/services/backups/status" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...status,
      newestOffHostCopyAt: "2026-12-09T04:23:00.000Z",
      encryption: "off",
      target,
    });
  });

  it("serves the database fields when the agent cannot list the store", async () => {
    const partial = {
      ...status,
      lastSucceededAt: null,
      lastInstanceBackupAt: null,
      lastPrune: null,
      stale: null,
      verifying: null,
      lastRestoreTest: null,
      count: null,
      totalBytes: null,
      inventoryAvailable: false,
    };
    mockReadAdminBackupStatus.mockResolvedValueOnce(partial);
    const response = await app.inject({ method: "GET", url: "/admin/services/backups/status" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...partial,
      newestOffHostCopyAt: null,
      encryption: null,
      target: null,
    });
  });

  it("answers 503 when the backup status cannot be read", async () => {
    mockReadAdminBackupStatus.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await app.inject({ method: "GET", url: "/admin/services/backups/status" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "The backup status is not available" });
  });

  it("labels a backup created from the panel as manual and passes its scope", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/services/backups",
      headers: { "idempotency-key": "route-retained-mutation-fixture-0007" },
      payload: { scope: { serviceIds: ["postgis", "postgis"] } },
    });
    expect(response.statusCode).toBe(200);
    const [type, payload] = mockJobRunnerEnqueue.mock.calls[0] ?? [];
    expect(type).toBe("backup.operation.run");
    expect(payload).toEqual({
      operation: "create",
      name: undefined,
      scope: { serviceIds: ["postgis"] },
    });
    expect(callArg(mockWriteAuditLog, 0, 0)).toMatchObject({
      action: "backup.create",
      details: { name: null, serviceIds: ["postgis"], jobId: "job-123" },
    });
  });

  it.each([
    { scope: { serviceIds: [] } },
    { scope: { serviceIds: [""] } },
    { scope: { serviceIds: ["postgis"], labels: {} } },
    { scope: {} },
    { purpose: "pre-update" },
  ])("refuses a create body %j", async (payload) => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/services/backups",
      headers: { "idempotency-key": "route-retained-mutation-fixture-0008" },
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it("lists purpose, scope, components, checks, corrupt reasons and import leftovers", async () => {
    const checked = {
      integrity: { at: "2026-12-09T06:00:00.000Z", ok: true },
      restoreTest: null,
    };
    mockExecuteAndWait.mockResolvedValueOnce({
      ...BACKUP_STORE,
      importLeftovers: [".import-0123456789abcdef"],
      retentionDays: 14,
      backups: [
        {
          backupId: "scheduled-1",
          createdAt: "2026-12-09T04:23:00.000Z",
          expiresAt: "2026-12-23T04:23:00.000Z",
          release: "1.2.3",
          manifestDigest: "a".repeat(64),
          formatVersion: 1,
          scope: "instance",
          labels: { "openmapx.purpose": "scheduled", "openmapx.job": "job-run" },
          components: [
            { kind: "database", serviceId: "postgis", sizeBytes: 10, sha256: "b".repeat(64) },
            {
              kind: "volume",
              serviceId: "valhalla",
              volumeId: "valhalla-tiles",
              sizeBytes: 20,
              sha256: "c".repeat(64),
            },
            { kind: "keys", sizeBytes: 1, sha256: "d".repeat(64) },
          ],
          extensions: [{ id: "demo-ext", version: "1.0.0" }],
          checks: checked,
          restorable: true,
          serviceCount: 2,
          volumeCount: 1,
          totalBytes: 31,
        },
        ...(["missing_file", "unsafe_entry", "missing_manifest", "invalid_manifest"] as const).map(
          (corruptReason) => ({
            backupId: `broken-${corruptReason.replace("_", "-")}`,
            createdAt: "1970-01-01T00:00:00.000Z",
            serviceCount: 0,
            volumeCount: 0,
            totalBytes: 0,
            corrupt: true,
            corruptReason,
          }),
        ),
      ],
    });
    const body = (await app.inject({ method: "GET", url: "/admin/services/backups" })).json();
    expect(body.backups[0]).toEqual({
      name: "scheduled-1",
      createdAt: "2026-12-09T04:23:00.000Z",
      expiresAt: "2026-12-23T04:23:00.000Z",
      release: "1.2.3",
      purpose: "scheduled",
      labels: { "openmapx.purpose": "scheduled", "openmapx.job": "job-run" },
      scope: "instance",
      components: [
        { kind: "database", serviceId: "postgis", sizeBytes: 10 },
        { kind: "volume", serviceId: "valhalla", volumeId: "valhalla-tiles", sizeBytes: 20 },
        { kind: "keys", sizeBytes: 1 },
      ],
      checks: checked,
      restorable: true,
      extensions: [{ id: "demo-ext", version: "1.0.0" }],
      serviceCount: 2,
      volumeCount: 1,
      totalBytes: 31,
      locations: ["local"],
    });
    // Newest first, then by name.
    expect(body.backups.slice(1)).toEqual(
      ["invalid_manifest", "missing_file", "missing_manifest", "unsafe_entry"].map(
        (corruptReason) => ({
          name: `broken-${corruptReason.replace("_", "-")}`,
          createdAt: "1970-01-01T00:00:00.000Z",
          serviceCount: 0,
          volumeCount: 0,
          totalBytes: 0,
          corrupt: true,
          corruptReason,
          locations: ["local"],
        }),
      ),
    );
    expect(body.importLeftovers).toEqual([".import-0123456789abcdef"]);
    expect(body.retentionDays).toBe(14);
    expect(body.warnings).toEqual(["4 backup entries could not be validated"]);
    expect(body.invalidEntryCount).toBe(4);
  });

  it("reads a backup without a purpose label as manual", async () => {
    mockExecuteAndWait.mockResolvedValueOnce({
      ...BACKUP_STORE,
      backups: [
        {
          backupId: "manual-1",
          createdAt: "2026-12-09T04:23:00.000Z",
          release: null,
          manifestDigest: "a".repeat(64),
          formatVersion: 1,
          scope: "services",
          labels: {},
          components: [],
          extensions: [],
          checks: { integrity: null, restoreTest: null },
          restorable: true,
          serviceCount: 1,
          volumeCount: 0,
          totalBytes: 1,
        },
      ],
    });
    const body = (await app.inject({ method: "GET", url: "/admin/services/backups" })).json();
    expect(body.backups[0]).toMatchObject({ purpose: "manual", scope: "services", release: null });
  });

  describe("off-host copies", () => {
    const INSTANCE = "11111111-1111-4111-8111-111111111111";
    const local = (backupId: string, extra: Record<string, unknown> = {}) => ({
      backupId,
      createdAt: "2026-12-09T04:23:00.000Z",
      serviceCount: 1,
      volumeCount: 0,
      totalBytes: 10,
      ...extra,
    });
    const listing = (...backups: ReturnType<typeof local>[]) => ({
      ...BACKUP_STORE,
      instanceId: INSTANCE,
      recipients: [`age1${"q".repeat(58)}`],
      backups,
    });
    const enableTarget = () => {
      offHost.target = { id: "backup-target-s3", provider: {} };
    };
    const sidecar = (name: string) =>
      coreServices.buildBackupSidecar({
        instance: INSTANCE,
        manifest: {
          name,
          createdAt: "2026-12-09T04:23:00.000Z",
          expiresAt: "2027-01-08T04:23:00.000Z",
          scope: "instance",
          labels: { "openmapx.purpose": "scheduled" },
          release: null,
        },
        manifestSha256: "a".repeat(64),
        manifestWithoutExpirySha256: "d".repeat(64),
        payload: {
          file: coreServices.payloadObjectName(INSTANCE, name, true),
          sizeBytes: 24_264,
          sha256: "b".repeat(64),
          encrypted: true,
          recipients: ["age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],
        },
      });
    const copyRequest = (name = "nightly") => ({
      method: "POST" as const,
      url: `/admin/services/backups/${name}/copy`,
      headers: { "idempotency-key": "route-retained-mutation-fixture-0101" },
      payload: {},
    });

    afterEach(() => mockJobRunnerFindActive.mockResolvedValue(null));

    it("sees key removal immediately on status refresh without a target", async () => {
      const request = { method: "GET" as const, url: "/admin/services/backups/status" };
      mockExecuteAndWait.mockResolvedValueOnce(listing());
      expect((await app.inject(request)).json().encryption).toBe("on");
      mockExecuteAndWait.mockResolvedValueOnce({ ...listing(), recipients: [] });
      const response = await app.inject(request);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ encryption: "off", target: null });
    });

    it("refreshes host key rotation and removal with one inventory per status request and a cached target", async () => {
      const provider = fakeBackupTarget();
      offHost.target = { id: "backup-target-s3", provider };
      const remote = sidecar("nightly");
      const object = coreServices.sidecarObjectName(INSTANCE, remote.name);
      const lastModified = remote.createdAt;
      provider.objects.set(object, {
        bytes: new TextEncoder().encode(JSON.stringify(remote)),
        lastModified,
      });
      provider.objects.set(remote.payload.file, {
        bytes: new Uint8Array(remote.payload.sizeBytes),
        lastModified,
      });
      const refresh = async () => {
        mockExecuteAndWait.mockClear();
        const response = await app.inject({ method: "GET", url: "/admin/services/backups/status" });
        expect(response.statusCode).toBe(200);
        expect(
          mockExecuteAndWait.mock.calls.filter((call) => call[1].kind === "backup.list"),
        ).toHaveLength(1);
        return response.json();
      };
      mockExecuteAndWait.mockResolvedValueOnce(listing(local("nightly")));
      expect(await refresh()).toMatchObject({
        count: 1,
        encryption: "on",
        target: { state: "listed", copyCount: 1, copiesNeedingRemovedKey: null },
      });
      mockExecuteAndWait.mockResolvedValueOnce({
        ...listing(),
        recipients: [`age1${"z".repeat(58)}`],
      });
      expect(await refresh()).toMatchObject({
        count: 0,
        encryption: "on",
        target: { copiesNeedingRemovedKey: { count: 1 } },
      });
      mockExecuteAndWait.mockResolvedValueOnce({ ...listing(), recipients: [] });
      expect(await refresh()).toMatchObject({ inventoryAvailable: true, encryption: "off" });
      mockExecuteAndWait.mockRejectedValueOnce(new Error("agent unavailable"));
      expect(await refresh()).toMatchObject({
        inventoryAvailable: false,
        encryption: null,
        target: { state: "failed", copyCount: null },
      });
      expect(provider.calls()).toEqual(["list", `get ${object}`, "check"]);
    });

    it("lists where each backup is kept and this instance's copies on the target", async () => {
      enableTarget();
      offHost.view = {
        id: "backup-target-s3",
        label: "S3 (Example Storage)",
        prefix: "openmapx/",
        read: {
          state: "listed",
          listing: {
            targetId: "backup-target-s3",
            sidecars: [sidecar("only-off-host"), sidecar("nightly")],
            hasUnverifiedPayload: false,
            unreadable: [],
            lifecycleRule: "present",
            refusal: null,
            listedAt: "2026-12-09T05:00:00.000Z",
          },
        },
      };
      mockExecuteAndWait.mockResolvedValueOnce(
        listing(
          local("nightly", {
            manifestDigest: "a".repeat(64),
            manifestWithoutExpirySha256: "d".repeat(64),
          }),
          local("local-only"),
          // A newly created local backup reused a name held by a different remote backup.
          local("only-off-host", {
            manifestDigest: "b".repeat(64),
            manifestWithoutExpirySha256: "c".repeat(64),
          }),
        ),
      );
      const body = (await app.inject({ method: "GET", url: "/admin/services/backups" })).json();
      expect(
        body.backups.map((backup: { name: string; locations: string[] }) => [
          backup.name,
          backup.locations,
        ]),
      ).toEqual([
        ["local-only", ["local"]],
        ["nightly", ["local", "target"]],
        ["only-off-host", ["local"]],
      ]);
      expect(body.target).toEqual({
        id: "backup-target-s3",
        label: "S3 (Example Storage)",
        state: "listed",
        error: null,
        copies: ["only-off-host", "nightly"].map((name) => ({
          name,
          createdAt: "2026-12-09T04:23:00.000Z",
          expiresAt: "2027-01-08T04:23:00.000Z",
          scope: "instance",
          purpose: "scheduled",
          sizeBytes: 24_264,
          encrypted: true,
        })),
      });
    });

    it("enqueues a copy of a local backup and records who asked", async () => {
      enableTarget();
      mockExecuteAndWait.mockResolvedValueOnce(listing(local("nightly")));
      const response = await app.inject(copyRequest());
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, jobId: "job-123" });
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "backup.copy.run",
        { name: "nightly" },
        fakeSession.user.id,
        "route-retained-mutation-fixture-0101",
      );
      expect(callArg(mockWriteAuditLog, 0, 0)).toMatchObject({
        action: "backup.copy",
        targetId: "nightly",
        details: { target: "backup-target-s3", jobId: "job-123" },
      });
    });

    it.each([{ recipients: [] }, { recipients: undefined }, { recipients: ["unsupported-key"] }])(
      "refuses a new copy with unusable host keys (case %#)",
      async ({ recipients }) => {
        enableTarget();
        mockExecuteAndWait.mockResolvedValueOnce({ ...listing(local("nightly")), recipients });
        const response = await app.inject(copyRequest());
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toMatch(/BACKUP_RECIPIENTS/);
        expect(response.body).not.toContain("unsupported-key");
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
        expect(mockWriteAuditLog).not.toHaveBeenCalled();
      },
    );

    it("answers a retried copy with its job, even while another copy runs", async () => {
      enableTarget();
      mockLookupMaintenanceJob.mockResolvedValueOnce("job-retained");
      mockJobRunnerFindActive.mockResolvedValue({ id: "job-running", status: "running" });
      const response = await app.inject(copyRequest());
      expect(response.json()).toEqual({ ok: true, jobId: "job-retained" });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it.each(["backup.copy.run", "backup.verify.run"])(
      "refuses a manual copy while a %s job is queued or running",
      async (type) => {
        enableTarget();
        mockJobRunnerFindActive.mockImplementation(async (active) =>
          active === type ? { id: "job-long", status: "queued" } : null,
        );
        const response = await app.inject(copyRequest());
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: "A copy or restore test is already running",
          jobId: "job-long",
        });
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
      },
    );

    it("refuses a copy the one-long-job index refuses after the route's own check", async () => {
      enableTarget();
      mockExecuteAndWait.mockResolvedValueOnce(listing(local("nightly")));
      mockJobRunnerEnqueue.mockRejectedValueOnce(new ActiveMaintenanceConflict());
      const response = await app.inject(copyRequest());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "A copy or restore test is already running" });
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("refuses a copy with the target's message while the target is not set up", async () => {
      const message = "Set the access key ID and the secret access key";
      offHost.target = {
        id: "backup-target-s3",
        provider: { notSetUp: () => new BackupTargetNotSetUp(message) },
      };
      const response = await app.inject(copyRequest());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: message });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it("refuses a copy without a target, of a missing backup and of a corrupt one", async () => {
      const refused = await app.inject(copyRequest());
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: "No backup target is enabled" });

      enableTarget();
      mockExecuteAndWait.mockResolvedValueOnce(listing());
      const missing = await app.inject(copyRequest());
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "Backup not found: nightly" });

      mockExecuteAndWait.mockResolvedValueOnce(
        listing(local("nightly", { corrupt: true, corruptReason: "missing_file" })),
      );
      const corrupt = await app.inject(copyRequest());
      expect(corrupt.statusCode).toBe(409);
      expect(corrupt.json()).toEqual({
        error: "Backup 'nightly' is corrupt and cannot be copied: missing_file",
      });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it.each(["foreign", "incompatibleKeys"])(
      "shows %s in inventory and refuses the copy before enqueueing",
      async (marker) => {
        enableTarget();
        const inventory = listing(local("nightly", { [marker]: true }));
        mockExecuteAndWait.mockResolvedValueOnce(inventory).mockResolvedValueOnce(inventory);
        const body = (await app.inject({ method: "GET", url: "/admin/services/backups" })).json();
        expect.soft(body.backups[0][marker]).toBe(true);
        const response = await app.inject(copyRequest());
        expect.soft(response.statusCode).toBe(409);
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
      },
    );

    it("refuses a copy body with fields", async () => {
      enableTarget();
      const response = await app.inject({ ...copyRequest(), payload: { force: true } });
      expect(response.statusCode).toBe(400);
    });

    it("passes copyOffHost to the create job only when a target is enabled", async () => {
      const refused = await app.inject({
        method: "POST",
        url: "/admin/services/backups",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0102" },
        payload: { name: "manual-1", copyOffHost: true },
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: "No backup target is enabled" });

      enableTarget();
      const response = await app.inject({
        method: "POST",
        url: "/admin/services/backups",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0103" },
        payload: { name: "manual-1", copyOffHost: true },
      });
      expect(response.statusCode).toBe(200);
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "backup.operation.run",
        { operation: "create", name: "manual-1", copyOffHost: true },
        fakeSession.user.id,
        expect.any(String),
      );
      await app.inject({
        method: "POST",
        url: "/admin/services/backups",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0104" },
        payload: { name: "manual-2", copyOffHost: false },
      });
      expect(mockJobRunnerEnqueue).toHaveBeenLastCalledWith(
        "backup.operation.run",
        { operation: "create", name: "manual-2" },
        fakeSession.user.id,
        expect.any(String),
      );
    });

    it("deletes a copy only on the target without the local check, the store holder or the agent", async () => {
      enableTarget();
      mockJobRunnerFindActive.mockImplementation(async (type) =>
        type === "backup.schedule.run" ? { id: "holder-job", status: "running" } : null,
      );
      mockExecuteAndWait.mockClear();
      const response = await app.inject({
        method: "DELETE",
        url: "/admin/services/backups/only-off-host",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0105" },
        payload: { locations: ["target"] },
      });
      expect(response.statusCode).toBe(200);
      expect(mockExecuteAndWait).not.toHaveBeenCalled();
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "backup.operation.run",
        { operation: "delete", name: "only-off-host", locations: ["target"] },
        fakeSession.user.id,
        expect.any(String),
      );
      expect(callArg(mockWriteAuditLog, 0, 0)).toMatchObject({
        action: "backup.delete",
        targetId: "only-off-host",
        details: { locations: ["target"], jobId: "job-123" },
      });
    });

    it("refuses a delete naming the target with the target's message while it is not set up", async () => {
      const message = "Set the endpoint and the bucket";
      offHost.target = {
        id: "backup-target-s3",
        provider: { notSetUp: () => new BackupTargetNotSetUp(message) },
      };
      const refused = await app.inject({
        method: "DELETE",
        url: "/admin/services/backups/nightly",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0108" },
        payload: { locations: ["target"] },
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: message });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it("refuses a delete naming the target while none is enabled, and malformed locations", async () => {
      const refused = await app.inject({
        method: "DELETE",
        url: "/admin/services/backups/nightly",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0106" },
        payload: { locations: ["target"] },
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: "No backup target is enabled" });
      for (const locations of [[], ["local", "local"], ["elsewhere"], "target"]) {
        const response = await app.inject({
          method: "DELETE",
          url: "/admin/services/backups/nightly",
          headers: { "idempotency-key": "route-retained-mutation-fixture-0107" },
          payload: { locations },
        });
        expect(response.statusCode).toBe(400);
      }
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it("checks the local backup when a delete includes it", async () => {
      enableTarget();
      mockExecuteAndWait.mockResolvedValueOnce(listing());
      const missing = await app.inject({
        method: "DELETE",
        url: "/admin/services/backups/nightly",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0108" },
        payload: { locations: ["local", "target"] },
      });
      expect(missing.statusCode).toBe(404);
    });
  });

  describe("verification on demand", () => {
    const backup = (backupId: string, extra: Record<string, unknown> = {}) => ({
      backupId,
      manifestWithoutExpirySha256: "c".repeat(64),
      foreign: false,
      incompatibleKeys: false,
      createdAt: "2026-12-09T04:23:00.000Z",
      scope: "instance",
      serviceCount: 1,
      volumeCount: 0,
      totalBytes: 10,
      ...extra,
    });
    const listing = (
      backups: ReturnType<typeof backup>[],
      store: Partial<typeof BACKUP_STORE> = {},
    ) => ({ ...BACKUP_STORE, ...store, backups });
    const verifyRequest = (payload: unknown = { level: "restore" }, name = "nightly") => ({
      method: "POST" as const,
      url: `/admin/services/backups/${name}/verify`,
      headers: { "idempotency-key": "route-retained-mutation-fixture-0201" },
      payload: payload as Record<string, unknown>,
    });

    afterEach(() => {
      mockJobRunnerFindActive.mockResolvedValue(null);
      interruption.now = null;
    });

    it.each(["integrity", "restore"] as const)(
      "enqueues a %s verification of a local backup",
      async (level) => {
        mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly")]));
        const response = await app.inject(verifyRequest({ level }));
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, jobId: "job-123" });
        expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
          "backup.verify.run",
          {
            name: "nightly",
            level,
            ...(level === "restore" ? { manifestWithoutExpirySha256: "c".repeat(64) } : {}),
          },
          fakeSession.user.id,
          "route-retained-mutation-fixture-0201",
          { name: "nightly", level },
        );
        expect(mockWriteAuditLog).toHaveBeenCalledTimes(1);
        expect(callArg(mockWriteAuditLog, 0, 0)).toMatchObject({
          actorId: fakeSession.user.id,
          action: "backup.verify",
          targetId: "nightly",
          details: { level, jobId: "job-123" },
        });
      },
    );

    it("retains a foreign test outside the local failure count with the original request intent", async () => {
      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly", { foreign: true })]));
      expect((await app.inject(verifyRequest())).statusCode).toBe(200);
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "backup.verify.run",
        {
          name: "nightly",
          level: "restore",
          manifestWithoutExpirySha256: "c".repeat(64),
          excludeFromHealth: true,
        },
        fakeSession.user.id,
        "route-retained-mutation-fixture-0201",
        { name: "nightly", level: "restore" },
      );
    });

    it("answers a retried request with its job, even while a test runs", async () => {
      mockLookupMaintenanceJob.mockResolvedValueOnce("job-retained");
      mockJobRunnerFindActive.mockResolvedValue({ id: "job-running", status: "running" });
      const response = await app.inject(verifyRequest());
      expect(response.json()).toEqual({ ok: true, jobId: "job-retained" });
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
      expect(mockLookupMaintenanceJob).toHaveBeenCalledWith(
        "backup.verify.run",
        { name: "nightly", level: "restore" },
        fakeSession.user.id,
        "route-retained-mutation-fixture-0201",
      );
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it.each(["backup.copy.run", "backup.verify.run"])(
      "refuses while a %s job is queued or running",
      async (type) => {
        mockJobRunnerFindActive.mockImplementation(async (active) =>
          active === type ? { id: "job-long", status: "running" } : null,
        );
        const response = await app.inject(verifyRequest());
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: "A copy or restore test is already running",
          jobId: "job-long",
        });
        expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
      },
    );

    it("answers 409 when the one-long-job index refuses after the route's own check", async () => {
      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly")]));
      mockJobRunnerEnqueue.mockRejectedValueOnce(new ActiveMaintenanceConflict());
      const response = await app.inject(verifyRequest());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "A copy or restore test is already running" });
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("refuses a restore test while the host restore lock is held or an update is active", async () => {
      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly")], { verifying: true }));
      const hostTest = await app.inject(verifyRequest());
      expect(hostTest.statusCode).toBe(409);
      expect(hostTest.json()).toEqual({
        error:
          "A restore or restore test holds the restore-test lock. Run openmapx control status on the host. Wait for any running operation to finish. If the holder has stopped, see https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains",
      });

      interruption.now = "update";
      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly")]));
      const update = await app.inject(verifyRequest());
      expect(update.statusCode).toBe(409);
      expect(update.json()).toEqual({ error: "A restore test waits until the update has ended" });

      // An integrity check reads only the files; it is not held back.
      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly")], { verifying: true }));
      const integrity = await app.inject(verifyRequest({ level: "integrity" }));
      expect(integrity.statusCode).toBe(200);
      expect(mockJobRunnerEnqueue).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditLog).toHaveBeenCalledTimes(1);
    });

    it("refuses a missing, a corrupt and, for a restore test, a services backup", async () => {
      mockExecuteAndWait.mockResolvedValueOnce(listing([]));
      const missing = await app.inject(verifyRequest());
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "Backup not found: nightly" });

      mockExecuteAndWait.mockResolvedValueOnce(
        listing([backup("nightly", { corrupt: true, corruptReason: "missing_file" })]),
      );
      const corrupt = await app.inject(verifyRequest());
      expect(corrupt.statusCode).toBe(409);
      expect(corrupt.json()).toEqual({
        error: "Backup 'nightly' is corrupt and cannot be verified: missing_file",
      });

      mockExecuteAndWait.mockResolvedValueOnce(listing([backup("nightly", { scope: "services" })]));
      const services = await app.inject(verifyRequest());
      expect(services.statusCode).toBe(409);
      expect(services.json()).toEqual({
        error: "Only an instance backup holds the platform database a restore test loads",
      });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });

    it("refuses a body without a known level or with other fields, and a bad name", async () => {
      for (const payload of [{}, { level: "deep" }, { level: "restore", force: true }]) {
        const response = await app.inject(verifyRequest(payload));
        expect(response.statusCode).toBe(400);
      }
      const badName = await app.inject(verifyRequest({ level: "restore" }, "..bad"));
      expect(badName.statusCode).toBe(400);
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    });
  });
});

describe("GET /admin/services/:id", () => {
  it("returns 404 for unknown service id", async () => {
    mockRegistryGet.mockReturnValueOnce(null);

    const res = await app.inject({ method: "GET", url: "/admin/services/unknown-service" });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("Service not found");
  });

  it("returns service detail with docker status", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_RUNNING]);
    mockExecuteAndWait.mockResolvedValueOnce({
      services: [
        {
          serviceId: "motis",
          state: "running",
          actions: Object.fromEntries(
            SERVICE_ACTIONS.map((action) => [
              action,
              { available: false, execution: "direct", reason: "unavailable", workflow: null },
            ]),
          ),
        },
      ],
    });

    const res = await app.inject({ method: "GET", url: "/admin/services/motis" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ manifest: { id: "motis" }, status: "running" });
  });

  it("serializes each host-port bind address through the response schema", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_COMMUNITY_WITH_PORTS);
    mockRegistryList.mockReturnValueOnce([MOCK_COMMUNITY_WITH_PORTS]);
    mockExecuteAndWait.mockResolvedValueOnce({ services: [] });

    const res = await app.inject({ method: "GET", url: "/admin/services/community-weather" });

    expect(res.statusCode).toBe(200);
    expect(res.json().manifest.exposure.hostPorts).toEqual(
      MOCK_COMMUNITY_WITH_PORTS.manifest.exposure.hostPorts,
    );
  });
});

describe("GET /admin/services/:id/logs", () => {
  it("passes disabled registered service logs to the agent ownership decision", async () => {
    mockRegistryGet.mockReturnValueOnce({ ...MOCK_COMMUNITY_RUNNING, enabled: false });
    const response = await app.inject({
      method: "GET",
      url: "/admin/services/community-weather/logs?lines=20",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });
    expect(response.statusCode).toBe(200);
    expect(mockDockerComposeLogs).toHaveBeenCalledWith(
      "community-weather",
      expect.anything(),
      expect.objectContaining({ tail: 20 }),
    );
  });

  it("streams community logs through the same typed operation as built-ins", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_COMMUNITY_RUNNING);

    const response = await app.inject({
      method: "GET",
      url: "/admin/services/community-weather/logs?lines=20",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });

    expect(response.statusCode).toBe(200);
    // The direct-Docker log adapter is gone; community and built-in services
    // both go through the bounded typed follow.
    expect(mockDockerComposeLogs).toHaveBeenCalledWith(
      "community-weather",
      expect.anything(),
      expect.objectContaining({ tail: 20 }),
    );
  });

  it("returns 404 and does not start a log stream for an unknown service", async () => {
    mockRegistryGet.mockReturnValueOnce(null);

    const res = await app.inject({ method: "GET", url: "/admin/services/unknown/logs" });

    expect(res.statusCode).toBe(404);
    expect(mockDockerComposeLogs).not.toHaveBeenCalled();
  });

  it("requires a caller-retained idempotency value before starting an enabled stream", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);
    const response = await app.inject({ method: "GET", url: "/admin/services/motis/logs" });
    expect(response.statusCode).toBe(400);
    expect(mockDockerComposeLogs).not.toHaveBeenCalled();
  });

  it.each(["abc", "99999", "-5"])(
    "rejects invalid lines=%s before starting a log reader",
    async (lines) => {
      mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);
      const response = await app.inject({
        method: "GET",
        url: `/admin/services/motis/logs?lines=${lines}`,
        headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      });
      expect(response.statusCode).toBe(400);
      expect(mockDockerComposeLogs).not.toHaveBeenCalled();
    },
  );

  it("uses one key for the same admin intent so a changed log payload conflicts at the agent", async () => {
    mockRegistryGet.mockReturnValue(MOCK_SERVICE_RUNNING);
    const headers = { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" };
    await app.inject({ method: "GET", url: "/admin/services/motis/logs?lines=20", headers });
    await app.inject({ method: "GET", url: "/admin/services/motis/logs?lines=21", headers });
    const operationKey = (call: number) =>
      (callArg(mockDockerComposeLogs, call, 2) as { operationKey?: string }).operationKey;
    expect(operationKey(0)).toEqual(expect.any(String));
    expect(operationKey(0)).toBe(operationKey(1));
  });
});

describe("POST /admin/services/:id/action", () => {
  const member = {
    ...MOCK_SERVICE_RUNNING,
    isBuiltIn: false,
    extension: { id: "maps", approvedGrants: [] },
    manifest: { ...MOCK_SERVICE_RUNNING.manifest, id: "map-cache" },
  };
  const consumer = {
    ...MOCK_SERVICE_STOPPED,
    manifest: {
      ...MOCK_SERVICE_STOPPED.manifest,
      container: { dependsOn: [{ service: "map-cache" }] },
    },
  };
  it.each([
    ["start", "map-cache"],
    ["apply", "map-cache"],
    ["restart", "map-cache"],
    ["start", "valhalla"],
    ["apply", "valhalla"],
    ["start", "bulk"],
    ["restart", "bulk"],
  ])("refuses %s on %s while a selected extension is disabled", async (action, id) => {
    const loaded = [member, consumer, MOCK_SERVICE_RUNNING];
    mockRegistryGet.mockImplementation((key: string) => loaded.find((s) => s.manifest.id === key));
    mockRegistryList.mockReturnValueOnce(loaded);
    extensionEnabled.mockResolvedValueOnce(false);
    const bulk = id === "bulk";
    const response = await app.inject({
      headers: { "idempotency-key": "disabled-extension-request-0001" },
      method: "POST",
      url: bulk ? "/admin/services/bulk-action" : `/admin/services/${id}/action`,
      payload: bulk ? { action, serviceIds: ["motis", "map-cache"] } : { action },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/extension.*host/i);
    expect(extensionEnabled).toHaveBeenCalledWith("maps", undefined);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("can stop a disabled extension's service without starting any dependencies", async () => {
    mockRegistryGet.mockReturnValue(member);
    const response = await app.inject({
      headers: { "idempotency-key": "disabled-extension-request-0002" },
      method: "POST",
      url: "/admin/services/map-cache/action",
      payload: { action: "stop" },
    });
    expect(response.statusCode).toBe(200);
    expect(extensionEnabled).not.toHaveBeenCalled();
  });

  it.each(coreServices.CORE_RESTART_SERVICE_IDS)(
    "queues the dedicated %s restart workflow",
    async (id) => {
      mockRegistryGet.mockReturnValueOnce({ ...MOCK_SERVICE_RUNNING, id });
      mockExecuteAndWait.mockResolvedValueOnce({
        services: [
          { serviceId: id, actions: { restart: { available: true, workflow: "core-restart" } } },
        ],
      });
      const response = await app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
        method: "POST",
        url: `/admin/services/${id}/action`,
        payload: { action: "restart" },
      });
      expect(response.statusCode).toBe(200);
      expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
        "service.core.restart",
        { service: id },
        fakeSession.user.id,
        expect.any(String),
      );
    },
  );

  it("does not queue an unavailable core restart", async () => {
    mockRegistryGet.mockReturnValueOnce({ ...MOCK_SERVICE_RUNNING, id: "api" });
    mockExecuteAndWait.mockResolvedValueOnce({ services: [] });
    const response = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/api/action",
      payload: { action: "restart" },
    });
    expect(response.statusCode).toBe(503);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it("enqueues action, writes audit log, and returns jobId", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);
    mockGetAdminSession.mockReturnValue(fakeSession);
    mockJobRunnerEnqueue.mockResolvedValueOnce("job-abc");

    const res = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/motis/action",
      payload: { action: "restart" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, jobId: "job-abc" });
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "service.restart",
      { service: "motis" },
      fakeSession.user.id,
      expect.any(String),
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: fakeSession.user.id,
        targetId: "motis",
        action: "service.restart",
      }),
    );
  });

  it("returns 404 for unknown service id", async () => {
    mockRegistryGet.mockReturnValueOnce(null);

    const res = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/unknown-svc/action",
      payload: { action: "start" },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("not found");
  });

  it("returns 400 for invalid action", async () => {
    mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);

    const res = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/motis/action",
      payload: { action: "explode" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Invalid administration body");
  });
});

describe("host changes while an update is open", () => {
  const openSentence = "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.";
  const unknownSentence =
    "The operations agent did not report whether an update is open; try again.";
  const backupInventory = {
    backups: [
      {
        backupId: "nightly",
        createdAt: "2026-08-25T00:00:00.000Z",
        serviceCount: 1,
        volumeCount: 1,
        totalBytes: 42,
      },
    ],
    nextCursor: null,
    warningCount: 0,
  };
  afterEach(() => {
    mockReadReleaseStatus.mockReset().mockResolvedValue(closedRelease);
    mockExecuteAndWait.mockReset().mockResolvedValue({ backups: [], ...BACKUP_STORE });
  });

  const requests: Array<[string, () => InjectOptions]> = [
    [
      "a service action",
      () => {
        mockRegistryGet.mockReturnValueOnce(MOCK_SERVICE_RUNNING);
        return { method: "POST", url: "/admin/services/motis/action", payload: { action: "stop" } };
      },
    ],
    [
      "a core service restart",
      () => {
        mockRegistryGet.mockReturnValueOnce({ ...MOCK_SERVICE_RUNNING, id: "api" });
        mockExecuteAndWait.mockResolvedValueOnce({
          services: [
            {
              serviceId: "api",
              actions: { restart: { available: true, workflow: "core-restart" } },
            },
          ],
        });
        return {
          method: "POST",
          url: "/admin/services/api/action",
          payload: { action: "restart" },
        };
      },
    ],
    [
      "a batch",
      () => {
        mockRegistryGet.mockReturnValue(MOCK_SERVICE_STOPPED);
        return {
          method: "POST",
          url: "/admin/services/bulk-action",
          payload: { action: "start", serviceIds: ["valhalla"] },
        };
      },
    ],
    [
      "a backup",
      () => ({ method: "POST", url: "/admin/services/backups", payload: { name: "nightly" } }),
    ],
    [
      "a backup deletion",
      () => {
        mockExecuteAndWait.mockResolvedValueOnce(backupInventory);
        return { method: "DELETE", url: "/admin/services/backups/nightly", payload: {} };
      },
    ],
  ];

  it.each(requests)("refuses %s with 409 and queues nothing", async (_name, request) => {
    mockReadReleaseStatus.mockResolvedValue({
      update: {
        updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
        from: { releaseId: "1.0.0" },
        to: { releaseId: "1.1.0" },
      },
      progress: null,
      open: true,
    });
    const options = request();
    const response = await app.inject({
      ...options,
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
    } as InjectOptions);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: openSentence });
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it.each(requests)(
    "refuses %s with 409 when the agent does not report whether an update is open",
    async (_name, request) => {
      mockReadReleaseStatus.mockResolvedValue({ unavailable: true });
      const options = request();
      const response = await app.inject({
        ...options,
        headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      } as InjectOptions);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: unknownSentence });
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    },
  );

  it("returns a recorded backup request on retry without asking whether an update is open", async () => {
    mockReadReleaseStatus.mockResolvedValue({ unavailable: true });
    mockLookupMaintenanceJob.mockResolvedValueOnce("job-recorded");
    const response = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/backups",
      payload: { name: "nightly" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, jobId: "job-recorded" });
    expect(mockLookupMaintenanceJob).toHaveBeenCalledWith(
      "backup.operation.run",
      { operation: "create", name: "nightly" },
      fakeSession.user.id,
      "route-retained-mutation-fixture-0001",
    );
    expect(mockReadReleaseStatus).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it("returns a recorded batch request on retry without asking whether an update is open", async () => {
    mockReadReleaseStatus.mockResolvedValue({ unavailable: true });
    mockLookupMaintenanceJob.mockResolvedValueOnce("job-recorded");
    const payload = { action: "start", serviceIds: ["valhalla"] };
    const response = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/bulk-action",
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, jobId: "job-recorded" });
    expect(mockLookupMaintenanceJob).toHaveBeenCalledWith(
      "service.batch.run",
      payload,
      fakeSession.user.id,
      "route-retained-mutation-fixture-0001",
    );
    expect(mockReadReleaseStatus).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /admin/services/selection", () => {
  it("returns service selection summary", async () => {
    mockGetServiceSelectionSummary.mockReturnValueOnce({
      ...serviceSelectionFixture,
      selectedRoots: ["motis"],
      effectiveIds: ["motis", "valhalla"],
    });

    const res = await app.inject({ method: "GET", url: "/admin/services/selection" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.selectedRoots).toContain("motis");
    expect(body.effectiveIds).toContain("valhalla");
  });
});

describe("POST /admin/services/check", () => {
  it("reads owned inventory, writes audit log, and returns statuses", async () => {
    mockRegistryList.mockReturnValueOnce([MOCK_SERVICE_RUNNING]);
    mockExecuteAndWait.mockResolvedValueOnce({
      services: [
        {
          serviceId: "motis",
          state: "running",
          actions: Object.fromEntries(
            SERVICE_ACTIONS.map((action) => [
              action,
              { available: false, execution: "direct", reason: "unavailable", workflow: null },
            ]),
          ),
        },
      ],
    });
    mockGetAdminSession.mockReturnValue(fakeSession);

    const res = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/check",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.statuses).toEqual([{ service: "motis", state: "running" }]);
    expect(body.checkedAt).toBeTruthy();
    // A second check within the shared reading's lifetime answers that reading's time.
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.parse(body.checkedAt) + 5_000);
    try {
      const again = await app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0002" },
        method: "POST",
        url: "/admin/services/check",
      });
      expect(again.json().checkedAt).toBe(body.checkedAt);
    } finally {
      later.mockRestore();
    }
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "service.health.check" }),
    );
  });
});

describe("service credentials", () => {
  const SECRET_SERVICE = {
    manifest: {
      id: "openconditions-ingest",
      name: "OpenConditions Ingest",
      version: "0.1.0",
      quality: "community",
      configSchema: {
        properties: {
          NY_511_API_KEY: {
            type: "string",
            title: "511NY API key",
            "x-openmapx-secret": true,
            "x-openmapx-setup": { url: "https://511ny.org/developers" },
          },
          RATE_LIMIT_MAX: { type: "number", default: 120 },
        },
      },
    },
    enabled: true,
    isBuiltIn: false,
  };

  function managedDawarichService(serviceId: string, key: string) {
    return {
      manifest: {
        id: serviceId,
        name: serviceId,
        version: "1.19.0",
        quality: "built-in",
        configSchema: {
          properties: {
            [key]: {
              type: "string",
              title: key,
              "x-openmapx-secret": true,
            },
          },
        },
      },
      enabled: true,
      isBuiltIn: true,
    };
  }

  // Reset the shared mocks' queues + implementations so leftover `…Once`
  // values from earlier describes can't leak in (the global afterEach only
  // clears call history, not queued implementations).
  beforeEach(() => {
    mockRegistryGet.mockReset().mockReturnValue(SECRET_SERVICE);
    mockListServiceSecrets.mockReset().mockResolvedValue([]);
    mockIsSecretsConfigured.mockReset().mockReturnValue(true);
    mockIsDockerAvailable.mockReset().mockResolvedValue(true);
    mockSetServiceSecret.mockReset().mockResolvedValue(undefined);
    mockDeleteServiceSecret.mockReset().mockResolvedValue(undefined);
    mockJobRunnerEnqueue.mockReset().mockResolvedValue("job-123");
    mockResolveServiceConfigWithSources.mockReset().mockResolvedValue({});
    mockValidateConfigBody.mockReset().mockReturnValue({ updates: {}, errors: [] });
    mockMergeServiceConfig.mockReset().mockResolvedValue(undefined);
  });

  describe("GET /admin/services/:id/config", () => {
    it("masks declared secrets while preserving the response shape", async () => {
      mockResolveServiceConfigWithSources.mockResolvedValueOnce({
        NY_511_API_KEY: { value: "placeholder-not-a-real-value", source: "env" },
        RATE_LIMIT_MAX: { value: 120, source: "default" },
      });

      const res = await app.inject({
        method: "GET",
        url: "/admin/services/openconditions-ingest/config",
        headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.resolvedConfig.NY_511_API_KEY).toEqual({ value: "***", source: "env" });
      expect(body.resolvedConfig.RATE_LIMIT_MAX.value).toBe(120);
      expect(res.payload).not.toContain("placeholder-not-a-real-value");
      expect(body.schema).toEqual(SECRET_SERVICE.manifest.configSchema);
      expect(body.envPrefix).toBe("SERVICE_ID");
    });
  });

  describe("POST /admin/services/:id/config", () => {
    it.each(["unknown", "committed", "not_committed"] as const)(
      "leaves failed configuration reconciliation to the retained producer (%s)",
      async (outcome) => {
        const error = new TrustedConfigurationApplyError({
          ...(outcome === "unknown"
            ? { outcome, reason: "transport_or_result" as const }
            : outcome === "committed"
              ? {
                  outcome,
                  revisionId: `cfg1_${"a".repeat(43)}`,
                  enabledServiceIds: [],
                  followUp: "failed" as const,
                  cleanupFailed: false,
                }
              : { outcome, reason: "failed" as const, cleanupFailed: false }),
          registryUpdateFailed: false,
        });
        vi.mocked(applyTrustedConfiguration).mockRejectedValueOnce(error);
        const res = await app.inject({
          method: "POST",
          url: "/admin/services/openconditions-ingest/config",
          headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
          payload: { config: {} },
        });
        expect(res.statusCode).toBe(500);
        expect(mockMergeServiceConfig).not.toHaveBeenCalled();
        expect(applyTrustedConfiguration).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "serviceConfig.apply",
            serviceId: "openconditions-ingest",
          }),
        );
      },
    );
    it("answers an apply the operator can fix with its reason without route-owned writes", async () => {
      const problem =
        "infra/docker/overrides/services/martin/config/martin.yaml can't be used: it is a symbolic link. Render refuses it rather than use the release's file in its place: make it a regular file of yours that only you may write, or delete it.";
      vi.mocked(applyTrustedConfiguration).mockRejectedValueOnce(
        new TrustedConfigurationApplyError({
          outcome: "not_committed",
          reason: "failed",
          cleanupFailed: false,
          registryUpdateFailed: false,
          problem,
        }),
      );
      const res = await app.inject({
        method: "POST",
        url: "/admin/services/openconditions-ingest/config",
        headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
        payload: { config: {} },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: problem });
      expect(mockMergeServiceConfig).not.toHaveBeenCalled();
    });
    it("persists only the route-validated update through the atomic writer", async () => {
      mockValidateConfigBody.mockReturnValueOnce({
        updates: { RATE_LIMIT_MAX: 240 },
        errors: [],
      });

      const res = await app.inject({
        method: "POST",
        url: "/admin/services/openconditions-ingest/config",
        headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
        payload: { config: { RATE_LIMIT_MAX: 240, UNKNOWN: "discarded" } },
      });

      expect(res.statusCode).toBe(200);
      expect(applyTrustedConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "serviceConfig.apply",
          overlay: expect.objectContaining({
            changes: [
              {
                kind: "service-config",
                serviceId: "openconditions-ingest",
                set: { RATE_LIMIT_MAX: 240 },
                unset: [],
              },
            ],
          }),
        }),
      );
      expect(mockMergeServiceConfig).not.toHaveBeenCalled();
      expect(mockDbSelect).not.toHaveBeenCalled();
    });
  });

  it("GET lists declared secret fields with vault/missing status + setup guide", async () => {
    mockResolveServiceConfigWithSources.mockResolvedValueOnce({
      NY_511_API_KEY: { value: "synthetic-configured-sentinel", source: "vault" },
    });
    mockListServiceSecrets.mockResolvedValue([
      { key: "NY_511_API_KEY", updatedAt: new Date("2026-06-26T10:00:00Z"), updatedBy: "u1" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/admin/services/openconditions-ingest/credentials",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    // Only the secret field is listed (not the non-secret RATE_LIMIT_MAX).
    expect(body.credentials).toEqual([
      {
        key: "NY_511_API_KEY",
        title: "511NY API key",
        setup: { url: "https://511ny.org/developers" },
        source: "vault",
        updatedAt: "2026-06-26T10:00:00.000Z",
        updatedBy: "u1",
      },
    ]);
    expect(body.secretsConfigured).toBe(true);
  });

  it("GET marks provisioning-owned Dawarich credentials as managed", async () => {
    mockRegistryGet.mockReturnValueOnce(
      managedDawarichService("dawarich-app", "OIDC_CLIENT_SECRET"),
    );

    const res = await app.inject({
      method: "GET",
      url: "/admin/services/dawarich-app/credentials",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().credentials).toEqual([
      expect.objectContaining({
        key: "OIDC_CLIENT_SECRET",
        managedBy: "dawarich-provisioning",
      }),
    ]);
  });

  it.each([
    ["dawarich-app", "DATABASE_PASSWORD"],
    ["dawarich-app", "SECRET_KEY_BASE"],
    ["dawarich-app", "OIDC_CLIENT_SECRET"],
    ["dawarich-sidekiq", "DATABASE_PASSWORD"],
    ["dawarich-sidekiq", "SECRET_KEY_BASE"],
    ["dawarich-sidekiq", "OIDC_CLIENT_SECRET"],
    ["dawarich-postgis", "POSTGRES_PASSWORD"],
  ])("rejects generic PUT/DELETE for managed %s:%s", async (serviceId, key) => {
    mockRegistryGet.mockReturnValue(managedDawarichService(serviceId, key));

    const [put, remove] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/admin/services/${serviceId}/credentials/${key}`,
        payload: { value: "must-not-be-written" },
      }),
      app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
        method: "DELETE",
        url: `/admin/services/${serviceId}/credentials/${key}`,
      }),
    ]);

    for (const response of [put, remove]) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        code: "DAWARICH_CREDENTIAL_MANAGED",
      });
      expect(response.json().error).toMatch(/Managed Dawarich setup/i);
    }
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
    expect(mockDeleteServiceSecret).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("rejects generic PUT/DELETE for a database credential the platform provisions", async () => {
    mockRegistryGet.mockReturnValue({
      manifest: {
        id: "demo",
        name: "demo",
        version: "1.0.0",
        quality: "community",
        container: { image: "ghcr.io/example/demo", tag: "1.0.0" },
        requests: {
          database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
        },
      },
      directory: "/community/demo",
      enabled: true,
      isBuiltIn: false,
      extension: { id: "demo-ext", approvedGrants: ["database-role:demo_writer"] },
    });

    const [put, remove] = await Promise.all([
      app.inject({
        method: "PUT",
        url: "/admin/services/demo/credentials/DATABASE_URL",
        payload: { value: "must-not-be-written" },
      }),
      app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0002" },
        method: "DELETE",
        url: "/admin/services/demo/credentials/DATABASE_URL",
      }),
    ]);

    for (const response of [put, remove]) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "MANAGED_BY_PLATFORM" });
    }
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  describe("a key an extension setting manages", () => {
    const ingest = {
      manifest: {
        id: "ingest",
        name: "ingest",
        version: "1.0.0",
        quality: "community",
        container: { image: "ghcr.io/example/ingest", tag: "1.0.0" },
        configSchema: {
          type: "object",
          properties: {
            OPENCONDITIONS_RELAY_TOKEN: { type: "string", "x-openmapx-secret": true },
            OPENCONDITIONS_INSTANCE_ID: { type: "string" },
          },
        },
      },
      directory: "/community/ingest",
      enabled: true,
      isBuiltIn: false,
      extension: { id: "demo-ext", approvedGrants: [] },
    };
    const refusal = {
      code: "MANAGED_BY_EXTENSION_SETTING",
      extensionId: "demo-ext",
      key: "relayToken",
    };
    beforeEach(() => {
      mockRegistryGet.mockReturnValue(ingest);
      mockManagedSettingFor.mockImplementation(async (component: string, key: string) =>
        component === "service:ingest" &&
        ["OPENCONDITIONS_RELAY_TOKEN", "OPENCONDITIONS_INSTANCE_ID"].includes(key)
          ? { extensionId: "demo-ext", key: "relayToken" }
          : null,
      );
    });
    afterEach(() => mockManagedSettingFor.mockResolvedValue(null));

    it.each(["PUT", "DELETE"] as const)(
      "rechecks ownership after %s validation",
      async (method) => {
        mockManagedSettingFor.mockResolvedValueOnce(null);
        const response = await app.inject({
          method,
          url: "/admin/services/ingest/credentials/OPENCONDITIONS_RELAY_TOKEN",
          headers: { "idempotency-key": "route-retained-mutation-fixture-0003" },
          ...(method === "PUT" ? { payload: { value: "private" } } : {}),
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual(refusal);
        expect(applyTrustedConfiguration).not.toHaveBeenCalled();
        expect(mockWriteAuditLog).not.toHaveBeenCalled();
      },
    );

    it("refuses to set or remove it as a credential", async () => {
      const [put, remove] = await Promise.all([
        app.inject({
          method: "PUT",
          url: "/admin/services/ingest/credentials/OPENCONDITIONS_RELAY_TOKEN",
          headers: { "idempotency-key": "route-retained-mutation-fixture-0003" },
          payload: { value: "must-not-be-written" },
        }),
        app.inject({
          method: "DELETE",
          url: "/admin/services/ingest/credentials/OPENCONDITIONS_RELAY_TOKEN",
          headers: { "idempotency-key": "route-retained-mutation-fixture-0004" },
        }),
      ]);
      for (const response of [put, remove]) {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual(refusal);
      }
      expect(applyTrustedConfiguration).not.toHaveBeenCalled();
      expect(mockWriteAuditLog).not.toHaveBeenCalled();
    });

    it("refuses to save it as service configuration", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/admin/services/ingest/config",
        headers: { "idempotency-key": "route-retained-mutation-fixture-0005" },
        payload: {
          config: {
            OPENCONDITIONS_LOG_LEVEL: "info",
            OPENCONDITIONS_INSTANCE_ID: "other.example.org",
          },
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual(refusal);
      expect(applyTrustedConfiguration).not.toHaveBeenCalled();
      // Every key of the body is looked up with one read.
      expect(mockManagedSettingsFor).toHaveBeenCalledTimes(1);
      expect(mockManagedSettingsFor).toHaveBeenCalledWith("service:ingest", [
        "OPENCONDITIONS_LOG_LEVEL",
        "OPENCONDITIONS_INSTANCE_ID",
      ]);
    });

    it("refuses a provider token a platform consumer holds", async () => {
      const key = coreServices.capabilitySecretKey("road-conditions-feed", "demo-ext");
      mockManagedCapabilityTokenFor.mockResolvedValueOnce({
        extensionId: "demo-ext",
        key: "operatorToken",
      });
      const managed = await app.inject({
        method: "PUT",
        url: `/admin/services/ingest/credentials/${key}`,
        headers: { "idempotency-key": "route-retained-mutation-fixture-0006" },
        payload: { value: "must-not-be-written" },
      });
      expect(managed.statusCode).toBe(409);
      expect(managed.json()).toEqual({
        code: "MANAGED_BY_EXTENSION_SETTING",
        extensionId: "demo-ext",
        key: "operatorToken",
      });
      const stray = await app.inject({
        method: "DELETE",
        url: `/admin/services/ingest/credentials/${"capability-".padEnd(43, "0")}`,
        headers: { "idempotency-key": "route-retained-mutation-fixture-0007" },
      });
      expect(stray.statusCode).toBe(409);
      expect(stray.json()).toMatchObject({ code: "MANAGED_BY_PLATFORM" });
      expect(applyTrustedConfiguration).not.toHaveBeenCalled();
    });
  });

  it("rejects concurrent generic writes without bypassing managed ownership", async () => {
    mockRegistryGet.mockImplementation((serviceId: string) =>
      managedDawarichService(serviceId, "DATABASE_PASSWORD"),
    );

    const responses = await Promise.all(
      ["dawarich-app", "dawarich-sidekiq"].map((serviceId) =>
        app.inject({
          method: "PUT",
          url: `/admin/services/${serviceId}/credentials/DATABASE_PASSWORD`,
          payload: { value: "same-but-unsafe" },
        }),
      ),
    );

    expect(responses.map((response) => response.statusCode)).toEqual([409, 409]);
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it.each(["PUT", "DELETE"] as const)(
    "blocks %s of a credential that would restart a disabled service",
    async (method) => {
      const disabled = {
        ...SECRET_SERVICE,
        manifest: { ...SECRET_SERVICE.manifest, container: {} },
        extension: { id: "maps" },
      };
      mockRegistryGet.mockReturnValue(disabled);
      mockRegistryList.mockReturnValueOnce([disabled]);
      extensionEnabled.mockResolvedValueOnce(false);
      const res = await app.inject({
        method,
        url: "/admin/services/openconditions-ingest/credentials/NY_511_API_KEY",
        headers: { "idempotency-key": "disabled-extension-request-0003" },
        ...(method === "PUT" ? { payload: { value: "secret-123" } } : {}),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/extension.*host/i);
      expect(applyTrustedConfiguration).not.toHaveBeenCalled();
    },
  );

  it("PUT stores the secret and enqueues an apply when Docker is available", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/admin/services/openconditions-ingest/credentials/NY_511_API_KEY",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { value: "secret-123" },
    });

    expect(res.statusCode).toBe(200);
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
    expect(applyTrustedConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "vault.apply",
        followUp: "service-apply",
        overlay: expect.objectContaining({
          changes: [
            {
              kind: "service-secret",
              serviceId: "openconditions-ingest",
              key: "NY_511_API_KEY",
              action: "set",
              value: "secret-123",
            },
          ],
        }),
      }),
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "service.credential.set" }),
    );
  });

  it("PUT delegates readiness checks to the retained producer during an outage", async () => {
    mockIsDockerAvailable.mockResolvedValue(false);

    const res = await app.inject({
      method: "PUT",
      url: "/admin/services/openconditions-ingest/credentials/NY_511_API_KEY",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { value: "secret-123" },
    });

    expect(res.json()).toEqual({ ok: true, jobId: "job-secret" });
    expect(applyTrustedConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "vault.apply" }),
    );
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it("PUT rejects a key that is not a declared secret field", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/admin/services/openconditions-ingest/credentials/RATE_LIMIT_MAX",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { value: "x" },
    });

    expect(res.statusCode).toBe(400);
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
  });

  it("PUT rejects a percent-encoded traversal key", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/admin/services/openconditions-ingest/credentials/..%2F..%2Fescaped",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { value: "x" },
    });

    expect(res.statusCode).toBe(400);
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
  });

  it("PUT rejects when the secret vault is not configured", async () => {
    mockIsSecretsConfigured.mockReturnValue(false);

    const res = await app.inject({
      method: "PUT",
      url: "/admin/services/openconditions-ingest/credentials/NY_511_API_KEY",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { value: "secret-123" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("Secret vault not configured: Synthetic secrets key reason");
    expect(mockSetServiceSecret).not.toHaveBeenCalled();
  });

  it("DELETE removes the secret and enqueues an apply", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/admin/services/openconditions-ingest/credentials/NY_511_API_KEY",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });

    expect(res.statusCode).toBe(200);
    expect(mockDeleteServiceSecret).not.toHaveBeenCalled();
    expect(applyTrustedConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "vault.apply",
        followUp: "service-apply",
        overlay: expect.objectContaining({
          changes: [
            {
              kind: "service-secret",
              serviceId: "openconditions-ingest",
              key: "NY_511_API_KEY",
              action: "delete",
            },
          ],
        }),
      }),
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "service.credential.delete" }),
    );
  });

  it("DELETE rejects a percent-encoded traversal key", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/admin/services/openconditions-ingest/credentials/..%2F..%2Fescaped",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });

    expect(res.statusCode).toBe(400);
    expect(mockDeleteServiceSecret).not.toHaveBeenCalled();
  });

  it("DELETE rejects a key that is neither declared nor stored", async () => {
    mockListServiceSecrets.mockResolvedValue([]);

    const res = await app.inject({
      method: "DELETE",
      url: "/admin/services/openconditions-ingest/credentials/RATE_LIMIT_MAX",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });

    expect(res.statusCode).toBe(400);
    expect(mockDeleteServiceSecret).not.toHaveBeenCalled();
  });

  it("DELETE still removes a stored key the manifest no longer declares", async () => {
    mockListServiceSecrets.mockResolvedValue([
      { key: "LEGACY_KEY", updatedAt: new Date(), updatedBy: "u1" },
    ]);

    const res = await app.inject({
      method: "DELETE",
      url: "/admin/services/openconditions-ingest/credentials/LEGACY_KEY",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
    });

    expect(res.statusCode).toBe(200);
    expect(mockDeleteServiceSecret).not.toHaveBeenCalled();
    expect(applyTrustedConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        overlay: expect.objectContaining({
          changes: [
            {
              kind: "service-secret",
              serviceId: "openconditions-ingest",
              key: "LEGACY_KEY",
              action: "delete",
            },
          ],
        }),
      }),
    );
  });
});

describe("host service deployment", () => {
  const headers = { "idempotency-key": "host-only-deployment-proof-0001" };
  it("does not register a selection write for a signed-in administrator", async () => {
    const route = { method: "PUT", url: "/admin/services/selection" } as const;
    const response = await app.inject({ ...route, headers, payload: { selectedRoots: ["motis"] } });
    expect(app.hasRoute(route)).toBe(false);
    expect(response.statusCode).toBe(404);
    expect(applyTrustedConfiguration).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    { action: "update", serviceIds: ["valhalla"] },
    { action: "update", serviceIds: ["data-manager"], noDeps: true },
    { action: "update", presetIds: ["routing"] },
    { action: "start", serviceIds: ["motis"], noDeps: true },
  ])("rejects deployment fields before looking up or recording a bulk job %j", async (payload) => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/services/bulk-action",
      headers,
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(mockLookupMaintenanceJob).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockExecuteAndWait).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });
});

describe("resource reset transport", () => {
  it("uses the original sealed producer's unset for an explicitly cleared built-in resource", async () => {
    mockRegistryGet.mockReturnValue({
      isBuiltIn: true,
      enabled: true,
      manifest: {
        id: "redis",
        configSchema: {
          type: "object",
          properties: { OPENMAPX_MEMORY_MIB: { type: "integer", minimum: 16, maximum: 1048576 } },
        },
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/admin/services/redis/config",
      headers: { "idempotency-key": "018f7b8a-3c7a-7b91-a9b0-9d6dd0f51ab1" },
      payload: { config: { OPENMAPX_MEMORY_MIB: null } },
    });
    expect(response.statusCode).toBe(200);
    expect(applyTrustedConfiguration).toHaveBeenLastCalledWith(
      expect.objectContaining({
        overlay: expect.objectContaining({
          changes: [
            { kind: "service-config", serviceId: "redis", set: {}, unset: ["OPENMAPX_MEMORY_MIB"] },
          ],
        }),
      }),
    );
  });
});

describe("service presets and option boundaries", () => {
  it("reports exact roots, effective dependencies and missing preset members", async () => {
    mockRegistryList.mockReturnValueOnce([
      {
        ...MOCK_SERVICE_RUNNING,
        manifest: {
          ...MOCK_SERVICE_RUNNING.manifest,
          container: {
            ...MOCK_SERVICE_RUNNING.manifest.container,
            dependsOn: [{ service: "postgis", condition: "service_started" }],
          },
        },
      },
      { ...MOCK_SERVICE_STOPPED, manifest: { ...MOCK_SERVICE_STOPPED.manifest, id: "postgis" } },
    ]);
    const result = await app.inject({ url: "/admin/services/presets" });
    expect(result.statusCode).toBe(200);
    expect(result.json().presets.find((preset: { id: string }) => preset.id === "transit")).toEqual(
      {
        id: "transit",
        rootIds: ["motis", "motis-feed-proxy", "otp"],
        effectiveIds: ["motis", "postgis"],
        missingIds: ["motis-feed-proxy", "otp"],
      },
    );
  });
  it("expands and deduplicates preset roots server-side for a restart", async () => {
    mockRegistryGet.mockImplementation((id: string) =>
      ["osrm", "valhalla"].includes(id) ? MOCK_SERVICE_STOPPED : null,
    );
    const result = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/bulk-action",
      payload: { action: "restart", serviceIds: ["osrm"], presetIds: ["routing"] },
    });
    expect(result.statusCode).toBe(200);
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "service.batch.run",
      expect.objectContaining({ action: "restart", serviceIds: ["osrm", "valhalla"] }),
      expect.any(String),
      expect.any(String),
      expect.any(Object),
    );
  });
  it.each(["unknown", "__proto__"])("rejects unknown preset %s before enqueue", async (id) => {
    const result = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/bulk-action",
      payload: { action: "start", presetIds: [id] },
    });
    expect(result.statusCode).toBe(400);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });
  it.each(["start", "stop", "restart", "update"])(
    "rejects continueOnError before queuing %s",
    async (action) => {
      mockRegistryGet.mockReturnValue(MOCK_SERVICE_STOPPED);
      const response = await app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
        method: "POST",
        url: "/admin/services/bulk-action",
        payload: { action, serviceIds: ["osrm"], continueOnError: true },
      });
      expect(response.statusCode).toBe(400);
      expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    },
  );
  it("rejects the retired MOTIS import option before enqueue", async () => {
    mockRegistryGet.mockReturnValue(MOCK_SERVICE_STOPPED);
    const result = await app.inject({
      headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
      method: "POST",
      url: "/admin/services/bulk-action",
      payload: { action: "build", serviceIds: ["valhalla"], motisImport: true },
    });
    expect(result.statusCode).toBe(400);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });
});

it.each([
  "lines=0",
  "lines=1001",
  "lines=-1",
  "lines=1.5",
  "follow=maybe",
  "maxDurationSeconds=0",
  "maxDurationSeconds=901",
  "extra=true",
])("rejects malformed log query %s before stream admission", async (query) => {
  mockRegistryGet.mockReturnValue(MOCK_SERVICE_RUNNING);
  const result = await app.inject({
    url: `/admin/services/motis/logs?${query}`,
    headers: { "idempotency-key": "log-query-check-001" },
  });
  expect(result.statusCode).toBe(400);
  expect(mockDockerComposeLogs).not.toHaveBeenCalled();
});
it("forwards exact snapshot and duration options through the registered log route", async () => {
  mockRegistryGet.mockReturnValue(MOCK_SERVICE_RUNNING);
  const result = await app.inject({
    url: "/admin/services/motis/logs?lines=500&follow=false&maxDurationSeconds=30",
    headers: { "idempotency-key": "log-query-snapshot-001" },
  });
  expect(result.statusCode).toBe(200);
  expect(mockDockerComposeLogs).toHaveBeenCalledWith(
    "motis",
    expect.anything(),
    expect.objectContaining({
      tail: 500,
      follow: false,
      maxDurationSeconds: 30,
      operationKey: expect.any(String),
    }),
  );
});

vi.mock("../../services/retained-maintenance-job", async (actual) => ({
  ...(await actual<typeof import("../../services/retained-maintenance-job")>()),
  lookupMaintenanceJob: (...args: unknown[]) => mockLookupMaintenanceJob(...args),
}));
