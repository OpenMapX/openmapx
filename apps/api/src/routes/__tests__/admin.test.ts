import type { AttentionItem } from "@openmapx/core/api-contracts";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listAttention } from "../../services/attention";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";

const {
  session: fakeSession,
  requireAdmin: mockRequireAdmin,
  writeAuditLog: mockWriteAuditLog,
} = installAdminRouteMocks();

// Job runner
const mockJobRunnerEnqueue = vi.fn().mockResolvedValue("job-main-123");
const mockJobRunnerCancel = vi.fn().mockResolvedValue(true);
// Controlled application-broker boundary, never host or durable completion proof.
const mockImmediateSettings = vi.fn(
  async (intent: {
    integrationId: string;
  }): Promise<import("../../services/integration-settings-result").IntegrationSettingsResult> => ({
    outcome: "applied",
    application: {
      operationId: "settings-route-fixture",
      integrationId: intent.integrationId,
      desiredRevision: "a".repeat(64),
      database: "retained",
      runtime: "applied",
      runtimeGenerationId: "11111111-1111-4111-8111-111111111111",
    },
    reload: { message: "Integrations reloaded", reloaded: 1, enabled: 1 },
  }),
);
vi.mock("../../services/job-runner.js", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
    requestCancellation: (...args: unknown[]) => mockJobRunnerCancel(...args),
    applyImmediateIntegrationSettings: (intent: { integrationId: string }) =>
      mockImmediateSettings(intent),
  },
}));

vi.mock("../../services/trusted-config-operations.js", () => ({
  integrationSchemas: () => new Map([["geocoding-maptiler", {}]]),
  applyTrustedConfigurationWithEvidence: async () => ({
    outcome: {
      outcome: "committed",
      revisionId: `cfg1_${"a".repeat(43)}`,
      enabledServiceIds: [],
      followUp: "complete",
      cleanupFailed: false,
      registryUpdateFailed: false,
    },
  }),
  applyTrustedConfiguration: vi.fn().mockResolvedValue({
    revisionId: "revision_1",
  }),
}));

const mockListActivityJobs = vi.fn().mockResolvedValue({ jobs: [], total: 0 });
const mockGetActivityJob = vi.fn().mockResolvedValue(null);
vi.mock("../../services/activity-jobs.js", () => ({
  listActivityJobs: (...args: unknown[]) => mockListActivityJobs(...args),
  getActivityJob: (...args: unknown[]) => mockGetActivityJob(...args),
  cancelDataManagerActivityJob: vi.fn().mockResolvedValue(false),
}));

// DB — multiple tables used across admin.ts
const mockDbSelect = vi.fn();
const mockDbInsert = vi.fn();
const mockDbDelete = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));

function makeSelectChain(resolveWith: unknown[] = []) {
  const chain: Record<string, unknown> = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    offset: vi.fn().mockReturnThis(),
    // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; stub must mirror that.
    then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve(resolveWith).then(onFulfilled, onRejected);
    },
  };
  return chain;
}

const insertChain = {
  values: vi.fn().mockReturnThis(),
  onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
};

mockDbSelect.mockImplementation(() => makeSelectChain());
mockDbInsert.mockReturnValue(insertChain);

vi.mock("../../db/index.js", () => ({
  db: {
    delete: () => mockDbDelete(),
    select: (...args: unknown[]) => mockDbSelect(...args),
    insert: (...args: unknown[]) => mockDbInsert(...args),
  },
}));

// Integration host
const MOCK_INTEGRATION = {
  id: "geocoding-maptiler",
  enabled: true,
  isBuiltIn: true,
  loadState: "loaded",
  directory: "/integrations/geocoding-maptiler",
  manifest: {
    id: "geocoding-maptiler",
    name: "MapTiler Geocoding",
    description: "Geocoding via MapTiler",
    version: "1.0.0",
    author: "OpenMapX",
    licensing: licensingFromDeclaration("AGPL-3.0", undefined),

    domains: ["geocoding"],
    quality: "built-in",

    dependencies: [],
    requires: [],

    configSchema: undefined,
  },
  strings: { en: { name: "MapTiler Geocoding" } },
};

const mockGetAllIntegrations = vi.fn().mockReturnValue([MOCK_INTEGRATION]);
const mockGetIntegration = vi.fn().mockReturnValue(MOCK_INTEGRATION);
const mockReloadIntegrations = vi
  .fn()
  .mockResolvedValue({ message: "Integrations reloaded", reloaded: 1, enabled: 1 });
