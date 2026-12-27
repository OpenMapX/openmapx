import { randomUUID } from "node:crypto";
import { createApiClient } from "@openmapx/core";
import { auditAdminOperations, integrationAdminOperations } from "@openmapx/core/api-contracts";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import Fastify from "fastify";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { integrationConfig } from "../../db/integration-config-schema";
import { makeRateLimitTierHook } from "../../server-wiring";
import { integrationConfigDbFixture } from "../../services/__tests__/helpers/integration-config-db";
import { makeCsrfGuardHook } from "../../utils/csrf";
import { healthCheckSweepLimit, RateLimiter, serviceActionLimit } from "../../utils/rate-limit";
import { installAdminRouteMocks } from "./admin-test-helpers";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const { requireAdmin: mockRequireAdmin, session: fakeSession } = installAdminRouteMocks();
// Job runner
const mockJobRunnerEnqueue = vi.fn().mockResolvedValue("job-main-123");
const mockJobRunnerCancel = vi.fn().mockResolvedValue(true);
const mockImmediateBinding = vi.fn();
const mockImmediateSettings = vi.fn();
const expectedBinding = { expectedServiceId: null, expectedRevision: "a".repeat(64) };
const bindingHeaders = () => {
  serviceActionLimit.reset();
  return { "idempotency-key": crypto.randomUUID() };
};
vi.mock("../../services/job-runner.js", () => ({
  jobRunner: {
    applyImmediateIntegrationSettings: (...args: unknown[]) => mockImmediateSettings(...args),
    applyImmediateIntegrationBinding: (...args: unknown[]) => mockImmediateBinding(...args),
    enqueue: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
    cancel: (...args: unknown[]) => mockJobRunnerCancel(...args),
  },
}));

const configDb = integrationConfigDbFixture();

const mockListActivityJobs = vi.fn().mockResolvedValue({ jobs: [], total: 0 });
const mockGetActivityJob = vi.fn().mockResolvedValue(null);
vi.mock("../../services/activity-jobs.js", () => ({
  listActivityJobs: (...args: unknown[]) => mockListActivityJobs(...args),
  getActivityJob: (...args: unknown[]) => mockGetActivityJob(...args),
}));

vi.mock("../../services/attention.js", () => ({
  listAttention: vi.fn(async () => []),
  acknowledgeAttention: vi.fn(async () => true),
}));

// DB — multiple tables used across admin.ts
const mockDbSelect = vi.fn();
const mockDbInsert = vi.fn();
const mockDbDelete = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));

function makeSelectChain(resolveWith: unknown[] = []) {
  const chain: Record<string, unknown> = {
    from: vi.fn((table) => (table === integrationConfig ? configDb.db.select().from() : chain)),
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
    transaction: configDb.db.transaction,
    delete: () => mockDbDelete(),
    select: (...args: unknown[]) => mockDbSelect(...args),
    insert: (...args: unknown[]) => mockDbInsert(...args),
  },
}));

vi.mock("../../db/schema.js", () => ({
  user: { id: "id", banned: "banned" },
  session: { id: "id", userId: "userId", updatedAt: "updatedAt" },
  integrationApplicationReceipt: {
    integrationId: "integration_id",
    createdAt: "created_at",
    result: "result",
  },
  adminAuditLog: {
    id: "id",
    action: "action",
    actorId: "actorId",
    targetType: "targetType",
    targetId: "targetId",
    createdAt: "createdAt",
  },
  adminJob: {
    id: "id",
    type: "type",
    status: "status",
    createdAt: "createdAt",
    finishedAt: "finishedAt",
    createdByUserId: "createdByUserId",
    error: "error",
  },
  adminJobLog: { jobId: "jobId", seq: "seq" },
  integrationConfig,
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
    requires: [{ capability: "routing" }, { capability: "osm-query", optional: true }],

    configSchema: {
      type: "object",
      properties: {
        label: { type: "string" },
        apiKey: { type: "string", "x-openmapx-secret": true },
        nested: { type: "object", properties: { count: { type: "integer", minimum: 1 } } },
      },
    },
    unfamiliar: { nested: [null, { retained: true }] },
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
  inspectIntegrationRuntime: () => null,
  getAllIntegrations: (...args: unknown[]) => mockGetAllIntegrations(...args),
  getIntegration: (...args: unknown[]) => mockGetIntegration(...args),
  getIntegrationsByDomain: (domain: string) =>
    domain === "geocoding" ? [{ ...MOCK_INTEGRATION, providers: new Map([[domain, [{}]]]) }] : [],
  getProviderOrder: (domain: string) => (domain === "geocoding" ? ["geocoding-maptiler"] : []),
  reloadIntegrations: (...args: unknown[]) => mockReloadIntegrations(...args),
  resolveConfigWithSources: (...args: unknown[]) => mockResolveConfigWithSources(...args),
}));

