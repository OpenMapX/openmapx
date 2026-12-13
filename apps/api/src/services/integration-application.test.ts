import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import { services } from "@openmapx/core/server";
import Fastify from "fastify";
import {
  afterAll,
  afterEach,
  it as base,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { ownedServiceHost } from "../../../ops-agent/src/__fixtures__/owned-service-host";
import { openOpsJobJournal } from "../../../ops-agent/src/journal";
import { buildOpsAgentServer } from "../../../ops-agent/src/server";
import { TEST_ADMIN_COOKIE } from "../test/admin-session";
import { mockAdminSession } from "../test/auth";
import { createConfigurationPostgresFixture } from "../test/configuration-postgres-fixture";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const ADMIN_ID = mockAdminSession().user.id;
const NOT_APPLIED =
  "This binding was not applied. Nothing was saved, and the previous service is still in use.";

const state = vi.hoisted(() => ({
  fixture: null as unknown as Awaited<ReturnType<typeof createConfigurationPostgresFixture>>,
  root: "",
}));
vi.mock("../db", () => ({
  get db() {
    return state.fixture.db;
  },
  get sql() {
    return state.fixture.sql;
  },
}));
vi.mock("@openmapx/core/server", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => state.root,
}));
// Infrastructure-only ports. The routes, job runner, SQL writer, integration
// host staging and swap, service registry and, where used, the agent are actual.
vi.mock("../redis", () => ({ redis: null }));
vi.mock("../utils/require-admin", async (actual) =>
  (await import("../test/admin-session")).testAdminSessionModule(await actual()),
);
vi.mock("./attribution", () => ({
  AttributionIndex: {
    init: async () => ({ setIntegrationManifests() {}, reload: async () => {}, close() {} }),
  },
  defaultMotisLicenseFile: () => null,
  getAttributionIndex: () => null,
  setAttributionIndex() {},
}));
vi.mock("./provider-health/registry", () => ({
  getProviderHealth: () => null,
  ProviderHealth: { init: async () => ({ close() {} }) },
  setProviderHealth() {},
}));
vi.mock("./integration-health", () => ({
  executeAllIntegrationHealthChecks: async () => [],
  getCachedIntegrationHealthSnapshot: () => ({ updatedAt: null, results: [] }),
}));

const g = globalThis as {
  __omxBindingDuringSetup?: () => Promise<void>;
  __omxRefusedService?: string;
};
const PROVIDERS = ["motis", "engine-b"];

function writeService(root: string, id: string, port: number | null = 8080) {
  const directory = join(root, "services", id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "service.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      provides: ["routing-engine", "unused-capability"],
      container: { image: `example/${id}`, tag: "1", ...(port ? { expose: [port] } : {}) },
    }),
  );
}