const mockResolveConfigWithSources = vi.fn().mockResolvedValue({});

const mockIntegrationConfigRefusal = vi.fn(
  async (..._args: unknown[]): Promise<string | null> => null,
);
vi.mock("../../integration-host.js", () => ({
  integrationConfigRefusal: (...args: unknown[]) => mockIntegrationConfigRefusal(...args),
  getAllIntegrations: (...args: unknown[]) => mockGetAllIntegrations(...args),
  getIntegration: (...args: unknown[]) => mockGetIntegration(...args),
  reloadIntegrations: (...args: unknown[]) => mockReloadIntegrations(...args),
  resolveConfigWithSources: (...args: unknown[]) => mockResolveConfigWithSources(...args),
  inspectIntegrationRuntime: () => null,
}));

// Health services
const mockGetCachedHealthStatus = vi.fn().mockReturnValue(null);
const mockExecuteIntegrationHealthCheck = vi.fn().mockResolvedValue([]);
const mockExecuteAllIntegrationHealthChecks = vi.fn().mockResolvedValue([]);

vi.mock("../../services/integration-health.js", () => ({
  isIntegrationProbed: (integration: { manifest: { healthCheck?: unknown } }) =>
    !!integration.manifest.healthCheck,
  getCachedHealthStatus: (...args: unknown[]) => mockGetCachedHealthStatus(...args),
  executeIntegrationHealthCheck: (...args: unknown[]) => mockExecuteIntegrationHealthCheck(...args),
  executeAllIntegrationHealthChecks: (...args: unknown[]) =>
    mockExecuteAllIntegrationHealthChecks(...args),
}));

// Secrets
const mockIsSecretsConfigured = vi.fn().mockReturnValue(true);
const mockListAllSecrets = vi.fn().mockResolvedValue([]);
const mockStoredSecretRows = vi.fn().mockResolvedValue([]);

vi.mock("../../services/secrets.js", () => ({
  isSecretsConfigured: (...args: unknown[]) => mockIsSecretsConfigured(...args),
  secretsKeyProblem: () => (mockIsSecretsConfigured() ? null : "Synthetic secrets key reason"),
  listAllSecrets: (...args: unknown[]) => mockListAllSecrets(...args),
}));

// Route-only captured-read collaborator. Real credential projection and scope
// validation execute; PostgreSQL capture and file reads belong to their owned suites.
vi.mock("../../services/administrative-configuration-writer-owner", async () => {
  const {
    openAdministrativeConfigurationRead,
    closeAdministrativeConfigurationRead,
    withAdministrativeConfigurationReadScope,
  } = await import("../../services/administrative-configuration-context");
  return {
    withAdministrativeConfigurationRead: async (
      _options: unknown,
      run: (read: unknown) => Promise<unknown>,
    ) => {
      const integrations = mockGetAllIntegrations();
      const resolved = await mockResolveConfigWithSources();
      const secrets = await mockStoredSecretRows();
      const read = openAdministrativeConfigurationRead({
        services: [],
        integrations: integrations as never,
        env: {},
        integrationRows: [],
        integrationSecretRows: secrets.map((row: Record<string, unknown>) => ({
          ...row,
          integrationId: "geocoding-maptiler",
        })) as never,
        integrationReloadSnapshot: Object.fromEntries(
          integrations.map((i: typeof MOCK_INTEGRATION) => [i.id, resolved]),
        ),
      });
      try {
        return await withAdministrativeConfigurationReadScope(read, () => run(read));
      } finally {
        closeAdministrativeConfigurationRead(read);
      }
    },
  };
});
let mockInventoryAcquisition: { state: "available" | "unavailable"; reason: string | null } = {
  state: "available",
  reason: null,
};
let mockInventoryServices: Array<{ id: string; status: string; health: string }> = [];
vi.mock("../../services/service-inventory", () => ({
  readServiceInventory: async () => ({
    acquisition: mockInventoryAcquisition,
    services: mockInventoryServices,
    capabilityInventory: { recognized: [], unrecognized: [] },
    summary: {
      running: mockInventoryServices.filter((s) => s.status === "running").length,
      stopped: 0,
      unknown: 0,
      total: mockInventoryServices.length,
    },
  }),
}));

// validate-config-body
const mockGetSecretFields = vi.fn().mockReturnValue([]);
vi.mock("../../utils/validate-config-body.js", () => ({
  validateConfigBody: vi.fn().mockReturnValue({ updates: {}, errors: [] }),
  getSecretFields: (...args: unknown[]) => mockGetSecretFields(...args),
}));