vi.mock("../../services/integration-credential-status", async (original) => {
  const view = async () => {
    const resolved = await mockResolveConfigWithSources();
    return {
      revision: "a".repeat(64),
      resolved,
      ownership: {},
      credentials: [
        {
          key: "apiKey",
          title: "API Key",
          source: resolved.apiKey?.source ?? "missing",
          updatedBy: null,
        },
      ],
    };
  };
  return {
    ...(await original<typeof import("../../services/integration-credential-status")>()),
    inspectIntegrationCredentialView: view,
    listIntegrationCredentials: async (integrations: Array<{ id: string }>) => {
      const { credentials } = await view();
      return new Map(integrations.map(({ id }) => [id, { credentials, storedSecrets: 0 }]));
    },
    latestIntegrationApplication: async () => null,
  };
});
// Every probe that reaches the network succeeds.
vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  safeFetchStatus: async () => ({ status: 200 }),
}));
// Health services
const mockGetCachedHealthStatus = vi.fn().mockReturnValue(null);
const mockExecuteIntegrationHealthCheck = vi.fn().mockResolvedValue([]);
const mockExecuteAllIntegrationHealthChecks = vi.fn().mockResolvedValue([]);

const mockIsIntegrationProbed = vi.fn(
  (integration: { manifest: { healthCheck?: unknown } }) => !!integration.manifest.healthCheck,
);
vi.mock("../../services/integration-health.js", async (importOriginal) => ({
  UNPROBED_MESSAGE: (await importOriginal<typeof import("../../services/integration-health.js")>())
    .UNPROBED_MESSAGE,
  isIntegrationProbed: (integration: { manifest: { healthCheck?: unknown } }) =>
    mockIsIntegrationProbed(integration),
  getCachedHealthStatus: (...args: unknown[]) => mockGetCachedHealthStatus(...args),
  executeIntegrationHealthCheck: (...args: unknown[]) => mockExecuteIntegrationHealthCheck(...args),
  executeAllIntegrationHealthChecks: (...args: unknown[]) =>
    mockExecuteAllIntegrationHealthChecks(...args),
}));

// Health history
const mockTimeline = vi.fn().mockResolvedValue([]);
vi.mock("../../services/health-history.js", () => ({
  getTimeline: (...args: unknown[]) => mockTimeline(...args),
  recordHealthResult: async () => {},
}));

// Secrets
const mockIsSecretsConfigured = vi.fn().mockReturnValue(true);
const mockListAllSecrets = vi.fn().mockResolvedValue([]);

// Which integration keys an extension setting manages; none unless a test says so.
const managedKeys = new Map<string, { extensionId: string; key: string }>();
vi.mock("../../services/extension-settings.js", async (original) => ({
  ...(await original<typeof import("../../services/extension-settings.js")>()),
  managedSettingFor: async (component: string, key: string) =>
    managedKeys.get(`${component}:${key}`) ?? null,
  managedSettingsFor: async (component: string, keys: string[]) =>
    new Map(
      keys.flatMap((key) => {
        const setting = managedKeys.get(`${component}:${key}`);
        return setting ? [[key, setting] as const] : [];
      }),
    ),
}));
vi.mock("../../services/secrets.js", () => ({
  isSecretsConfigured: (...args: unknown[]) => mockIsSecretsConfigured(...args),
  secretsKeyProblem: () => (mockIsSecretsConfigured() ? null : "Synthetic secrets key reason"),
  listAllSecrets: (...args: unknown[]) => mockListAllSecrets(...args),
}));

// Docker compose

// Admin ops
vi.mock("../../services/admin-ops.js", () => ({
  isDockerAvailable: vi.fn().mockResolvedValue(false),
}));

