import { createApiClient } from "@openmapx/core";
import {
  auditAdminOperations,
  cacheAdminOperations,
  coverageAdminOperations,
  platformAdminOperations,
  providerHealthAdminOperations,
  serviceAdminOperations,
  settingsAdminOperations,
  systemAdminOperations,
} from "@openmapx/core/api-contracts";
import type { OpsOperation, OpsSubmitResult } from "@openmapx/core/ops";
import Fastify from "fastify";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRateLimitTierHook } from "../../server-wiring";
import { makeCsrfGuardHook } from "../../utils/csrf";
import { RateLimiter, serviceActionLimit } from "../../utils/rate-limit";
import { installAdminRouteMocks } from "./admin-test-helpers";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";
import {
  serviceDataFixture,
  serviceFixture,
  serviceSelectionFixture,
} from "./helpers/service-admin-fixtures";

// Existing admin session guards are supplied by installAdminRouteMocks below.
// Any accidental fallback to the external Better Auth provider fails closed.
vi.mock("../../auth", () => ({
  auth: {
    api: {
      getSession: async () => {
        throw Error("Unexpected external session lookup in admin SDK fixture");
      },
    },
  },
}));

const { requireAdmin, session, writeAuditLog } = installAdminRouteMocks();
const service = {
  ...serviceFixture(),
  manifest: {
    ...serviceFixture().manifest,
    unfamiliar: { nested: [null, { retained: true }] },
    provides: ["routing", { capability: "geocoding", metadata: { custom: [1, null] } }],
    container: { ...serviceFixture().manifest.container, unfamiliar: { nested: true }, gpu: {} },
    configSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, default: 2 },
        locked: { type: "string", readOnly: true },
        API_KEY: {
          type: "string",
          title: "API key",
          "x-openmapx-secret": true,
          "x-openmapx-setup": { url: "https://example.test/setup" },
        },
      },
      unfamiliar: { preserved: true },
    },
  },
};
const bundle = new Map([
  ["dawarich-app", ["1.19.0", "freikin/dawarich", "1.19.0"]],
  ["dawarich-sidekiq", ["1.19.0", "freikin/dawarich", "1.19.0"]],
  ["dawarich-postgis", ["18-3.6", "ghcr.io/baosystems/postgis", "18-3.6"]],
  ["dawarich-redis", ["8.10", "redis", "8.10-alpine"]],
]);
const getService = vi.fn((id: string) => {
  const item = bundle.get(id);
  if (item)
    return {
      ...service,
      manifest: {
        ...service.manifest,
        id,
        version: item[0],
        container: { image: item[1], tag: item[2] },
      },
    };
  return id === "motis" ? service : undefined;
});
const registry = vi.fn(() => ({ list: () => [service], get: getService }));
vi.mock("../../services/service-registry", () => ({ getServiceRegistry: () => registry() }));
const enqueue = vi.fn().mockResolvedValue("job-accepted");
const cancelJob = vi.fn();
vi.mock("../../services/release-status", () => ({
  readReleaseStatus: async () => ({ update: null, progress: null, open: false }),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
    enqueueMaintenance: (...args: unknown[]) => enqueue(...args),
    cancel: (...args: unknown[]) => cancelJob(...args),
    findActive: async () => null,
  },
}));
const apply = vi.fn().mockResolvedValue({ revisionId: "revision_1" });
vi.mock("../../services/trusted-config-operations", () => ({
  applyTrustedConfiguration: (...args: unknown[]) => apply(...args),
  buildConfigurationInput: async () => ({}),
  integrationSchemas: () => new Map(),
}));
const merge = vi.fn();
const internalFailures: unknown[] = [];
vi.mock("../admin-service-contract", async (actual) => {
  const real = await actual<typeof import("../admin-service-contract")>();
  return {
    registerServiceAdminRoute: ((app, operation, handler, options) =>
      real.registerServiceAdminRoute(
        app,
        operation,
        async (req, reply) => {
          try {
            return await handler(req, reply);
          } catch (error) {
            internalFailures.push(error);
            throw error;
          }
        },
        options,
      )) as typeof real.registerServiceAdminRoute,
  };
});
vi.mock("../../services/service-config-writer", () => ({
  mergeServiceConfig: (...args: unknown[]) => merge(...args),
}));
vi.mock("../../services/service-config-resolver", () => ({
  resolveServiceConfigWithSources: async () => ({
    count: { value: 2, source: "default" },
    API_KEY: { value: "synthetic-secret", source: "env" },
  }),
}));
vi.mock("../../services/configuration-ownership-view", async (original) => ({
  ...(await original<typeof import("../../services/configuration-ownership-view")>()),
  inspectServiceConfiguration: async () => ({
    resolved: {
      count: { value: 2, source: "default" },
      API_KEY: { value: "synthetic-secret", source: "env" },
    },
    ownership: {},
  }),
}));
const setSecret = vi.fn();
const deleteSecret = vi.fn();
vi.mock("../../services/service-secrets", () => ({
  listServiceSecrets: async () => [
    { key: "API_KEY", updatedAt: new Date("2026-10-21T00:00:00Z"), updatedBy: null },
  ],
  setServiceSecret: (...args: unknown[]) => setSecret(...args),
  deleteServiceSecret: (...args: unknown[]) => deleteSecret(...args),
}));
vi.mock("../../services/secrets", () => ({
  isSecretsConfigured: () => true,
  secretsKeyProblem: () => null,
}));
// No service key is managed by an extension setting here.
vi.mock("../../services/extension-settings", async (original) => ({
  ...(await original<typeof import("../../services/extension-settings")>()),
  managedSettingFor: async () => null,
  managedSettingsFor: async () => new Map(),
  managedCapabilityTokenFor: async () => null,
}));
const dockerAvailable = vi.fn().mockResolvedValue(true);
vi.mock("../../services/admin-ops", () => ({
  INFRA_DIR: "/synthetic/infra",
  hostStatus: () => null,
  isDockerAvailable: () => dockerAvailable(),
  renderAndPersistCompose: vi.fn(async () => ({ revisionId: `cfg1_${"r".repeat(43)}` })),
}));
vi.mock("@openmapx/core/server", async (actual) => ({
  ...(await actual<typeof import("@openmapx/core/server")>()),
  repoPaths: () => ({ infraDir: "/synthetic/infra" }),
  services: {
    ...(await actual<typeof import("@openmapx/core/server")>()).services,
    renderConfiguration: () => ({ rendered: { composeYaml: "services:\n  fixture: {}\n" } }),
  },
}));
vi.mock("../../services/desired-selection", () => ({
  readDesiredSelection: async () => ({ roots: [], source: "default" }),
}));
vi.mock("../../services/admin-cli", () => ({
  assertValidBackupName: vi.fn(),
  getServiceSelectionSummary: async (_registry: unknown, roots = []) => ({
    ...serviceSelectionFixture,
    selectedRoots: roots,
  }),
}));
const backupInventory = {
  backups: [
    {
      backupId: "nightly",
      createdAt: "2026-10-21T00:00:00Z",
      release: "1.2.3",
      serviceCount: 2,
      volumeCount: 3,
      totalBytes: 42,
      formatVersion: 1 as const,
      manifestDigest: "a".repeat(64),
      scope: "instance",
      labels: {},
      components: [],
      extensions: [],
      checks: { integrity: null, restoreTest: null },
      restorable: true,
    },
  ],
  warningCount: 1,
  ...backupListing(),
};