describe("binding change preparation", () => {
  const row = {
    integrationId: "example",
    capability: "osm-query",
    serviceId: "overpass",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ownerExtensionId: null,
    _rowVersion: "1",
  };
  async function prepare(bindingRows: (typeof row)[], change: Record<string, unknown>) {
    const context = await import("./administrative-configuration-context");
    const read = context.openAdministrativeConfigurationRead({
      services: [{ enabled: true, manifest: { id: "overpass", provides: ["osm-query"] } }],
      integrations: [
        {
          id: "example",
          enabled: true,
          directory: "/x",
          manifest: { id: "example", requires: [{ capability: "osm-query", optional: true }] },
        },
      ],
      env: {},
      serviceRows: [],
      integrationRows: [],
      serviceSecretRows: [],
      integrationSecretRows: [],
      bindingRows,
      bindingRevisionRows: [],
    } as never);
    const { prepareBindingChange } = await import("./integration-application");
    return context.withAdministrativeConfigurationReadScope(read, async () =>
      prepareBindingChange(read, { integrationId: "example", capability: "osm-query", ...change }),
    );
  }

  test("refuses a platform-ordered binding and still allows removing an obsolete one", async () => {
    const { bindingState } = await import("./integration-binding-state");
    const empty = bindingState("example", [], []),
      before = bindingState("example", [row], []);
    await expect(
      prepare([], {
        serviceId: "overpass",
        expectedServiceId: null,
        expectedRevision: empty.revision,
      }),
    ).rejects.toMatchObject({ code: "BINDING_PLATFORM_ORDERED" });
    const prepared = await prepare([row], {
      serviceId: null,
      expectedServiceId: "overpass",
      expectedRevision: before.revision,
    });
    expect(prepared.overlay.changes).toMatchObject([
      { capability: "osm-query", serviceId: null, desiredRevision: empty.desiredRevision },
    ]);
  });
});

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "capability bindings with migrated PostgreSQL and no host agent",
  () => {
    let migrated: Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
      api: ReturnType<typeof Fastify>;
    const headers = { cookie: TEST_ADMIN_COOKIE, "user-agent": "binding-fixture" };
    beforeAll(async () => {
      migrated = await createMigratedPostgresFixture();
    }, 90000);
    afterAll(async () => {
      await migrated?.stop();
    });

    async function startApi() {
      const server = Fastify();
      await server.register((await import("../routes/integrations")).integrationsRoute, {
        prefix: "/api",
      });
      await (await import("../integration-host")).initIntegrations(server, [
        { directory: join(state.root, "integrations"), isBuiltIn: true },
      ]);
      await (await import("../routes/admin-capability-bindings")).registerCapabilityBindingRoutes(
        server,
      );
      await server.ready();
      return server;
    }
    async function enableProviders(ids: string[]) {
      (await import("./service-registry")).getServiceRegistry().applyEnabledIds(new Set(ids));
    }

    beforeEach(async () => {
      vi.stubEnv("BETTER_AUTH_SECRET", "binding-owned-synthetic-auth-secret-only");
      vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
      vi.stubEnv("OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL", migrated.connectionUri);
      vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x71).toString("base64url"));
      vi.stubEnv(services.APPLIED_SERVICES_ENV, PROVIDERS.join(","));
      // No operations agent is configured, and any attempt to reach one fails the test.
      vi.stubEnv("OPS_AGENT_URL", "");
      vi.stubEnv("OPS_AGENT_TOKEN_FILE", "");
      const ops = await import("./ops-client");
      vi.spyOn(ops, "createApiOpsClient").mockImplementation(() => {
        throw Error("The host agent must not take part in binding changes");
      });
      state.fixture = await createConfigurationPostgresFixture();
      state.root = mkdtempSync(join(tmpdir(), "omx-binding-"));
      for (const id of PROVIDERS) writeService(state.root, id);
      const directory = join(state.root, "integrations", "binding-test");
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, "manifest.json"),
        JSON.stringify({
          id: "binding-test",
          version: "1.0.0",
          author: "Synthetic fixture",
          license: "MIT",
          domains: ["knowledge"],
          quality: "built-in",
          requires: [{ capability: "routing-engine" }],
          backend: { routes: true },
        }),
      );
      writeFileSync(
        join(directory, "index.ts"),
        [
          "export async function setup(ctx) {",
          "  await globalThis.__omxBindingDuringSetup?.();",
          "  const captured = ctx.getRequiredService('routing-engine');",
          "  if (captured && captured.serviceId === globalThis.__omxRefusedService)",
          "    throw new Error('synthetic provider refusal');",
          "  ctx.registerRoute('GET', '/bound', async (_req, reply) =>",
          "    reply.send({ serviceId: captured?.serviceId ?? null, url: captured?.url ?? null }));",
          "}",
        ].join("\n"),
      );
      await state.fixture
        .sql`INSERT INTO capability_binding(integration_id,capability,service_id) VALUES ('binding-test','routing-engine','motis')`;
      await (await import("./service-registry")).initServiceRegistry();
      // The registry keeps an applied selection between tests; start each from both.
      await enableProviders(PROVIDERS);
      api = await startApi();
    }, 60000);

    afterEach(async () => {
      delete g.__omxBindingDuringSetup;
      delete g.__omxRefusedService;
      vi.restoreAllMocks();
      await (await import("../integration-host")).shutdownIntegrations();
      await api?.close();
      await state.fixture?.stop();
      rmSync(state.root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    async function bound() {
      return (await api.inject("/api/integrations/binding-test/bound")).json().serviceId;
    }
    async function desired() {
      const response = await api.inject({
        url: "/api/admin/integrations/binding-test/bindings",
        headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    }
    async function change(
      method: "POST" | "DELETE",
      body: Record<string, unknown>,
      key = randomUUID(),
      capability = "routing-engine",
    ) {
      (await import("../utils/rate-limit")).serviceActionLimit.reset();
      return api.inject({
        method,
        url: `/api/admin/integrations/binding-test/bindings/${capability}`,
        headers: { ...headers, "idempotency-key": key },
        payload: body,
      });
    }
    const toB = (current: { revision: string }, expectedServiceId = "motis") => ({
      serviceId: "engine-b",
      expectedServiceId,
      expectedRevision: current.revision,
    });
    async function rows() {
      const sql = state.fixture.sql;
      return {
        bindings: await sql`SELECT service_id FROM capability_binding`,
        receipts: await sql`SELECT * FROM integration_application_receipt`,
        audit:
          await sql`SELECT action, details, actor_user_id, user_agent FROM admin_audit_log ORDER BY created_at`,
      };
    }

    test("reports an active service when an older extension version left an undeclared binding", async () => {
      await state.fixture
        .sql`INSERT INTO capability_binding(integration_id,capability,service_id) VALUES ('binding-test','former-engine','retired')`;
      const response = await change("POST", toB(await desired()));
      expect(response.statusCode, response.body).toBe(200);
      expect(await bound()).toBe("engine-b");
      expect(response.json()).toMatchObject({ runtime: "applied" });
    });

    test("saves and activates a binding, replays it, refuses a stale revision, survives a restart and unbinds to automatic selection", async () => {
      const ops = await import("./ops-client"),
        host = await import("../integration-host"),
        reload = vi.spyOn(host, "reloadIntegrations");
      expect(await bound()).toBe("motis");
      const before = await desired(),
        key = randomUUID();
      const result = await change("POST", toB(before), key);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({
        operationId: expect.any(String),
        integrationId: "binding-test",
        desiredRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
        database: "retained",
        runtime: "applied",
        runtimeGenerationId: expect.any(String),
      });
      expect(await bound()).toBe("engine-b");
      expect((await change("POST", toB(before), key)).json()).toEqual(result.json());
      expect(reload).toHaveBeenCalledTimes(1);

      const staleKey = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const stale = await change("POST", { ...toB(before), serviceId: "motis" }, staleKey);
        expect(stale.statusCode, stale.body).toBe(409);
        expect(stale.json()).toMatchObject({ code: "BINDING_VERSION_CONFLICT" });
      }
      const current = await desired();
      expect(current).toMatchObject({
        bindings: [{ capability: "routing-engine", serviceId: "engine-b" }],
        desiredRevision: result.json().desiredRevision,
        runtime: { bindings: { "routing-engine": "engine-b" } },
        lastApplication: result.json(),
      });
      const [job] = await state.fixture
        .sql`SELECT id, status FROM admin_job WHERE type='integration.binding.apply' AND result ? 'integrationSettings'`;
      const saved = await rows();
      expect(saved.receipts).toHaveLength(1);
      expect(itemAt(saved.receipts, 0)).toMatchObject({
        operation_id: result.json().operationId,
        actor_user_id: ADMIN_ID,
        service_id: "engine-b",
        candidate_id: job?.id,
        result: result.json(),
      });
      expect(job?.status).toBe("succeeded");
      expect(saved.audit).toEqual([
        {
          action: "integration.binding.set",
          details: {
            capability: "routing-engine",
            previousServiceId: "motis",
            serviceId: "engine-b",
            operationDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
          actor_user_id: ADMIN_ID,
          user_agent: "binding-fixture",
        },
      ]);

      await host.shutdownIntegrations();
      await api.close();
      api = await startApi();
      expect(await bound()).toBe("engine-b");

      // With one provider left, removing the binding selects it automatically.
      await enableProviders(["engine-b"]);
      const removed = await change("DELETE", {
        expectedServiceId: "engine-b",
        expectedRevision: current.revision,
      });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json()).toMatchObject({ database: "retained", runtime: "applied" });
      expect(await desired()).toMatchObject({
        bindings: [],
        runtime: { bindings: { "routing-engine": "engine-b" } },
        lastApplication: removed.json(),
      });
      expect((await rows()).audit.map((row) => row.action)).toEqual([
        "integration.binding.set",
        "integration.binding.remove",
      ]);
      expect(ops.createApiOpsClient).not.toHaveBeenCalled();
    }, 90000);

    test("refuses a binding the integration does not start with, saving nothing and keeping the previous provider", async () => {
      const host = await import("../integration-host"),
        serving = host.getIntegration("binding-test"),
        before = await desired(),
        key = randomUUID();
      g.__omxRefusedService = "engine-b";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await change("POST", toB(before), key);
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toEqual({ error: NOT_APPLIED });
      }
      // A generation that cannot be staged at all is refused the same way.
      const bindings = await import("./capability-bindings");
      vi.spyOn(bindings, "loadAllBindingsByIntegration").mockRejectedValueOnce(
        Error("Synthetic unavailable binding query"),
      );
      const unstaged = await change("POST", toB(before));
      expect(unstaged.statusCode, unstaged.body).toBe(409);
      expect(host.getIntegration("binding-test")).toBe(serving);
      expect(await bound()).toBe("motis");
      expect((await desired()).revision).toBe(before.revision);
      const unchanged = await rows();
      expect(unchanged.receipts).toHaveLength(0);
      expect(unchanged.audit).toHaveLength(0);
      const jobs = await state.fixture.sql`SELECT status, result FROM admin_job`;
      expect(jobs).toHaveLength(2);
      for (const job of jobs)
        expect(job).toMatchObject({
          status: "failed",
          result: { integrationSettings: { outcome: "not_applied" } },
        });

      delete g.__omxRefusedService;
      const accepted = await change("POST", toB(before));
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json().runtime).toBe("applied");
      expect(await bound()).toBe("engine-b");
    }, 90000);

    test.each([
      [
        "receipt",
        "ALTER TABLE integration_application_receipt ADD CONSTRAINT refuse CHECK (capability <> 'routing-engine')",
      ],
      [
        "audit",
        "ALTER TABLE admin_audit_log ADD CONSTRAINT refuse CHECK (action <> 'integration.binding.set')",
      ],
    ])(
      "rolls back the binding, its revision and receipt together when the %s cannot be saved",
      async (_name, constraint) => {
        const before = await desired();
        await state.fixture.sql.unsafe(constraint);
        const refused = await change("POST", toB(before));
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toEqual({ error: NOT_APPLIED });
        expect((await desired()).revision).toBe(before.revision);
        expect(await state.fixture.sql`SELECT * FROM integration_binding_revision`).toHaveLength(0);
        const unchanged = await rows();
        expect(unchanged.bindings).toEqual([{ service_id: "motis" }]);
        expect(unchanged.receipts).toHaveLength(0);
        expect(unchanged.audit).toHaveLength(0);
        expect(await bound()).toBe("motis");
      },
      90000,
    );

    test.each([
      ["unused-capability", "BINDING_CAPABILITY_NOT_DECLARED"],
      ["routing-engine", "BINDING_SERVICE_UNAVAILABLE"],
    ])(
      "refuses %s before changing the binding when the capability is undeclared or the provider disabled",
      async (capability, code) => {
        if (capability === "routing-engine") await enableProviders(["motis"]);
        const before = await desired();
        const request = toB(before);
        const key = randomUUID();
        const refused = await change("POST", request, key, capability);
        expect(refused.statusCode, refused.body).toBe(400);
        expect(refused.json()).toMatchObject({ code });
        // A replay must reproduce the original refusal, even after re-enabling the service.
        if (capability === "routing-engine") await enableProviders(PROVIDERS);
        const replay = await change("POST", request, key, capability);
        expect(replay.statusCode, replay.body).toBe(400);
        expect(replay.json()).toEqual(refused.json());
        expect((await desired()).revision).toBe(before.revision);
        expect(await bound()).toBe("motis");
        expect(await rows()).toEqual({
          bindings: [{ service_id: "motis" }],
          receipts: [],
          audit: [],
        });
      },
      90000,
    );

    test("refuses an advertised provider without an endpoint even when setup tolerates a missing service", async () => {
      writeService(state.root, "engine-b", null);
      await (await import("./service-registry")).initServiceRegistry();
      const before = await desired();
      const result = await change("POST", toB(before));
      expect(result.statusCode, result.body).toBe(400);
      expect(result.json()).toMatchObject({ code: "BINDING_SERVICE_UNAVAILABLE" });
      expect((await desired()).revision).toBe(before.revision);
      expect(await bound()).toBe("motis");
      expect(await rows()).toEqual({
        bindings: [{ service_id: "motis" }],
        receipts: [],
        audit: [],
      });
    });

    test("refuses a binding whose rows or service changed while its generation was staged", async () => {
      const before = await desired(),
        key = randomUUID();
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        await state.fixture
          .sql`UPDATE capability_binding SET updated_at=now() WHERE integration_id='binding-test'`;
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const raced = await change("POST", toB(before), key);
        expect(raced.statusCode, raced.body).toBe(409);
        expect(raced.json()).toMatchObject({ code: "BINDING_VERSION_CONFLICT" });
      }
      const current = await desired();
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        await enableProviders(["motis"]);
      };
      const disabled = await change("POST", toB(current));
      expect(disabled.statusCode, disabled.body).toBe(409);
      expect(await bound()).toBe("motis");
      const unchanged = await rows();
      expect(unchanged.bindings).toEqual([{ service_id: "motis" }]);
      expect(unchanged.receipts).toHaveLength(0);
      expect(unchanged.audit).toHaveLength(0);
    }, 90000);

    test("fences an extension writer before reading its settings for the final comparison", async () => {
      const settings = await import("./extension-setting-rows");
      const read = settings.readCurrentExtensionSettingRows;
      let collision: string | undefined;
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        vi.spyOn(settings, "readCurrentExtensionSettingRows").mockImplementationOnce(async (tx) => {
          const rows = await read(tx);
          try {
            await state.fixture.sql.begin(async (other) => {
              await other`LOCK TABLE extension_setting IN ROW EXCLUSIVE MODE NOWAIT`;
            });
            collision = "concurrent write allowed";
          } catch (error) {
            collision = (error as { code?: string }).code;
          }
          return rows;
        });
      };
      const result = await change("POST", toB(await desired()));
      expect(result.statusCode, result.body).toBe(200);
      expect(collision).toBe("55P03");
    });

    test("cancels a staged binding before saving without an operations agent", async () => {
      const { jobRunner } = await import("./job-runner");
      let cancellation: Awaited<ReturnType<typeof jobRunner.requestCancellation>> | undefined;
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        const job = itemAt(await state.fixture.sql`SELECT id FROM admin_job`, 0);
        cancellation = await jobRunner.requestCancellation(job.id);
      };
      const request = toB(await desired()),
        key = randomUUID();
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await change("POST", request, key);
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toEqual({ error: NOT_APPLIED });
      }
      expect(cancellation).toBe(true);
      expect(await state.fixture.sql`SELECT status FROM admin_job`).toEqual([
        { status: "cancelled" },
      ]);
      expect((await import("./ops-client")).createApiOpsClient).not.toHaveBeenCalled();
      expect(await rows()).toEqual({
        bindings: [{ service_id: "motis" }],
        receipts: [],
        audit: [],
      });
      expect(await bound()).toBe("motis");
    });

    test("refuses an automatic choice if the available providers change during staging", async () => {
      const before = await desired();
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        await enableProviders(["motis"]);
      };
      const refused = await change("DELETE", {
        expectedServiceId: "motis",
        expectedRevision: before.revision,
      });
      expect(refused.statusCode, refused.body).toBe(409);
      expect((await desired()).revision).toBe(before.revision);
      expect(await bound()).toBe("motis");
    });

    test("reports a refused swap even if the old endpoint has the same service ID", async () => {
      const before = await desired(),
        audit = await import("../utils/audit-log"),
        registry = await import("./service-registry"),
        record = audit.writeAuditLog;
      vi.spyOn(audit, "writeAuditLog").mockImplementationOnce(async (entry, tx) => {
        await record(entry, tx);
        writeService(state.root, "motis", 9090);
        await registry.initServiceRegistry();
      });
      const saved = await change("POST", { ...toB(before), serviceId: "motis" });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await api.inject("/api/integrations/binding-test/bound")).json().url).toMatch(
        /:8080$/,
      );
      expect(saved.json()).toMatchObject({ database: "retained", runtime: "failed" });
    });

    test("keeps a saved binding and reports it not active when the generation cannot replace the serving one", async () => {
      const before = await desired(),
        audit = await import("../utils/audit-log"),
        registry = await import("./service-registry"),
        record = audit.writeAuditLog;
      // A registry refresh moves the bound service after the save committed
      // and before the staged generation starts serving.
      vi.spyOn(audit, "writeAuditLog").mockImplementationOnce(async (entry, tx) => {
        await record(entry, tx);
        writeService(state.root, "engine-b", 9090);
        await registry.initServiceRegistry();
      });
      const saved = await change("POST", toB(before));
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({
        database: "retained",
        runtime: "failed",
        reason: "reload_failed",
        runtimeGenerationId: before.runtime.generationId,
      });
      expect(await bound()).toBe("motis");
      const current = await desired();
      expect(current).toMatchObject({
        bindings: [{ capability: "routing-engine", serviceId: "engine-b" }],
        runtime: { bindings: { "routing-engine": "motis" } },
        lastApplication: saved.json(),
      });
      expect(
        itemAt(await state.fixture.sql`SELECT status, result FROM admin_job`, 0),
      ).toMatchObject({ status: "failed", result: { integrationSettings: { outcome: "saved" } } });
      // Applying the saved binding again stages it with the current endpoint.
      const retry = await change("POST", toB(current, "engine-b"));
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().runtime).toBe("applied");
      expect(await bound()).toBe("engine-b");
    }, 90000);

    test("retries observation after a read failure without saving or starting the provider twice", async () => {
      const before = await desired(),
        key = randomUUID(),
        reload = vi.spyOn(await import("../integration-host"), "reloadIntegrations");
      vi.spyOn(await import("./configuration-ownership-view"), "integrationOwnershipSnapshot")
        .mockRejectedValueOnce(Error("temporary observation failure"))
        .mockRejectedValueOnce(Error("another temporary observation failure"));
      for (let attempt = 0; attempt < 2; attempt++) {
        const interrupted = await change("POST", toB(before), key);
        expect(interrupted.statusCode, interrupted.body).toBe(503);
        expect(await bound()).toBe("engine-b");
        await state.fixture.sql`UPDATE admin_job SET
          protocol=jsonb_set(protocol,'{observationLeaseUntil}',to_jsonb('2000-01-01T00:00:00.000Z'::text)),
          result=jsonb_set(result,'{observation,nextCheckAt}',to_jsonb('2000-01-01T00:00:00.000Z'::text))`;
      }
      // Recording the observation no longer authorizes a save or a swap.
      // It should be possible during an unrelated extension settings write.
      const result = await state.fixture.sql.begin(async (other) => {
        await other`LOCK TABLE extension_setting IN ROW EXCLUSIVE MODE NOWAIT`;
        return change("POST", toB(before), key);
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ database: "retained", runtime: "applied" });
      expect(reload).toHaveBeenCalledTimes(1);
      const saved = await rows();
      expect(saved.audit).toHaveLength(1);
      expect(saved.receipts).toHaveLength(1);
      expect(itemAt(saved.receipts, 0).result).toEqual(result.json());
    }, 90000);

    test.each(["unchanged", "replaced", "fallback"])(
      "observes a saved binding after an interrupted report without staging it again (%s)",
      async (scenario) => {
        const before = await desired(),
          key = randomUUID(),
          reload = vi.spyOn(await import("../integration-host"), "reloadIntegrations");
        await state.fixture.sql.unsafe(
          `CREATE FUNCTION refuse_report() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.result ? 'integrationSettings' THEN RAISE EXCEPTION 'synthetic report failure'; END IF; RETURN NEW; END $$`,
        );
        await state.fixture.sql.unsafe(
          `CREATE TRIGGER refuse_report BEFORE UPDATE ON admin_job FOR EACH ROW EXECUTE FUNCTION refuse_report()`,
        );
        const interrupted = await change("POST", toB(before), key);
        expect(interrupted.statusCode, interrupted.body).toBe(503);
        expect(await bound()).toBe("engine-b");
        expect(reload).toHaveBeenCalledTimes(1);
        const { jobRunner } = await import("./job-runner");
        const job = itemAt(await state.fixture.sql`SELECT id FROM admin_job`, 0);
        // The saved binding is fenced against cancellation.
        expect(await jobRunner.requestCancellation(job.id)).toBe("running-reload");
        await state.fixture.sql.unsafe(`DROP TRIGGER refuse_report ON admin_job`);
        if (scenario === "fallback") {
          await (await import("../integration-host")).shutdownIntegrations();
          await api.close();
          await enableProviders(["motis"]);
          api = await startApi();
          expect(await bound()).toBe("motis");
        } else if (scenario === "replaced") {
          const newer = await change("POST", {
            serviceId: "motis",
            expectedServiceId: "engine-b",
            expectedRevision: (await desired()).revision,
          });
          expect(newer.statusCode, newer.body).toBe(200);
        }
        await state.fixture
          .sql`UPDATE admin_job SET protocol=jsonb_set(protocol,'{observationLeaseUntil}',to_jsonb('2000-01-01T00:00:00.000Z'::text)) WHERE id=${job.id}`;
        const recovered = await change("POST", toB(before), key);
        if (scenario === "replaced") {
          for (const response of [recovered, await change("POST", toB(before), key)]) {
            expect(response.statusCode, response.body).toBe(409);
            expect(response.json()).toMatchObject({ code: "BINDING_VERSION_CONFLICT" });
          }
          expect(await bound()).toBe("motis");
          expect(reload).toHaveBeenCalledTimes(2);
          return;
        }
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(recovered.json()).toMatchObject({
          database: "retained",
          runtime: scenario === "fallback" ? "failed" : "applied",
        });
        expect(reload).toHaveBeenCalledTimes(1);
        expect(await state.fixture.sql`SELECT id, status FROM admin_job`).toEqual([
          { id: job.id, status: scenario === "fallback" ? "failed" : "succeeded" },
        ]);
        const saved = await rows();
        expect(saved.audit).toHaveLength(1);
        expect(saved.receipts).toHaveLength(1);
        expect(itemAt(saved.receipts, 0).result).toEqual(recovered.json());
      },
      90000,
    );

    test("concludes a binding job the API stopped before saving as not applied", async () => {
      const before = await desired(),
        key = randomUUID(),
        { createDirectAdminOpsKey } = await import("./direct-ops-idempotency"),
        { apiKeyedDigest } = await import("./admin-job-digest");
      const input = {
        integrationId: "binding-test",
        capability: "routing-engine",
        ...toB(before),
      };
      const protocol = {
        execution: { owner: randomUUID(), version: 1 },
        observationLeaseUntil: "2000-01-01T00:00:00.000Z",
        immediate: {
          actorId: ADMIN_ID,
          intentDigest: apiKeyedDigest("immediate-configuration-intent", input),
          producer: "integration-settings",
        },
        handler: {
          _integrationSettings: {
            version: 1,
            integrationId: "binding-test",
            kind: "binding",
            phase: "staging",
          },
        },
      };
      await state.fixture.sql`INSERT INTO admin_job(type, status, started_at, payload, protocol)
        VALUES ('integration.binding.apply', 'running', now(), ${JSON.stringify({ operationKey: createDirectAdminOpsKey(ADMIN_ID, key) })}::jsonb, ${JSON.stringify(protocol)}::jsonb)`;
      const resumed = await change("POST", toB(before), key);
      expect(resumed.statusCode, resumed.body).toBe(409);
      expect(resumed.json()).toEqual({ error: NOT_APPLIED });
      expect(
        itemAt(await state.fixture.sql`SELECT status, result FROM admin_job`, 0),
      ).toMatchObject({
        status: "failed",
        result: { integrationSettings: { outcome: "not_applied" } },
      });
      expect(await bound()).toBe("motis");
      expect((await rows()).receipts).toHaveLength(0);
    }, 90000);

    test("refuses a concurrent request while busy, then rejects its stale revision on retry", async () => {
      const before = await desired(),
        competingKey = randomUUID(),
        competing = { ...toB(before), serviceId: "motis" };
      let busyStatus: number | undefined;
      g.__omxBindingDuringSetup = async () => {
        delete g.__omxBindingDuringSetup;
        busyStatus = (await change("POST", competing, competingKey)).statusCode;
      };
      const winner = await change("POST", toB(before));
      expect(busyStatus).toBe(503);
      expect(winner.json().runtime).toBe("applied");
      const stale = await change("POST", competing, competingKey);
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.json()).toMatchObject({ code: "BINDING_VERSION_CONFLICT" });
      expect(await bound()).toBe("engine-b");
      expect((await rows()).receipts).toHaveLength(1);
    }, 90000);

    test("keeps a disabled integration's binding pending instead of claiming an active provider", async () => {
      await state.fixture
        .sql`INSERT INTO integration_config (integration_id,config,created_at,updated_at) VALUES ('binding-test','{"enabled":false}'::jsonb,now(),now())`;
      await (await import("../integration-host")).reloadIntegrations();
      const before = await desired();
      expect(before.runtime).toBeNull();
      const result = await change("POST", toB(before));
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        database: "retained",
        runtime: "pending",
        reason: "integration_disabled",
        runtimeGenerationId: null,
      });
      expect((await desired()).bindings).toEqual([
        { capability: "routing-engine", serviceId: "engine-b" },
      ]);
    }, 90000);
  },
);