vi.mock("../../services/attention.js", () => ({ listAttention: vi.fn(async () => []) }));

let app: FastifyInstance;

beforeAll(async () => {
  const { adminRoute } = await import("../admin.js");
  const { adminActivityRoute } = await import("../admin-activity.js");
  app = await createAdminTestApp(async (child) => {
    await child.register(adminRoute);
    await child.register(adminActivityRoute);
  });
});

afterAll(() => app?.close());
afterEach(() => {
  vi.clearAllMocks();
  mockDbSelect.mockReset().mockImplementation(() => makeSelectChain());
  mockGetCachedHealthStatus.mockReset().mockReturnValue(null);
  mockInventoryAcquisition = { state: "available", reason: null };
  mockInventoryServices = [];
  vi.unstubAllEnvs();
});

function storedItem(key: string, severity: AttentionItem["severity"]): AttentionItem {
  return {
    key,
    severity,
    source: "operations",
    title: `Synthetic ${key}`,
    detail: null,
    action: null,
    clearance: "acknowledge",
    acknowledgedAt: null,
    raisedAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  };
}

describe("GET /admin/overview", () => {
  it("returns stored items only and derives health from them", async () => {
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api,data-manager");
    vi.mocked(listAttention).mockResolvedValueOnce([
      storedItem("service-unhealthy:api", "critical"),
      storedItem("job-failed:application:x", "warning"),
    ]);
    // No computed item any more: a restarting container is the sweep's to judge.
    mockInventoryServices = [{ id: "valhalla", status: "restarting", health: "unknown" }];

    const body = (await app.inject({ method: "GET", url: "/admin/overview" })).json();

    expect(body.attention.map((item: AttentionItem) => item.key)).toEqual([
      "service-unhealthy:api",
      "job-failed:application:x",
    ]);
    expect(body.systemHealth).toEqual({ status: "down", unhealthyCount: 2 });
    expect(body.services.unhealthy).toBe(1);
  });

  it("passes every stored item through unchanged, the update and backup items included", async () => {
    const items = [
      {
        ...storedItem("platform-update-failed", "critical"),
        source: "updates",
        detail: "Release 2 could not start",
        action: { label: "Open updates", href: "/admin/system/updates" },
      },
      { ...storedItem("backup-stale", "warning"), source: "backups", clearance: "condition" },
      {
        ...storedItem("extensions.revoked:demo", "warning"),
        source: "extensions",
        clearance: "condition",
        acknowledgedAt: "2026-11-25T01:00:00.000Z",
      },
      { ...storedItem("integration-unhealthy:demo", "info"), clearance: "condition" },
    ] satisfies AttentionItem[];
    vi.mocked(listAttention).mockResolvedValueOnce(items);

    const body = (await app.inject({ method: "GET", url: "/admin/overview" })).json();

    expect(body.attention).toEqual(items);
    // The acknowledged condition item still counts; the information item does not.
    expect(body.systemHealth).toEqual({ status: "down", unhealthyCount: 3 });
  });

  it("returns system health overview with integration stats", async () => {
    // DB queries in overview: user count, banned count, active sessions, and
    // recent audit. The default chains resolve to [] and the handler uses
    // `?? 0` fallbacks; activity jobs use the service mock above.
    const res = await app.inject({ method: "GET", url: "/admin/overview" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.systemHealth).toBeDefined();
    expect(body.systemHealth.status).toBe("pass");
    expect(body.users).toMatchObject({ total: 0, activeSessions: 0, banned: 0 });
    expect(body.integrations).toMatchObject({ total: 1, enabled: 1 });
  });

  it("includes data-manager jobs and leaves their failures to the stored items", async () => {
    mockListActivityJobs.mockResolvedValueOnce({
      total: 1,
      jobs: [
        {
          source: "data-manager",
          id: "0193e4a0-0000-7000-8001-000000000002",
          type: "transit-sync",
          payload: {},
          progress: null,
          createdBy: null,
          actorLabel: "System",
          actor: null,
          createdAt: new Date("2026-10-20T00:00:00Z"),
          startedAt: null,
          finishedAt: null,
          cancelable: false,
          status: "failed",
          error: null,
        },
      ],
    });

    const res = await app.inject({ method: "GET", url: "/admin/overview" });

    expect(res.statusCode).toBe(200);
    expect(res.json().activeJobs).toEqual([
      expect.objectContaining({
        source: "data-manager",
        id: "0193e4a0-0000-7000-8001-000000000002",
      }),
    ]);
    expect(res.json().attention).toEqual([]);
    expect(res.json().systemHealth).toEqual({ status: "pass", unhealthyCount: 0 });
  });

  it("counts unhealthy services from the open service-unhealthy items, not the inventory", async () => {
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api,data-manager");
    mockInventoryServices = [
      { id: "crashing", status: "restarting", health: "unknown" },
      { id: "failing", status: "running", health: "unhealthy" },
      { id: "fine", status: "running", health: "healthy" },
    ];
    vi.mocked(listAttention).mockResolvedValueOnce([
      {
        ...storedItem("service-unhealthy:fine", "warning"),
        clearance: "condition",
        acknowledgedAt: "2026-11-25T01:00:00.000Z",
      },
      storedItem("service-stopped:demo", "info"),
    ]);

    const body = (await app.inject({ method: "GET", url: "/admin/overview" })).json();

    expect(body.services).toMatchObject({ running: 2, unhealthy: 1 });
    expect(body.attention.map((item: AttentionItem) => item.key)).toEqual([
      "service-unhealthy:fine",
      "service-stopped:demo",
    ]);
    expect(body.systemHealth).toEqual({ status: "degraded", unhealthyCount: 1 });
  });

  it("adds no item for an unavailable inventory or a failing health check", async () => {
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api,data-manager");
    mockInventoryAcquisition = { state: "unavailable", reason: "ops_unavailable" };
    mockGetAllIntegrations.mockReturnValueOnce([
      { ...MOCK_INTEGRATION, manifest: { ...MOCK_INTEGRATION.manifest, healthCheck: {} } },
    ]);
    mockGetCachedHealthStatus.mockReturnValue({ status: "down", error: "Synthetic failure" });

    const res = await app.inject({ method: "GET", url: "/admin/overview" });

    expect(res.statusCode).toBe(200);
    expect(res.json().attention).toEqual([]);
    expect(res.json().systemHealth).toEqual({ status: "pass", unhealthyCount: 0 });
    expect(res.json().integrations).toMatchObject({ unhealthy: 1 });
  });

  it("keeps the overview alive when a stored action does not match the contract", async () => {
    const stored = (key: string, action: unknown) => ({
      key,
      severity: "warning",
      source: "operations",
      title: `Synthetic ${key}`,
      detail: null,
      action,
      clearance: "condition",
      acknowledgedAt: null,
      raisedAt: new Date("2026-11-25T00:00:00.000Z"),
      updatedAt: new Date("2026-11-25T00:00:00.000Z"),
      occurrenceRef: null,
    });
    const rows = [
      stored("later-release", {
        label: "Open services",
        href: "/admin/system/services",
        icon: "server",
      }),
      stored("outbound", { label: "Open", href: "https://example.test/" }),
      stored("no-label", { href: "/admin" }),
      stored("not-an-object", "/admin"),
      { ...stored("none", null), code: "service-unhealthy", params: { serviceId: "demo" } },
    ];
    const database = {
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => rows }) }) }),
    };
    const actual = await vi.importActual<typeof import("../../services/attention")>(
      "../../services/attention",
    );
    vi.mocked(listAttention).mockImplementationOnce(() =>
      actual.listAttention(database as unknown as Parameters<typeof actual.listAttention>[0]),
    );

    const res = await app.inject({ method: "GET", url: "/admin/overview" });

    expect(res.statusCode).toBe(200);
    expect(res.json().attention.at(-1)).toMatchObject({
      code: "service-unhealthy",
      params: { serviceId: "demo" },
    });
    expect(
      Object.fromEntries(
        res.json().attention.map((item: AttentionItem) => [item.key, item.action]),
      ),
    ).toEqual({
      "later-release": { label: "Open services", href: "/admin/system/services" },
      outbound: null,
      "no-label": null,
      "not-an-object": null,
      none: null,
    });
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockRequireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );

    const res = await app.inject({ method: "GET", url: "/admin/overview" });

    expect(res.statusCode).toBe(401);
  });
});