/** What a backup listing reports beside its backups. */
function backupListing() {
  return {
    nextCursor: null,
    importLeftovers: [],
    lastPrune: null,
    retentionDays: 30,
    verifying: false,
    instanceId: null,
  };
}
const execute = vi.fn(
  async (
    operation: OpsOperation,
    _options: { operationKey?: string; signal?: AbortSignal },
  ): Promise<OpsSubmitResult> => {
    if (operation.kind === "services.inspect")
      return {
        execution: "sync",
        kind: operation.kind,
        value: {
          services: [
            {
              serviceId: "motis",
              state: "running",
              actions: {
                logs: {
                  available: false,
                  execution: "direct",
                  reason: "unavailable",
                  workflow: null,
                },
              },
            },
          ],
        },
      };
    if (operation.kind === "stack.status")
      return {
        execution: "sync",
        kind: operation.kind,
        value: { services: [{ serviceId: "motis", state: "running" }] },
      };
    if (operation.kind === "backup.list")
      return { execution: "sync", kind: operation.kind, value: backupInventory };
    throw Error("Unexpected host reading");
  },
);
const sdk = await import("@openmapx/core/api-admin-sdk");
async function read(kind: "host.storage.inspect" | "services.inspect" | "backup.list") {
  const response = await execute({ kind } as OpsOperation, {});
  if (response.execution !== "sync") throw Error("Expected synchronous reading");
  return response.value;
}
vi.mock("../../services/backup-inventory", () => ({
  readBackupInventoryPages: () => read("backup.list"),
}));
vi.mock("../../services/storage-status", () => ({
  readStorageStatus: () => read("host.storage.inspect"),
}));
vi.mock("../../services/host-services", () => ({
  readServicesInspect: async () => {
    try {
      return { ok: true, result: await read("services.inspect") };
    } catch {
      return { ok: false };
    }
  },
}));
const executeDefault = execute.getMockImplementation();
assert.isDefined(executeDefault, "the execute mock has no default implementation");
const { adminServicesRoute } = await import("../admin-services");
const { adminOperationsRoute } = await import("../admin-operations");
beforeEach(() => {
  vi.clearAllMocks();
  apply
    .mockReset()
    .mockResolvedValue({ revisionId: `cfg1_${"a".repeat(43)}`, jobId: "job-accepted" });
  execute.mockReset().mockImplementation(executeDefault);
  dockerAvailable.mockReset().mockResolvedValue(true);
  internalFailures.length = 0;
  serviceActionLimit.reset();
  registry.mockReset().mockImplementation(() => ({ list: () => [service], get: getService }));
  requireAdmin.mockResolvedValue(session);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
async function wire(max = 1000) {
  const app = Fastify({ bodyLimit: 8192 });

  const limiter = new RateLimiter({ max, windowMs: 60000 });
  const unexpected = async () => {
    throw Error("Wrong tier");
  };
  app.addHook("onRequest", makeCsrfGuardHook(["https://app.test"]));
  app.addHook(
    "onRequest",
    makeRateLimitTierHook({
      public: limiter.preHandler(),
      auth: unexpected,
      tile: unexpected,
      expensive: unexpected,
      integrationIngress: unexpected,
      status: unexpected,
      unmatched: unexpected,
      typeahead: unexpected,
      contribution: unexpected,
      enrollment: unexpected,
      routing: unexpected,
    }),
  );
  const registered = new Map<string, string>();
  app.addHook("onRoute", (route) => {
    if (route.method !== "HEAD" && route.schema?.operationId)
      registered.set(route.schema.operationId, route.url);
  });
  for (const route of [adminServicesRoute, adminOperationsRoute])
    await app.register(route, { prefix: "/api" });
  await app.ready();
  const transport = administrationSdkFetch(app, { remoteAddress: "198.51.100.8" });
  vi.stubGlobal("fetch", transport);
  const client = createApiClient({ baseUrl: "https://app.test", credentials: "include" });
  return {
    app,
    registered,
    options: { client, timeoutMs: 30000 },
    close: async () => {
      limiter.destroy();
      await app.close();
    },
  };
}

describe("actual service producers through final exported SDK", () => {
  it("keeps configured deployment identity while the host snapshot is unavailable", async () => {
    vi.stubEnv("OPS_AGENT_URL", "http://ops-agent:3000");
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", "/unavailable/token");
    dockerAvailable.mockResolvedValue(false);
    const { options, close } = await wire();
    try {
      expect(await sdk.getAdminDeployment(options)).toMatchObject({
        status: 200,
        data: { selfHosted: true, dockerAvailable: false, hostControlConfigured: true },
      });
    } finally {
      await close();
      vi.unstubAllEnvs();
    }
  });

  it("exports every registered service-family method", async () => {
    const { registered, close } = await wire();
    try {
      const dedicated = new Set([
        ...Object.keys(cacheAdminOperations), // Scoped route/SDK/real Valkey coverage is dedicated.
        ...Object.keys(providerHealthAdminOperations), // admin-provider-health.test.ts
        ...Object.keys(platformAdminOperations),
        // Settings, logs, audit, system and coverage producers have their own route suites.
        ...Object.keys(settingsAdminOperations),
        ...Object.keys(auditAdminOperations),
        ...Object.keys(systemAdminOperations),
        ...Object.keys(coverageAdminOperations),
        "downloadAdminServiceBackup", // admin-backup-transfer.test.ts
      ]);
      expect([...registered.keys()].sort()).toEqual(
        Object.keys(serviceAdminOperations)
          .filter((id) => !dedicated.has(id))
          .sort(),
      );
      for (const [id, contract] of Object.entries(serviceAdminOperations)) {
        expect(sdk).toHaveProperty(id, expect.any(Function));
        if (!dedicated.has(id)) expect(registered.get(id)).toBe(contract.path);
      }
    } finally {
      await close();
    }
  });
  it("forwards only bounded OSM pagination through the actual route and generated SDK", async () => {
    const { options, close } = await wire();
    try {
      const result = await sdk.getAdminServiceData({ osmLimit: 2, osmOffset: 50 }, options);
      expect(result.status).toBe(200);
      expect(inspectInventory).toHaveBeenLastCalledWith({ osmLimit: 2, osmOffset: 50 });
      const before = execute.mock.calls.length;
      expect((await sdk.getAdminServiceData({ osmLimit: 501 }, options)).status).toBe(400);
      expect(execute.mock.calls.length).toBe(before);
    } finally {
      await close();
    }
  });

  it("preserves complete manifests, omitted defaults, configuration, timestamps and inventory", async () => {
    const { options, close } = await wire();
    try {
      const detail = await sdk.getAdminService("motis", options);
      expect(detail).toMatchObject({ status: 200, data: { ...service, status: "running" } });
      if (detail.status === 200) expect(detail.data.manifest).toEqual(service.manifest);
      const config = await sdk.getAdminServiceConfig("motis", options);
      expect(config).toMatchObject({
        status: 200,
        data: {
          schema: service.manifest.configSchema,
          resolvedConfig: { API_KEY: { value: "***", source: "env" } },
        },
      });
      expect(JSON.stringify(config)).not.toContain("synthetic-secret");
      expect(await sdk.getAdminServiceCredentials("motis", options)).toMatchObject({
        status: 200,
        data: {
          credentials: [
            {
              key: "API_KEY",
              envVar: "SERVICE_MOTIS_API_KEY",
              setup: { url: "https://example.test/setup" },
            },
          ],
        },
      });
      expect(await sdk.getAdminServiceData(undefined, options)).toMatchObject({
        status: 200,
        data: { ...serviceDataFixture, fetchedAt: expect.any(String) },
      });
      expect(await sdk.listAdminServiceBackups(options)).toMatchObject({
        status: 200,
        data: {
          root: "host-managed",
          warnings: ["1 backup entry could not be validated"],
          invalidEntryCount: 1,
          backups: [
            {
              name: "nightly",
              serviceCount: 2,
              volumeCount: 3,
              totalBytes: 42,
              release: "1.2.3",
            },
          ],
        },
      });
    } finally {
      await close();
    }
  });
  it("executes every remaining synchronous and accepted operation once without retry or job cancellation", async () => {
    const { options, close } = await wire();
    try {
      const calls = [
        () => sdk.listAdminServices(options),
        () => sdk.getAdminDeployment(options),
        () => sdk.getAdminServiceSelection(options),
        () => sdk.listAdminOperations(options),
        () => sdk.previewAdminOperation("download-fonts", null, options),
        () => sdk.runAdminOperation("download-fonts", undefined, options),
        () => sdk.getAdminSharedMobility(options),
      ];
      for (const [index, call] of calls.entries())
        expect((await call()).status, `call ${index}`).toBe(200);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(cancelJob).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
  it("preserves real CSRF, parser/auth and rate floor precedence", async () => {
    const { app, close } = await wire(2);
    try {
      const input = {
        method: "POST" as const,
        url: "/api/admin/operations/download-fonts/run",
        remoteAddress: "198.51.100.8",
        payload: {},
      };
      expect(
        (
          await app.inject({
            ...input,
            headers: { cookie: "session=synthetic", origin: "https://evil.test" },
          })
        ).statusCode,
      ).toBe(403);
      expect(requireAdmin).not.toHaveBeenCalled();
      requireAdmin.mockRejectedValueOnce(Object.assign(Error("Denied"), { statusCode: 401 }));
      expect((await app.inject(input)).statusCode).toBe(401);
      expect(
        (
          await app.inject({
            ...input,
            payload: "{",
            headers: { "content-type": "application/json" },
          })
        ).statusCode,
      ).toBe(400);
      const limited = await app.inject(input);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toMatch(/^\d+$/);
      expect(limited.json()).toMatchObject({
        error: "Too many requests",
        retryAfter: expect.any(Number),
      });
      expect(apply).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
  it("keeps the unknown-ID-first gate", async () => {
    const { app, close } = await wire();
    try {
      const unknown = await app.inject({
        headers: { "idempotency-key": "route-retained-mutation-fixture-0001" },
        method: "POST",
        url: "/api/admin/operations/missing/run",
        payload: [1],
      });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: "Unknown operation" });
    } finally {
      await close();
    }
  });
});

it("retains structured domain failures through SDK validation", async () => {
  const { options, close } = await wire();
  try {
    expect(
      await sdk.previewAdminOperation("download-osm", { region: "../bad" }, options),
    ).toMatchObject({
      status: 400,
      data: {
        error: expect.any(String),
        issues: expect.arrayContaining([{ path: expect.any(String), message: expect.any(String) }]),
      },
    });
    inspectInventory.mockImplementationOnce(() => {
      throw Error("synthetic-secret must be redacted");
    });
    const failed = await sdk.getAdminServiceData(undefined, options);
    expect(failed).toMatchObject({ status: 500, data: { error: "Service administration failed" } });
    expect(() => sdk.unwrapAdminResponse(failed)).toThrow("API request failed with status 500");
    expect(JSON.stringify(failed)).not.toContain("synthetic-secret");
    execute.mockImplementationOnce(async () => {
      throw Error("agent unavailable");
    });
    expect(await sdk.listAdminServices(options)).toMatchObject({
      status: 200,
      data: {
        acquisition: { state: "unavailable", reason: "ops_unavailable" },
        summary: { running: 0, stopped: 0, unknown: 1, total: 1 },
        services: [
          {
            status: "unknown",
          },
        ],
      },
    });
    expect(cancelJob).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await close();
  }
});

const loopbackFetch = globalThis.fetch;
it("retains registry-first selection failure", async () => {
  const { app, close } = await wire();
  try {
    registry.mockImplementationOnce(() => {
      throw Error("synthetic-secret");
    });
    const unavailable = await app.inject({
      method: "GET",
      url: "/api/admin/services/selection",
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body).not.toContain("synthetic-secret");
  } finally {
    await close();
  }
});

it("leaves accepted mutation jobs running after the HTTP observer disconnects", async () => {
  const { app, close } = await wire();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  writeAuditLog.mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
  });
  try {
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    const pending = loopbackFetch(`${baseUrl}/api/admin/operations/download-fonts/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "observer-disconnect-action-0001",
      },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
    await entered.promise;
    controller.abort();
    await expect(pending).rejects.toThrow();
    gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(cancelJob).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    await close();
  }
});

it.each([
  "setAdminServiceSelection",
  "startAdminCompose",
  "stopAdminCompose",
  "pullAdminServiceImages",
  "runAdminServiceAction",
  "runAdminServicesBulkAction",
  "listAdminServicePresets",
  "updateAdminServiceConfig",
])("does not export %s from the Admin client", (name) => {
  expect(sdk).not.toHaveProperty(name);
});

it("keeps parser 413/415 and forbidden malformed JSON envelopes serialized before domain effects", async () => {
  const { app, close } = await wire();
  try {
    const headers = { "content-type": "application/json" };
    requireAdmin.mockRejectedValueOnce(
      Object.assign(Error("Authentication required"), { statusCode: 401 }),
    );
    const anonymous = await app.inject({
      method: "POST",
      url: "/api/admin/services/backups/nightly/copy",
      headers,
      payload: JSON.stringify({ name: "x".repeat(9000) }),
    });
    expect(anonymous.statusCode).toBe(401);
    requireAdmin.mockClear();
    const oversized = await app.inject({
      method: "POST",
      url: "/api/admin/services/backups/nightly/copy",
      headers,
      payload: JSON.stringify({ name: "x".repeat(9000) }),
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toMatchObject({ statusCode: 413, message: expect.any(String) });
    const unsupported = await app.inject({
      method: "POST",
      url: "/api/admin/services/backups/nightly/copy",
      headers: { "content-type": "application/octet-stream" },
      payload: "data",
    });
    expect(unsupported.statusCode).toBe(415);
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/admin/services/backups/nightly/copy",
      headers: { ...headers, cookie: "session=synthetic", origin: "https://evil.test" },
      payload: "{",
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: "Forbidden" });
    // The authenticated parser failures reached the administrator check; the
    // cross-site request never did.
    expect(requireAdmin).toHaveBeenCalledTimes(2);
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it("has no SDK operation to replace the live database or change the local backup store", () => {
  for (const operation of [
    "restoreAdminServiceBackup",
    "createAdminServiceBackup",
    "deleteAdminServiceBackup",
    "verifyAdminServiceBackup",
    "previewAdminBackupPrune",
    "pruneAdminServiceBackups",
  ])
    expect(sdk).not.toHaveProperty(operation);
});

it("retains public corrupt backup metadata", async () => {
  (await import("../../services/backup-status")).invalidateBackupInventory();
  const { options, close } = await wire();
  const corrupt = {
    backupId: "broken",
    createdAt: "2026-10-21T00:00:00Z",
    serviceCount: 0,
    volumeCount: 0,
    totalBytes: 0,
    corrupt: true,
    corruptReason: "invalid_manifest" as const,
  };
  try {
    execute.mockResolvedValueOnce({
      execution: "sync",
      kind: "backup.list",
      value: { backups: [corrupt], warningCount: 1, ...backupListing() },
    });
    expect(await sdk.listAdminServiceBackups(options)).toMatchObject({
      status: 200,
      data: {
        backups: [
          {
            name: "broken",
            createdAt: corrupt.createdAt,
            serviceCount: 0,
            volumeCount: 0,
            totalBytes: 0,
            corrupt: true,
            corruptReason: "invalid_manifest",
          },
        ],
      },
    });
  } finally {
    await close();
  }
});

it("serves the backup status and the extended backup listing through the SDK", async () => {
  (await import("../../services/backup-status")).invalidateBackupInventory();
  const { options, close } = await wire();
  const missingFile = {
    backupId: "broken",
    createdAt: "2026-10-20T00:00:00Z",
    serviceCount: 0,
    volumeCount: 0,
    totalBytes: 0,
    corrupt: true,
    corruptReason: "missing_file" as const,
  };
  const checks = { integrity: { at: "2026-10-21T01:00:00.000Z", ok: true }, restoreTest: null };
  const [nightly] = backupInventory.backups;
  assert.isDefined(nightly);
  execute.mockImplementation(async (operation, executeOptions) => {
    if (operation.kind === "host.storage.inspect")
      return {
        execution: "sync",
        kind: operation.kind,
        value: {
          measuredAt: "2026-10-21T02:00:00.000Z",
          filesystems: [
            {
              id: "data",
              totalBytes: 100,
              freeBytes: 50,
              totalInodes: null,
              freeInodes: null,
              sharedWith: ["backups", "state", "docker"],
              level: "ok",
            },
          ],
        },
      };
    if (operation.kind === "backup.list")
      return {
        execution: "sync",
        kind: operation.kind,
        value: {
          ...backupInventory,
          instanceId: "11111111-1111-4111-8111-111111111111",
          backups: [
            {
              ...nightly,
              labels: { "openmapx.purpose": "scheduled" },
              components: [
                { kind: "database", serviceId: "postgis", sizeBytes: 42, sha256: "b".repeat(64) },
              ],
              checks,
            },
            missingFile,
          ],
          importLeftovers: [".import-0123456789abcdef"],
          lastPrune: { at: "2026-10-21T03:00:00.000Z", ok: true },
        },
      };
    return executeDefault(operation, executeOptions);
  });
  try {
    expect(await sdk.listAdminServiceBackups(options)).toMatchObject({
      status: 200,
      data: {
        backups: [
          {
            name: "nightly",
            purpose: "scheduled",
            scope: "instance",
            components: [{ kind: "database", serviceId: "postgis", sizeBytes: 42 }],
            checks,
            restorable: true,
            extensions: [],
          },
          { name: "broken", corrupt: true, corruptReason: "missing_file" },
        ],
        importLeftovers: [".import-0123456789abcdef"],
        retentionDays: 30,
      },
    });
    expect(await sdk.getAdminBackupStatus(options)).toEqual(
      expect.objectContaining({
        status: 200,
        data: {
          lastSucceededAt: "2026-10-21T00:00:00Z",
          lastInstanceBackupAt: "2026-10-21T00:00:00Z",
          lastFailedAt: null,
          lastRun: null,
          scheduleEnabled: true,
          scheduleTime: "04:00",
          nextScheduledAt: expect.stringMatching(/T04:00:00\.000Z$/),
          backupsFilesystem: { freeBytes: 50, totalBytes: 100, level: "ok" },
          lastPrune: { at: "2026-10-21T03:00:00.000Z", ok: true },
          // The newest instance backup is from October 2026, far behind the clock.
          stale: expect.objectContaining({ severity: "critical" }),
          slotHolder: null,
          verifying: false,
          verifyWeekly: true,
          lastRestoreTest: null,
          count: 1,
          totalBytes: 42,
          inventoryAvailable: true,
          newestOffHostCopyAt: null,
          encryption: null,
          target: null,
        },
      }),
    );
  } finally {
    await close();
  }
});

vi.mock("../../services/settings", async (actual) => {
  const original = await actual<typeof import("../../services/settings")>();
  const backupSettings: Record<string, unknown> = {
    "backups.scheduleEnabled": true,
    "backups.scheduleTime": "04:00",
    "backups.keepLocal": 7,
    "backups.keepOffHost": 30,
    "backups.verifyWeekly": true,
  };
  return {
    ...original,
    resolveSettingValues: async (keys: string[]) =>
      keys.every((key) => key in backupSettings)
        ? Object.fromEntries(keys.map((key) => [key, backupSettings[key]]))
        : original.resolveSettingValues(keys as never),
  };
});

vi.mock("../../services/backup-job-reads", () => ({
  SCHEDULED_RUNS_READ: 8,
  readActiveBackupJob: async () => null,
  readLastCreateRun: async () => null,
  readLastFailedCreateAt: async () => null,
  readStaleFallbackSince: async () => null,
  readRecentScheduledRuns: async () => [],
}));

vi.mock("../../services/retained-maintenance-job", async (actual) => ({
  ...(await actual<typeof import("../../services/retained-maintenance-job")>()),
  lookupMaintenanceJob: vi.fn(async () => null),
}));

const inspectInventory = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/data-manager-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/data-manager-sdk")>()),
  inspectDataInventory: (query: unknown) => {
    inspectInventory(query);
    return Promise.resolve({ status: 200, data: serviceDataFixture });
  },
}));