/** `withDataManager`: the host also installs the data manager, which owns transit credentials. */
const it = base.extend<{ withDataManager: boolean }>({ withDataManager: false });
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "service configuration ownership / API / actual agent / PostgreSQL",
  () => {
    let migrated: Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
      host: Awaited<ReturnType<typeof ownedServiceHost>>,
      api: ReturnType<typeof Fastify>,
      agent: ReturnType<typeof buildOpsAgentServer>,
      installation: ReturnType<typeof openControlInstallation>;
    const headers = { cookie: TEST_ADMIN_COOKIE };
    beforeAll(async () => {
      migrated = await createMigratedPostgresFixture();
    }, 90000);
    afterAll(async () => {
      await migrated?.stop();
    });
    it.beforeEach(async ({ withDataManager }) => {
      vi.stubEnv("BETTER_AUTH_SECRET", "binding-owned-synthetic-auth-secret-only");
      vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
      vi.stubEnv("OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL", migrated.connectionUri);
      state.fixture = await createConfigurationPostgresFixture();
      host = await ownedServiceHost({
        extraServiceIds: ["engine-b", ...(withDataManager ? ["data-manager"] : [])],
        capabilities: { motis: ["routing-engine"], "engine-b": ["routing-engine"] },
        schemas: {
          motis: {
            type: "object",
            properties: {
              REGION: { type: "string", default: "default" },
              TOKEN: { type: "string", "x-openmapx-secret": true },
              OPENMAPX_MEMORY_MIB: { type: "integer", minimum: 128 },
            },
          },
        },
        resources: { motis: { memory: "${MOTIS_SLOT_MEMORY:-4g}" } },
      });
      for (const service of host.loaded) {
        const checked = services.validateServiceManifest(service.manifest, {
          firstParty: service.isBuiltIn,
        });
        expect(checked.valid, JSON.stringify(checked.errors)).toBe(true);
      }
      state.root = host.root;
      installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((s) => s.manifest.id),
      });
      agent = buildOpsAgentServer({
        tokens: {
          api: host.token,
          "data-manager": Buffer.alloc(32, 23).toString("base64url"),
        },
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal: await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json")),
        controlInstallation: installation,
      });
      const baseUrl = await agent.listen({ host: "127.0.0.1", port: 0 }),
        tokenFile = join(host.root, "api-token");
      writeFileSync(tokenFile, host.token, { mode: 0o600 });
      for (const [key, value] of Object.entries({
        OPS_AGENT_URL: baseUrl,
        OPS_AGENT_TOKEN_FILE: tokenFile,
        OPENMAPX_SECRETS_KEY: Buffer.alloc(32, 0x71).toString("base64url"),
        BETTER_AUTH_SECRET: "binding-owned-synthetic-auth-secret-only",
        BETTER_AUTH_URL: "http://localhost:3001",
        [services.APPLIED_SERVICES_ENV]: "motis,engine-b",
      }))
        vi.stubEnv(key, value);
      await (await import("./service-registry")).initServiceRegistry();
      api = Fastify();
      await (await import("../integration-host")).initIntegrations(api, [
        { directory: join(host.root, "integrations"), isBuiltIn: true },
      ]);
      api.addHook("preHandler", async (request: import("fastify").FastifyRequest) => {
        if (request.url.startsWith("/api/admin/"))
          request.adminSession = await (await import("../utils/require-admin")).requireAdmin(
            request,
          );
      });
      await api.register((await import("../routes/admin-services")).adminServicesRoute, {
        prefix: "/api",
      });
      await api.ready();
    }, 30000);
    afterEach(async () => {
      vi.restoreAllMocks();
      await (await import("../integration-host")).shutdownIntegrations();
      await api?.close();
      await agent?.close();
      if (installation) closeControlInstallation(installation);
      await state.fixture?.stop();
      if (host) rmSync(host.root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });
    it("locks real service host fields and resource knobs, then permits explicit adoption after removal", async () => {
      vi.stubEnv("SERVICE_MOTIS_REGION", "host-region");
      vi.stubEnv("SERVICE_MOTIS_TOKEN", "host-private");
      const envPath = join(host.infraDir, ".env"),
        deploymentEnv = readFileSync(envPath, "utf8");
      writeFileSync(envPath, `${deploymentEnv}MOTIS_SLOT_MEMORY=8g\n`);
      const view = await api.inject({ url: "/api/admin/services/motis/config", headers });
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json().ownership.REGION).toMatchObject({ source: "env", writable: false });
      expect(view.json().ownership.OPENMAPX_MEMORY_MIB).toMatchObject({
        source: "env",
        writable: false,
        envVar: "MOTIS_SLOT_MEMORY",
      });
      expect(view.body).not.toContain("host-private");
      for (const config of [{ REGION: "new" }, { OPENMAPX_MEMORY_MIB: 1024 }]) {
        (await import("../utils/rate-limit")).serviceActionLimit.reset();
        const refused = await api.inject({
          method: "POST",
          url: "/api/admin/services/motis/config",
          headers: { ...headers, "idempotency-key": `ownership-${randomUUID()}` },
          payload: { config },
        });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toMatchObject({
          code: "CONFIGURATION_SOURCE_OWNED",
          ownership: { writable: false },
        });
      }
      const key = `ownership-${randomUUID()}`;
      for (const method of ["PUT", "DELETE"] as const) {
        (await import("../utils/rate-limit")).serviceActionLimit.reset();
        const refused = await api.inject({
          method,
          url: "/api/admin/services/motis/credentials/TOKEN",
          headers: { ...headers, "idempotency-key": method + key },
          ...(method === "PUT" ? { payload: { value: "new-private" } } : {}),
        });
        expect(refused.statusCode, refused.body).toBe(409);
      }
      expect(await state.fixture.sql`SELECT * FROM service_config`).toHaveLength(0);
      expect(await state.fixture.sql`SELECT * FROM service_secret`).toHaveLength(0);
      vi.stubEnv("SERVICE_MOTIS_REGION", "");
      vi.stubEnv("SERVICE_MOTIS_TOKEN", "");
      writeFileSync(envPath, deploymentEnv);
      (await import("../utils/rate-limit")).serviceActionLimit.reset();
      const adopted = await api.inject({
        method: "POST",
        url: "/api/admin/services/motis/config",
        headers: { ...headers, "idempotency-key": `adopt-${randomUUID()}` },
        payload: { config: { REGION: "new" } },
      });
      expect(adopted.statusCode, adopted.body).toBe(200);
      expect(
        itemAt(
          await state.fixture.sql`SELECT config FROM service_config WHERE service_id='motis'`,
          0,
        ).config,
      ).toEqual({ REGION: "new" });
    }, 90000);
    describe("with the data manager installed", () => {
      it.override("withDataManager", true);
      it("rejects managed transit writes before malformed body validation, including an undeclared key", async () => {
        for (const method of ["PUT", "DELETE"] as const) {
          (await import("../utils/rate-limit")).serviceActionLimit.reset();
          const result = await api.inject({
            method,
            url: "/api/admin/services/data-manager/credentials/TRANSITOUS_API_KEYS",
            headers: { ...headers, "idempotency-key": randomUUID() },
            payload: { unexpected: true },
          });
          expect(result.statusCode, result.body).toBe(409);
          expect(result.json()).toMatchObject({ code: "TRANSIT_CREDENTIALS_MANAGED" });
        }
        expect(await state.fixture.sql`SELECT * FROM service_secret`).toHaveLength(0);
      });
    });
  },
);