describe("GET /admin/integrations", () => {
  it("returns integration list with enabled, configured, and health fields", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/integrations" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      id: "geocoding-maptiler",
      enabled: true,
      configured: true,
      hasHealthCheck: false,
    });
  });
});

describe("GET /admin/integrations/:id", () => {
  it("returns integration detail for known id", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/integrations/geocoding-maptiler" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe("geocoding-maptiler");
    expect(body.credentialStatus).toBeDefined();
  });

  it("masks declared secrets while preserving their source", async () => {
    mockGetSecretFields.mockReturnValue([{ key: "clientId", title: "Client ID" }]);
    mockResolveConfigWithSources.mockResolvedValueOnce({
      clientId: { value: "placeholder-not-a-real-value", source: "vault" },
      timeout: { value: 30, source: "default" },
    });

    try {
      const res = await app.inject({
        method: "GET",
        url: "/admin/integrations/geocoding-maptiler",
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.resolvedConfig.clientId).toEqual({ value: "***", source: "vault" });
      expect(body.resolvedConfig.timeout.value).toBe(30);
    } finally {
      mockGetSecretFields.mockReturnValue([]);
    }
  });

  it("does not include a declared secret's raw value in the response payload", async () => {
    mockGetSecretFields.mockReturnValue([{ key: "clientId", title: "Client ID" }]);
    mockResolveConfigWithSources.mockResolvedValueOnce({
      clientId: { value: "placeholder-not-a-real-value", source: "vault" },
    });

    try {
      const res = await app.inject({
        method: "GET",
        url: "/admin/integrations/geocoding-maptiler",
      });

      expect(res.statusCode).toBe(200);
      expect(res.payload).not.toContain("placeholder-not-a-real-value");
    } finally {
      mockGetSecretFields.mockReturnValue([]);
    }
  });

  it("returns 404 for unknown integration id", async () => {
    mockGetIntegration.mockReturnValueOnce(null);

    const res = await app.inject({ method: "GET", url: "/admin/integrations/unknown-integration" });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("Integration not found");
  });
});