vi.mock("../../services/administrative-configuration-writer", () => ({
  withAdministrativeConfigurationRead: async (
    _options: unknown,
    run: (read: unknown) => Promise<unknown>,
  ) => run({}),
}));
vi.mock("../../services/integration-binding-state", () => ({
  capturedBindingState: () => ({
    bindings: { routing: "fixture-service" },
    revision: "a".repeat(64),
    desiredRevision: "a".repeat(64),
  }),
}));
const setBinding = vi.fn();
const removeBinding = vi.fn();
const getRegistry = vi.fn();
vi.mock("../../services/capability-bindings", () => ({
  listBindingsForIntegration: async () => [{ capability: "routing", serviceId: "fixture-service" }],
  setBinding: (...args: unknown[]) => setBinding(...args),
  removeBinding: (...args: unknown[]) => removeBinding(...args),
}));
vi.mock("../../services/service-registry", () => ({ getServiceRegistry: () => getRegistry() }));
const { adminRoute } = await import("../admin");
const { registerCapabilityBindingRoutes } = await import("../admin-capability-bindings");
const health = {
  id: "geocoding-maptiler",
  name: "Fixture",
  category: "integration",
  url: "https://fixture.invalid",
  status: "up" as const,
  responseTime: 5,
};
beforeEach(() => {
  configDb.reset();
  mockRequireAdmin.mockReset().mockResolvedValue(fakeSession);
  mockGetIntegration.mockReset().mockReturnValue(MOCK_INTEGRATION);
  mockGetAllIntegrations.mockReset().mockReturnValue([MOCK_INTEGRATION]);
  mockDbSelect.mockReset().mockImplementation(() => makeSelectChain());
  mockResolveConfigWithSources
    .mockReset()
    .mockResolvedValue({ apiKey: { value: "synthetic-secret", source: "env" } });
  mockReloadIntegrations
    .mockReset()
    .mockResolvedValue({ message: "Integrations reloaded", reloaded: 1, enabled: 1 });
  mockExecuteIntegrationHealthCheck.mockReset().mockResolvedValue([health]);
  mockExecuteAllIntegrationHealthChecks.mockReset().mockResolvedValue([health]);
  mockIsSecretsConfigured.mockReset().mockReturnValue(true);
  getRegistry.mockReset().mockReturnValue({
    get: (id: string) =>
      id === "fixture-service"
        ? { enabled: true, manifest: { id, provides: ["routing", "osm-query"] } }
        : undefined,
  });
  mockImmediateSettings.mockReset().mockResolvedValue({
    outcome: "applied",
    application: {
      operationId: "settings-sdk-fixture",
      integrationId: "geocoding-maptiler",
      desiredRevision: "a".repeat(64),
      database: "retained",
      runtime: "applied",
      runtimeGenerationId: "11111111-1111-4111-8111-111111111111",
    },
    reload: { message: "Integrations reloaded", reloaded: 1, enabled: 1 },
  });
  mockImmediateBinding.mockReset().mockResolvedValue({
    operationId: "binding-sdk-fixture",
    integrationId: "geocoding-maptiler",
    desiredRevision: "a".repeat(64),
    database: "retained",
    runtime: "applied",
    runtimeGenerationId: "11111111-1111-4111-8111-111111111111",
  });
  setBinding.mockReset().mockResolvedValue(undefined);
  removeBinding.mockReset().mockResolvedValue(undefined);
  healthCheckSweepLimit.reset();
  vi.stubGlobal("fetch", () => {
    throw Error("Public network denied");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function wire() {
  const app = Fastify();
  const registered = new Map<string, { method: string; path: string }>();
  app.addHook("onRoute", (route) => {
    const id = (route.schema as { operationId?: string })?.operationId;
    if (id && route.method !== "HEAD")
      registered.set(id, { method: String(route.method), path: route.url });
  });
  await app.register(adminRoute, { prefix: "/api" });
  await registerCapabilityBindingRoutes(app);
  for (const route of [
    (await import("../admin-standalone-integrations")).adminStandaloneIntegrationsRoute,
    (await import("../admin-configuration-migration")).adminConfigurationMigrationRoute,
    (await import("../admin-credential-transfer")).adminCredentialTransferRoute,
    (await import("../admin-provider-order")).adminProviderOrderRoute,
    (await import("../admin-safe-mode")).adminSafeModeRoute,
  ])
    await app.register(route, { prefix: "/api" });
  await app.ready();
  const transport = administrationSdkFetch(app);
  vi.stubGlobal("fetch", (input: string | Request | URL, init?: RequestInit) => {
    if (new URL(String(input)).origin !== "https://app.test") throw Error("Public network denied");
    return transport(input, init);
  });
  const client = createApiClient({ baseUrl: "https://app.test", credentials: "include" });
  return { app, registered, client };
}
describe("actual integration producers through generated SDK", () => {
  it("exports all registered operations and executes integration producers with full serialized fields", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    for (const id of Object.keys(integrationAdminOperations))
      expect(sdk).toHaveProperty(id, expect.any(Function));
    const { app, registered, client } = await wire();
    const options = { client };
    const id = MOCK_INTEGRATION.id;
    try {
      // The administration plugin also serves the audit log, owned by the service family.
      expect([...registered.keys()].sort()).toEqual(
        [...Object.keys(integrationAdminOperations), ...Object.keys(auditAdminOperations)].sort(),
      );
      for (const [key, operation] of Object.entries(integrationAdminOperations))
        expect(registered.get(key)).toEqual({ method: operation.method, path: operation.path });
      const detail = await sdk.getAdminIntegration(id, options);
      expect(detail).toMatchObject({
        status: 200,
        data: {
          manifest: MOCK_INTEGRATION.manifest,
          resolvedConfig: { apiKey: { value: "***", source: "env" } },
          credentialStatus: [{ key: "apiKey", source: "env" }],
        },
      });
      expect(JSON.stringify(detail)).not.toContain("synthetic-secret");
      const cases = [
        () => sdk.listAdminIntegrations(options),
        () => sdk.listAdminIntegrationEnvVars(options),
        () => sdk.runAdminIntegrationHealthChecks(undefined, options),
        () => sdk.reloadAdminIntegrations(undefined, options),
        () =>
          sdk.patchAdminIntegrationConfig(
            id,
            { label: "new" },
            { "idempotency-key": crypto.randomUUID() },
            options,
          ),
        () =>
          sdk.enableAdminIntegration(
            id,
            { "idempotency-key": crypto.randomUUID() },
            undefined,
            options,
          ),
        () =>
          sdk.disableAdminIntegration(
            id,
            { "idempotency-key": crypto.randomUUID() },
            undefined,
            options,
          ),
        () => sdk.getAdminIntegrationHealth(id, options),
        () => sdk.getAdminIntegrationHealthHistory(id, undefined, options),
        () => sdk.reloadAdminIntegration(id, undefined, options),
        () => sdk.listAdminIntegrationBindings(id, options),
        () =>
          sdk.setAdminIntegrationBinding(
            id,
            "routing",
            { serviceId: "fixture-service", ...expectedBinding },
            bindingHeaders(),
            options,
          ),
        () =>
          sdk.deleteAdminIntegrationBinding(
            id,
            "routing",
            expectedBinding,
            bindingHeaders(),
            options,
          ),
        () => sdk.listAdminCredentials(options),
        () => sdk.getAdminIntegrationCredentials(id, options),
        () => {
          mockGetIntegration.mockReturnValueOnce({
            ...MOCK_INTEGRATION,
            manifest: {
              ...MOCK_INTEGRATION.manifest,
              healthCheck: { type: "http", url: "https://fixture.invalid" },
            },
          });
          return sdk.testAdminIntegrationCredentials(id, { key: "apiKey" }, options);
        },
        () =>
          sdk.setAdminIntegrationCredential(
            id,
            "apiKey",
            { value: "synthetic-credential", expectedRevision: "a".repeat(64) },
            { "idempotency-key": crypto.randomUUID() },
            options,
          ),
        () =>
          sdk.deleteAdminIntegrationCredential(
            id,
            "apiKey",
            { expectedRevision: "a".repeat(64) },
            { "idempotency-key": crypto.randomUUID() },
            options,
          ),
        () => sdk.getAdminOverview(options),
        () => sdk.getAdminProviderOrder(options),
        () => sdk.getAdminSafeMode(options),
      ];
      for (const call of cases)
        expect(await call(), call.toString()).toMatchObject({ status: 200 });
      expect(cases).toHaveLength(21);
      expect(sdk).not.toHaveProperty("leaveAdminSafeMode");
      expect((await sdk.getAdminSafeMode(options)).data).toEqual({
        active: false,
        reason: null,
        integrationId: null,
      });
      const order = await sdk.getAdminProviderOrder(options);
      assert(order.status === 200);
      expect(order.data.domains.find((entry) => entry.domain === "geocoding")).toEqual({
        domain: "geocoding",
        orchestratorId: "geocoding",
        unlisted: "exclude",
        stored: ["geocoding-maptiler"],
        effective: [
          {
            integrationId: "geocoding-maptiler",
            name: "MapTiler Geocoding",
            isBuiltIn: true,
            listed: true,
          },
        ],
      });
      expect(await sdk.listAdminAttention(options)).toMatchObject({
        status: 200,
        data: { items: [] },
      });
      expect(await sdk.acknowledgeAdminAttention("storage-low:data", options)).toMatchObject({
        status: 204,
      });
      mockGetIntegration.mockReturnValueOnce({
        ...MOCK_INTEGRATION,
        manifest: {
          ...MOCK_INTEGRATION.manifest,
          healthCheck: { type: "http", url: "https://fixture.invalid" },
        },
      });
      expect(await sdk.getAdminIntegrationHealth(id, options)).toMatchObject({
        status: 200,
        data: [health],
      });
    } finally {
      await app.close();
    }
  });
  it.each(["patch", "enable", "disable"] as const)(
    "forwards ordinary %s as one application-only settings change without route-local writes",
    async (kind) => {
      const sdk = await import("@openmapx/core/api-admin-sdk"),
        { app, client } = await wire();
      const id = MOCK_INTEGRATION.id;
      try {
        const response =
          kind === "patch"
            ? await sdk.patchAdminIntegrationConfig(
                id,
                { nested: { count: 9 } },
                { "idempotency-key": crypto.randomUUID() },
                { client },
              )
            : kind === "enable"
              ? await sdk.enableAdminIntegration(
                  id,
                  { "idempotency-key": crypto.randomUUID() },
                  undefined,
                  { client },
                )
              : await sdk.disableAdminIntegration(
                  id,
                  { "idempotency-key": crypto.randomUUID() },
                  undefined,
                  { client },
                );
        expect(response).toMatchObject({
          status: 200,
          data: { ok: true, message: "Integrations reloaded", reloaded: 1, enabled: 1 },
        });
        expect(mockImmediateSettings).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            kind: "config",
            integrationId: id,
            set: kind === "patch" ? { nested: { count: 9 } } : { enabled: kind === "enable" },
            actorId: fakeSession.user.id,
            operationKey: expect.any(String),
          }),
        );
        expect(configDb.writes).toBe(0);
        expect(mockReloadIntegrations).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );
  it("refuses with 400, applying nothing, a setting the built-in integration refuses", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk"),
      { app, client } = await wire();
    const id = MOCK_INTEGRATION.id;
    const refusal = "An http:// endpoint must be on a private or loopback address";
    mockIntegrationConfigRefusal.mockResolvedValueOnce(refusal);
    try {
      const response = await sdk.patchAdminIntegrationConfig(
        id,
        { nested: { count: 9 } },
        { "idempotency-key": crypto.randomUUID() },
        { client },
      );
      expect(response).toMatchObject({
        status: 400,
        data: { error: "Invalid configuration", errors: [refusal] },
      });
      expect(mockIntegrationConfigRefusal).toHaveBeenLastCalledWith(
        expect.objectContaining({ id }),
        {
          nested: { count: 9 },
        },
      );
      expect(mockImmediateSettings).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it.each(["patch", "enable", "disable"] as const)(
    "reports a %s that was not applied as 409 without route-local writes",
    async (kind) => {
      const sdk = await import("@openmapx/core/api-admin-sdk");
      const { app, client } = await wire();
      const id = MOCK_INTEGRATION.id;
      configDb.reset([
        {
          id: "row-a",
          integrationId: id,
          config: { label: "old", enabled: kind === "disable" },
          version: "0",
        },
      ]);
      mockImmediateSettings.mockResolvedValueOnce({ outcome: "not_applied" });
      try {
        const response =
          kind === "patch"
            ? await sdk.patchAdminIntegrationConfig(
                id,
                { nested: { count: 9 } },
                { "idempotency-key": crypto.randomUUID() },
                { client },
              )
            : kind === "enable"
              ? await sdk.enableAdminIntegration(
                  id,
                  { "idempotency-key": crypto.randomUUID() },
                  undefined,
                  { client },
                )
              : await sdk.disableAdminIntegration(
                  id,
                  { "idempotency-key": crypto.randomUUID() },
                  undefined,
                  { client },
                );
        expect(response).toMatchObject({
          status: 409,
          data: {
            error:
              "These settings were not applied. Nothing was saved, and the previous settings remain active.",
          },
        });
        expect(configDb.rows[0]?.config).toEqual({ label: "old", enabled: kind === "disable" });
        expect(configDb.writes).toBe(0);
      } finally {
        await app.close();
      }
    },
  );
  it("refuses a platform-ordered binding before submitting a job", async () => {
    const { app } = await wire();
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/admin/integrations/fixture/bindings/osm-query",
        headers: bindingHeaders(),
        payload: { serviceId: "fixture-service", ...expectedBinding },
      });
      expect(result.statusCode).toBe(400);
      expect(result.json()).toMatchObject({ code: "BINDING_PLATFORM_ORDERED" });
      expect(mockImmediateBinding).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("submits a guarded DELETE for an obsolete platform-ordered binding", async () => {
    const { app } = await wire();
    try {
      const payload = { ...expectedBinding, expectedServiceId: "overpass" };
      const result = await app.inject({
        method: "DELETE",
        url: "/api/admin/integrations/fixture/bindings/osm-query",
        headers: bindingHeaders(),
        payload,
      });
      expect(result.statusCode).toBe(200);
      expect(mockImmediateBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { ...payload, integrationId: "fixture", capability: "osm-query", serviceId: null },
        }),
      );
    } finally {
      await app.close();
    }
  });
  it("authenticates bindings before their body, rejects failed writes and never leaks backend errors", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    try {
      mockRequireAdmin.mockRejectedValue(Object.assign(Error("Denied"), { statusCode: 403 }));
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/integrations/fixture/bindings/routing",
            payload: {},
          })
        ).statusCode,
      ).toBe(403);
      expect(mockRequireAdmin).toHaveBeenCalledTimes(1);
      expect(
        (
          await sdk.setAdminIntegrationBinding(
            "fixture",
            "routing",
            { serviceId: "fixture-service", ...expectedBinding },
            bindingHeaders(),
            { client },
          )
        ).status,
      ).toBe(403);
      mockRequireAdmin.mockResolvedValue(fakeSession);
      mockImmediateBinding.mockRejectedValueOnce(Error("synthetic-secret"));
      const failed = await sdk.setAdminIntegrationBinding(
        "fixture",
        "routing",
        { serviceId: "fixture-service", ...expectedBinding },
        bindingHeaders(),
        { client },
      );
      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed)).not.toContain("synthetic-secret");
      mockImmediateBinding.mockRejectedValueOnce(Error("synthetic-secret"));
      expect(
        (
          await sdk.deleteAdminIntegrationBinding(
            "fixture",
            "routing",
            expectedBinding,
            bindingHeaders(),
            { client },
          )
        ).status,
      ).toBe(500);
      getRegistry.mockImplementationOnce(() => {
        throw Error("unavailable");
      });
      expect(
        (
          await sdk.setAdminIntegrationBinding(
            "fixture",
            "routing",
            { serviceId: "fixture-service", ...expectedBinding },
            bindingHeaders(),
            { client },
          )
        ).status,
      ).toBe(503);
    } finally {
      await app.close();
    }
  });
  it("refuses to write a key an extension setting manages, before anything is applied", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    const id = MOCK_INTEGRATION.id;
    const refusal = {
      code: "MANAGED_BY_EXTENSION_SETTING",
      extensionId: "demo-ext",
      key: "relayToken",
    };
    managedKeys.set(`integration:${id}:label`, { extensionId: "demo-ext", key: "relayToken" });
    managedKeys.set(`integration:${id}:apiKey`, { extensionId: "demo-ext", key: "relayToken" });
    try {
      const responses = [
        await sdk.patchAdminIntegrationConfig(
          id,
          { label: "new" },
          { "idempotency-key": crypto.randomUUID() },
          { client },
        ),
        await sdk.setAdminIntegrationCredential(
          id,
          "apiKey",
          { value: "must-not-be-written", expectedRevision: "a".repeat(64) },
          { "idempotency-key": crypto.randomUUID() },
          { client },
        ),
        await sdk.deleteAdminIntegrationCredential(
          id,
          "apiKey",
          { expectedRevision: "a".repeat(64) },
          { "idempotency-key": crypto.randomUUID() },
          { client },
        ),
      ];
      for (const response of responses) {
        expect(response.status).toBe(409);
        expect(response.data).toEqual(refusal);
      }
      expect(mockImmediateSettings).not.toHaveBeenCalled();
      expect(JSON.stringify(responses)).not.toContain("must-not-be-written");
    } finally {
      managedKeys.clear();
      await app.close();
    }
  });
  it("keeps Valhalla unconfigured when only a routing key remains", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    const id = "routing-valhalla";
    const integration = {
      ...MOCK_INTEGRATION,
      id,
      config: { apiKey: "synthetic-secret" },
      manifest: {
        ...MOCK_INTEGRATION.manifest,
        id,
        endpointConfigKeys: { valhalla: "endpoint" },
        healthCheck: { type: "ping", url: "https://engine.example/status" },
      },
    };
    vi.stubEnv("VALHALLA_URL", "");
    try {
      mockGetAllIntegrations.mockReturnValueOnce([integration]);
      expect((await sdk.listAdminIntegrations({ client })).data).toMatchObject([
        { id, configured: false, status: "unconfigured" },
      ]);
      mockGetIntegration.mockReturnValueOnce(integration);
      expect((await sdk.getAdminIntegration(id, { client })).data).toMatchObject({
        configured: false,
        status: "unconfigured",
      });
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });
  it("reports an integration whose code failed to load as failed, with the load phase", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    // The host switches every integration whose load failed off at run time.
    const failed = {
      ...MOCK_INTEGRATION,
      enabled: false,
      loadState: "failed",
      loadError: { phase: "import", message: "SyntaxError: Unexpected token 'export'" },
    };
    mockResolveConfigWithSources.mockResolvedValue({
      apiKey: { value: "synthetic-secret", source: "env" },
    });
    // A healthy cached check must not hide that the code never loaded.
    mockGetCachedHealthStatus.mockReturnValue({ status: "up", responseTime: 12 });
    try {
      mockGetAllIntegrations.mockReturnValueOnce([failed, MOCK_INTEGRATION]);
      const list = await sdk.listAdminIntegrations({ client });
      expect(list.status).toBe(200);
      expect(list.data).toMatchObject([
        {
          id: failed.id,
          status: "failed",
          loadErrorPhase: "import",
          loadError: "SyntaxError: Unexpected token 'export'",
        },
        { id: MOCK_INTEGRATION.id, status: "healthy", loadErrorPhase: null, loadError: null },
      ]);
      mockGetIntegration.mockReturnValueOnce(failed);
      const detail = await sdk.getAdminIntegration(failed.id, { client });
      expect(detail.data).toMatchObject({ status: "failed", loadErrorPhase: "import" });
      mockGetIntegration.mockReturnValueOnce({ ...failed, loadState: "incompatible" });
      expect((await sdk.getAdminIntegration(failed.id, { client })).data).toMatchObject({
        status: "incompatible",
      });
      mockGetIntegration.mockReturnValueOnce({
        ...failed,
        loadState: "safe-mode",
        loadError: undefined,
      });
      expect((await sdk.getAdminIntegration(failed.id, { client })).data).toMatchObject({
        status: "safe-mode",
        loadErrorPhase: null,
      });
      mockGetIntegration.mockReturnValueOnce({
        ...failed,
        loadState: "disabled",
        loadError: undefined,
      });
      expect((await sdk.getAdminIntegration(failed.id, { client })).data).toMatchObject({
        status: "disabled",
      });
      // Switched off by the operator: it never tried to load.
      mockGetIntegration.mockReturnValueOnce({
        ...MOCK_INTEGRATION,
        enabled: false,
        loadState: "loaded",
      });
      expect((await sdk.getAdminIntegration(failed.id, { client })).data).toMatchObject({
        status: "disabled",
      });
    } finally {
      await app.close();
    }
  });

  it("ignores an old local failure when the new generation has no health check", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    const hosted = {
      ...MOCK_INTEGRATION,
      manifest: { ...MOCK_INTEGRATION.manifest, healthCheck: undefined },
    };
    mockGetCachedHealthStatus.mockReturnValue({ status: "down", error: "old server" });
    mockGetIntegration.mockReturnValue(hosted);
    mockGetAllIntegrations.mockReturnValue([hosted]);
    try {
      const expected = { hasHealthCheck: false, health: null, status: "healthy" };
      expect((await sdk.listAdminIntegrations({ client })).data).toMatchObject([expected]);
      expect((await sdk.getAdminIntegration(hosted.id, { client })).data).toMatchObject(expected);
    } finally {
      mockGetCachedHealthStatus.mockReturnValue(null);
      await app.close();
    }
  });

  it("fails the credential test when one of the checks throws", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const health = await vi.importActual<typeof import("../../services/integration-health.js")>(
      "../../services/integration-health.js",
    );
    const { app, client } = await wire();
    const integration = {
      ...MOCK_INTEGRATION,
      id: "throwing-check",
      manifest: {
        ...MOCK_INTEGRATION.manifest,
        healthCheck: [
          { name: "Account", type: "http", url: "https://account.example.org/" },
          { name: "Engine", type: "tcp", url: "not a valid url :::" },
        ],
      },
    };
    mockGetIntegration.mockReturnValue(integration);
    mockExecuteIntegrationHealthCheck.mockImplementationOnce(health.executeIntegrationHealthCheck);
    try {
      const tested = await sdk.testAdminIntegrationCredentials(
        integration.id,
        { key: "apiKey" },
        { client },
      );
      expect(tested).toMatchObject({
        status: 200,
        data: {
          ok: false,
          status: "down",
          error: expect.stringContaining("failed unexpectedly"),
        },
      });
      expect(health.getCachedHealthStatus("throwing-check:Account")?.status).toBe("up");
    } finally {
      await app.close();
    }
  });

  it("shows an integration the host does not probe by its configuration alone", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    const hosted = {
      ...MOCK_INTEGRATION,
      manifest: { ...MOCK_INTEGRATION.manifest, healthCheck: { type: "custom" } },
    };
    mockGetIntegration.mockReturnValue(hosted);
    mockGetAllIntegrations.mockReturnValue([hosted]);
    mockExecuteIntegrationHealthCheck.mockResolvedValue([]);
    mockIsIntegrationProbed.mockReturnValue(false);
    try {
      const expected = { hasHealthCheck: false, health: null, status: "healthy" };
      expect((await sdk.listAdminIntegrations({ client })).data).toMatchObject([expected]);
      expect((await sdk.getAdminIntegration(hosted.id, { client })).data).toMatchObject(expected);
      expect((await sdk.getAdminIntegrationHealth(hosted.id, { client })).data).toMatchObject([
        { error: expect.stringContaining("not probed") },
      ]);
      const tested = await sdk.testAdminIntegrationCredentials(
        hosted.id,
        { key: "apiKey" },
        { client },
      );
      expect(tested).toMatchObject({
        status: 400,
        data: { error: expect.stringContaining("not probed") },
      });
      // Its first sweep has not run yet.
      mockIsIntegrationProbed.mockReturnValue(true);
      expect((await sdk.getAdminIntegration(hosted.id, { client })).data).toMatchObject({
        hasHealthCheck: true,
        status: "unconfigured",
      });
    } finally {
      mockIsIntegrationProbed.mockImplementation(
        (integration) => !!integration.manifest.healthCheck,
      );
      await app.close();
    }
  });

  it("preserves 400/401/403/404/413/415/429/500/503 and bounded health inputs", async () => {
    const sdk = await import("@openmapx/core/api-admin-sdk");
    const { app, client } = await wire();
    const id = MOCK_INTEGRATION.id;
    try {
      for (const statusCode of [401, 403]) {
        mockRequireAdmin.mockRejectedValueOnce(Object.assign(Error("Denied"), { statusCode }));
        expect(
          (await sdk.getAdminIntegrationHealthHistory(id, { hours: 24 }, { client })).status,
        ).toBe(statusCode);
      }
      for (const query of ["0", "169", "NaN", "1.2", "Infinity", "-1", "1&hours=2", ""])
        expect(
          (await app.inject(`/api/admin/integrations/${id}/health/history?hours=${query}`))
            .statusCode,
        ).toBe(400);
      mockGetIntegration.mockReturnValueOnce(null);
      expect((await sdk.getAdminIntegration(id, { client })).status).toBe(404);
      expect((await sdk.runAdminIntegrationHealthChecks(undefined, { client })).status).toBe(200);
      const limited = await sdk.runAdminIntegrationHealthChecks(undefined, { client });
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
      mockIsSecretsConfigured.mockReturnValueOnce(false);
      expect(
        await sdk.setAdminIntegrationCredential(
          id,
          "apiKey",
          { value: "synthetic", expectedRevision: "a".repeat(64) },
          { "idempotency-key": crypto.randomUUID() },
          { client },
        ),
      ).toMatchObject({ status: 503, data: { hint: "Synthetic secrets key reason" } });
      mockImmediateSettings.mockRejectedValueOnce(Error("synthetic-secret"));
      const failed = await sdk.enableAdminIntegration(
        id,
        { "idempotency-key": crypto.randomUUID() },
        undefined,
        { client },
      );
      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed)).not.toContain("synthetic-secret");
      const malformed = await app.inject({
        method: "PUT",
        url: `/api/admin/credentials/${id}/apiKey`,
        headers: { "content-type": "application/json" },
        payload: '{"value":synthetic-secret}',
      });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.body).not.toContain("synthetic");

      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/admin/integrations/${id}/config`,
            headers: { "content-type": "application/xml" },
            payload: "<test/>",
          })
        ).statusCode,
      ).toBe(415);
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/admin/integrations/${id}/config`,
            payload: { oversized: "x".repeat(1024 * 1024) },
          })
        ).statusCode,
      ).toBe(413);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/admin/integrations/${id}/enable`,
            headers: { "content-type": "application/json" },
            payload: "null",
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
  it.each(["set", "delete"] as const)(
    "reports %s credential reconciliation as unavailable rather than an internal error",
    async (action) => {
      const { JobObservationPending } = await import("../../services/admin-job-failure");
      mockImmediateSettings.mockRejectedValue(new JobObservationPending("recovery_required"));
      const sdk = await import("@openmapx/core/api-admin-sdk"),
        { app, client } = await wire();
      try {
        const headers = { "idempotency-key": randomUUID() },
          body = { expectedRevision: "a".repeat(64) };
        const result =
          action === "set"
            ? await sdk.setAdminIntegrationCredential(
                "geocoding-maptiler",
                "apiKey",
                { ...body, value: "synthetic" },
                headers,
                { client },
              )
            : await sdk.deleteAdminIntegrationCredential(
                "geocoding-maptiler",
                "apiKey",
                body,
                headers,
                { client },
              );
        expect(result.status).toBe(503);
        expect(result.data).toMatchObject({ error: expect.stringMatching(/reconciliation/) });
      } finally {
        await app.close();
      }
    },
  );
  it("retains real cookie CSRF and the public rate floor", async () => {
    const app = Fastify();
    const limiter = new RateLimiter({ max: 2, windowMs: 60000 });
    const unexpected = async () => {
      throw Error("wrong tier");
    };
    app.addHook(
      "onRequest",
      makeRateLimitTierHook({
        auth: unexpected,
        tile: unexpected,
        expensive: unexpected,
        integrationIngress: unexpected,
        status: unexpected,
        public: limiter.preHandler(),
        unmatched: unexpected,
        typeahead: unexpected,
        contribution: unexpected,
        enrollment: unexpected,
        routing: unexpected,
      }),
    );
    app.addHook("preHandler", makeCsrfGuardHook(["https://app.test"]));
    await app.register(adminRoute, { prefix: "/api" });
    try {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/integrations/reload",
            remoteAddress: "198.51.100.7",
            headers: { cookie: "session=fake", origin: "https://evil.test" },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await app.inject({ url: "/api/admin/integrations", remoteAddress: "198.51.100.7" }))
          .statusCode,
      ).toBe(200);
      const response = await app.inject({
        url: "/api/admin/integrations",
        remoteAddress: "198.51.100.7",
      });
      expect(response.statusCode).toBe(429);
      expect(response.headers["retry-after"]).toMatch(/^\d+$/);
    } finally {
      limiter.destroy();
      await app.close();
    }
  });
});