describe("POST /admin/integrations/health/run", () => {
  it("runs a fresh health sweep for enabled integrations", async () => {
    mockExecuteAllIntegrationHealthChecks.mockResolvedValueOnce([
      {
        id: "geocoding-maptiler",
        name: "Fixture",
        category: "integration",
        url: "https://fixture.invalid",
        status: "up",
      },
    ]);

    const res = await app.inject({ method: "POST", url: "/admin/integrations/health/run" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ count: 1, results: [{ id: "geocoding-maptiler" }] });
    expect(mockExecuteAllIntegrationHealthChecks).toHaveBeenCalledWith([MOCK_INTEGRATION]);
  });
});

describe("POST /admin/integrations/:id/enable", () => {
  it.each([
    ["not_applied", "These settings were not applied."],
    ["saved", "The settings were saved, but the integrations could not be reloaded"],
  ] as const)("answers 409 without an audit entry when the change is %s", async (outcome, text) => {
    mockImmediateSettings.mockResolvedValueOnce(
      outcome === "not_applied"
        ? { outcome }
        : {
            outcome,
            application: {
              operationId: "settings-route-fixture",
              integrationId: "geocoding-maptiler",
              desiredRevision: "a".repeat(64),
              database: "retained",
              runtime: "failed",
              runtimeGenerationId: null,
              reason: "reload_failed",
            },
          },
    );
    const res = await app.inject({
      method: "POST",
      url: "/admin/integrations/geocoding-maptiler/enable",
      headers: { "idempotency-key": "admin-route-enable-fixture-0001" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain(text);
    expect(mockImmediateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "config",
        integrationId: "geocoding-maptiler",
        set: { enabled: true },
        actorId: fakeSession.user.id,
      }),
    );
    expect(mockWriteAuditLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "integration.enable" }),
    );
    expect(mockReloadIntegrations).not.toHaveBeenCalled();
  });
  it("passes the audit context to the settings writer and returns the reload result", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/integrations/geocoding-maptiler/enable",
      headers: { "idempotency-key": "admin-route-enable-fixture-0001" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(mockImmediateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ ip: "127.0.0.1" }),
        integrationId: "geocoding-maptiler",
        actorId: fakeSession.user.id,
        set: { enabled: true },
      }),
    );
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
    expect(res.json()).toMatchObject({ reloaded: 1, enabled: 1 });
    expect(mockReloadIntegrations).not.toHaveBeenCalled();
  });

  it("returns 404 for unknown integration", async () => {
    mockGetIntegration.mockReturnValueOnce(null);

    const res = await app.inject({
      method: "POST",
      url: "/admin/integrations/no-such-integration/enable",
      headers: { "idempotency-key": "admin-route-missing-fixture-0001" },
    });

    expect(res.statusCode).toBe(404);
  });
});

describe("GET /admin/jobs", () => {
  it("returns jobs list with total count", async () => {
    mockListActivityJobs.mockResolvedValueOnce({ jobs: [], total: 3 });

    const res = await app.inject({ method: "GET", url: "/admin/jobs?status=active&limit=25" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.jobs).toBeDefined();
    expect(body.total).toBe(3);
    expect(mockListActivityJobs).toHaveBeenCalledWith({ filter: "active", limit: 25, offset: 0 });
  });

  it("rejects an unknown status group", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/jobs?status=running" });

    expect(res.statusCode).toBe(400);
    expect(mockListActivityJobs).not.toHaveBeenCalled();
  });
});

describe("GET /admin/jobs/:id", () => {
  it("loads a source-aware data-manager job detail", async () => {
    mockGetActivityJob.mockResolvedValueOnce({
      source: "data-manager",
      id: "0193e4a0-0000-7000-8001-000000000002",
      type: "download",
      status: "running",
      payload: null,
      result: null,
      error: null,
      progress: null,
      createdBy: null,
      actorLabel: "System",
      cancelable: false,
      createdAt: new Date("2026-10-19T10:00:00Z"),
      startedAt: null,
      finishedAt: null,
      stages: [],
      logs: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000002?source=data-manager",
    });

    expect(res.statusCode).toBe(200);
    expect(mockGetActivityJob).toHaveBeenCalledWith(
      "0193e4a0-0000-7000-8001-000000000002",
      "data-manager",
    );
  });

  it("rejects an unknown job source", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000002?source=other",
    });

    expect(res.statusCode).toBe(400);
    expect(mockGetActivityJob).not.toHaveBeenCalled();
  });
});

describe("POST /admin/jobs/:id/cancel", () => {
  it("cancels a job and writes audit log", async () => {
    mockJobRunnerCancel.mockResolvedValueOnce(true);

    const res = await app.inject({
      method: "POST",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000003/cancel",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(mockJobRunnerCancel).toHaveBeenCalledWith("0193e4a0-0000-7000-8001-000000000003");
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "job.cancel",
        targetId: "0193e4a0-0000-7000-8001-000000000003",
      }),
    );
  });

  it("returns 400 when job cannot be canceled", async () => {
    mockJobRunnerCancel.mockResolvedValueOnce(false);

    const res = await app.inject({
      method: "POST",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000004/cancel",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("cannot be canceled");
  });

  it("does not offer application cancellation for data-manager jobs", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000002/cancel?source=data-manager",
    });

    expect(res.statusCode).toBe(400);
    expect(mockJobRunnerCancel).not.toHaveBeenCalled();
  });

  it("rejects cancellation for an unknown job source", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/jobs/0193e4a0-0000-7000-8001-000000000003/cancel?source=other",
    });

    expect(res.statusCode).toBe(400);
    expect(mockJobRunnerCancel).not.toHaveBeenCalled();
  });
});

describe("GET /admin/audit", () => {
  it("serializes every audit field the log view reads, with the resolved actor", async () => {
    const row = {
      id: "evt-1",
      actorId: "user-1",
      targetId: "user-99",
      targetType: "user",
      action: "user.ban",
      details: { reason: "spam" },
      ipAddress: "127.0.0.1",
      userAgent: "test-agent",
      createdAt: new Date("2026-06-17T12:00:00.000Z"),
    };
    // Entries as the table returns them, their count, then the actor lookup.
    // The target account column stays out of the strict response, and the
    // acting account's column is `actorId` in it.
    const { actorId, ...stored } = row;
    mockDbSelect
      .mockImplementationOnce(() =>
        makeSelectChain([{ ...stored, actorUserId: actorId, targetUserId: "user-99" }]),
      )
      .mockImplementationOnce(() => makeSelectChain([{ total: 7 }]))
      .mockImplementationOnce(() =>
        makeSelectChain([{ id: "user-1", name: "Ada", email: "ada@example.test" }]),
      );

    const res = await app.inject({ method: "GET", url: "/admin/audit?limit=10&offset=0" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      entries: [
        {
          ...row,
          createdAt: "2026-06-17T12:00:00.000Z",
          actor: { id: "user-1", name: "Ada", email: "ada@example.test" },
        },
      ],
      total: 7,
    });
  });

  it("rejects a non-numeric page size before querying", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/audit?limit=all" });

    expect(res.statusCode).toBe(400);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it.each(["/admin/audit?limit=all", "/admin/audit/export?format=xml"])(
    "answers an unauthenticated %s with 401 before validating its query",
    async (url) => {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(400);
      mockRequireAdmin.mockRejectedValueOnce(
        Object.assign(new Error("Authentication required"), { statusCode: 401 }),
      );

      const res = await app.inject({ method: "GET", url });

      expect(res.statusCode).toBe(401);
      expect(mockDbSelect).not.toHaveBeenCalled();
    },
  );
});

describe("GET /admin/audit/export", () => {
  function auditRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "evt-1",
      actorId: "user-1",
      action: "user.ban",
      targetType: "user",
      targetId: "user-99",
      details: { reason: "spam" },
      ipAddress: "127.0.0.1",
      createdAt: new Date("2026-06-17T12:00:00.000Z"),
      ...overrides,
    };
  }

  it("exports JSON with the audit rows array", async () => {
    mockDbSelect.mockImplementationOnce(() => makeSelectChain([auditRow()]));

    const res = await app.inject({ method: "GET", url: "/admin/audit/export?format=json" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.headers["content-disposition"]).toMatch(
      /attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.json"/,
    );
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0]).toMatchObject({ action: "user.ban", targetId: "user-99" });
  });

  it("exports CSV with the fixed columns and RFC-4180 escaping", async () => {
    mockDbSelect.mockImplementationOnce(() =>
      makeSelectChain([
        auditRow({
          action: 'weird,"action"',
          targetId: "line\nbreak",
        }),
      ]),
    );

    const res = await app.inject({ method: "GET", url: "/admin/audit/export?format=csv" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toMatch(
      /attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"/,
    );
    const text = res.body;
    // Header is the first physical line; the data row spans a wrapped line
    // because the targetId field contains a real newline inside its quotes.
    expect(text.startsWith("createdAt,actorId,action,targetType,targetId\n")).toBe(true);
    // createdAt serialized as ISO, comma/quote/newline fields quoted+escaped
    expect(text).toContain("2026-06-17T12:00:00.000Z");
    expect(text).toContain('"weird,""action"""');
    expect(text).toContain('"line\nbreak"');
    // details must NOT appear in CSV
    expect(text).not.toContain("spam");
  });

  it("caps at 10,000 rows and sets X-Export-Truncated when exceeded", async () => {
    const oversized = Array.from({ length: 10_001 }, (_, i) => auditRow({ id: `evt-${i}` }));
    mockDbSelect.mockImplementationOnce(() => makeSelectChain(oversized));

    const res = await app.inject({ method: "GET", url: "/admin/audit/export?format=json" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["x-export-truncated"]).toBe("true");
    expect(res.json()).toHaveLength(10_000);
  });

  it("does not set X-Export-Truncated when within the cap", async () => {
    mockDbSelect.mockImplementationOnce(() => makeSelectChain([auditRow()]));

    const res = await app.inject({ method: "GET", url: "/admin/audit/export?format=json" });

    expect(res.headers["x-export-truncated"]).toBeUndefined();
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockRequireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );

    const res = await app.inject({ method: "GET", url: "/admin/audit/export?format=json" });

    expect(res.statusCode).toBe(401);
  });
});

describe("POST /admin/integrations/reload", () => {
  it("enqueues integration reload job and writes audit log", async () => {
    const res = await app.inject({ method: "POST", url: "/admin/integrations/reload" });

    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "integration.reload",
      {},
      fakeSession.user.id,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "integration.reload_all" }),
    );
  });
});

describe("PUT /admin/credentials/:integrationId/:key", () => {
  it("delegates the exact secret intent and exposes its captured runtime receipt", async () => {
    mockGetSecretFields.mockReturnValueOnce([{ key: "apiKey", title: "API Key" }]);

    const res = await app.inject({
      method: "PUT",
      url: "/admin/credentials/fuel/apiKey",
      headers: { "idempotency-key": "admin-route-credential-set-0001" },
      payload: { value: "secret-value", expectedRevision: "a".repeat(64) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      integrationId: "fuel",
      database: "retained",
      runtime: "applied",
    });
    expect(mockImmediateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: "fuel",
        key: "apiKey",
        action: "set",
        value: "secret-value",
        expectedRevision: "a".repeat(64),
        actorId: fakeSession.user.id,
      }),
    );
    expect(mockReloadIntegrations).not.toHaveBeenCalled();
  });

  it("refuses with 400, saving nothing, a value the built-in integration refuses", async () => {
    mockGetSecretFields.mockReturnValueOnce([{ key: "apiKey", title: "API Key" }]);
    mockIntegrationConfigRefusal.mockResolvedValueOnce(
      "apiKey must be printable text without spaces",
    );

    const res = await app.inject({
      method: "PUT",
      url: "/admin/credentials/fuel/apiKey",
      headers: { "idempotency-key": "admin-route-credential-set-0002" },
      payload: { value: "has space", expectedRevision: "a".repeat(64) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "apiKey must be printable text without spaces" });
    expect(mockIntegrationConfigRefusal).toHaveBeenLastCalledWith(expect.anything(), {
      apiKey: "has space",
    });
    expect(mockImmediateSettings).not.toHaveBeenCalled();
  });
});

describe("DELETE /admin/credentials/:integrationId/:key", () => {
  it("delegates removal with the expected revision and exposes its captured runtime receipt", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/admin/credentials/fuel/apiKey",
      headers: { "idempotency-key": "admin-route-credential-delete-0001" },
      payload: { expectedRevision: "a".repeat(64) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      integrationId: "fuel",
      database: "retained",
      runtime: "applied",
    });
    expect(mockImmediateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: "fuel",
        key: "apiKey",
        action: "delete",
        expectedRevision: "a".repeat(64),
        actorId: fakeSession.user.id,
      }),
    );
    expect(mockReloadIntegrations).not.toHaveBeenCalled();
  });
});

describe("integration contract tightening", () => {
  it("rejects malformed health hours", async () => {
    for (const hours of ["0", "169", "NaN", "1.5", "-1", "1&hours=2", ""]) {
      expect(
        (await app.inject(`/admin/integrations/geocoding-maptiler/health/history?hours=${hours}`))
          .statusCode,
        hours,
      ).toBe(400);
    }
  });
  it("keeps admin denial before invalid body validation", async () => {
    mockRequireAdmin.mockRejectedValueOnce(Object.assign(new Error("Denied"), { statusCode: 403 }));
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/admin/credentials/geocoding-maptiler/key",
          payload: { value: 4, extra: true },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("rejects unknown credential mutation keys", async () => {
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/admin/credentials/geocoding-maptiler/key",
          payload: { value: "synthetic", extra: true },
        })
      ).statusCode,
    ).toBe(400);
  });
  it("lists every integration with secrets from one configuration snapshot", async () => {
    mockGetSecretFields.mockReturnValue([{ key: "key", title: "Key" }]);
    mockGetAllIntegrations.mockReturnValue([
      MOCK_INTEGRATION,
      {
        ...MOCK_INTEGRATION,
        id: "second",
        manifest: { ...MOCK_INTEGRATION.manifest, id: "second" },
      },
    ]);
    mockStoredSecretRows.mockClear();
    mockStoredSecretRows.mockResolvedValueOnce([
      { key: "key", updatedAt: new Date("2026-10-20T00:00:00Z"), updatedByUserId: "actor" },
    ]);
    const response = await app.inject("/admin/credentials");
    mockGetSecretFields.mockReturnValue([]);
    mockGetAllIntegrations.mockReturnValue([MOCK_INTEGRATION]);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      response
        .json()
        .credentials.map((row: { integrationId: string; vaultStored: number }) => [
          row.integrationId,
          row.vaultStored,
        ]),
    ).toEqual([
      ["geocoding-maptiler", 1],
      ["second", 0],
    ]);
    expect(mockStoredSecretRows).toHaveBeenCalledTimes(1);
  });
  it("reports the resolved winning source independently of stored vault audit", async () => {
    mockGetSecretFields.mockReturnValueOnce([{ key: "key", title: "Key" }]);
    mockStoredSecretRows.mockResolvedValueOnce([
      { key: "key", updatedAt: new Date("2026-10-20T00:00:00Z"), updatedByUserId: "actor" },
    ]);
    mockResolveConfigWithSources.mockResolvedValueOnce({
      key: { value: "synthetic", source: "config.json" },
    });
    const response = await app.inject("/admin/credentials/geocoding-maptiler");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().credentials[0]).toMatchObject({
      source: "config.json",
      updatedBy: "actor",
      updatedAt: "2026-10-20T00:00:00.000Z",
    });
    expect(response.body).not.toContain("synthetic");
  });
});
