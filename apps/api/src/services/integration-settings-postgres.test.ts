import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_ADMIN_COOKIE } from "../test/admin-session";
import { mockAdminSession } from "../test/auth";
import { createConfigurationPostgresFixture } from "../test/configuration-postgres-fixture";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const ADMIN_ID = mockAdminSession().user.id;
const NEW_TOKEN = "new-synthetic-token";
const BROKEN_TOKEN = "broken-synthetic-token";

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
// Infrastructure ports only. The routes, job runner, SQL writer, vault and the
// integration host's staging and swap are the production code.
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
  executeIntegrationHealthCheck: async () => [],
  getCachedHealthStatus: () => null,
  getCachedIntegrationHealthSnapshot: () => ({ updatedAt: null, results: [] }),
}));

const g = globalThis as { __omxSettingsDuringSetup?: () => Promise<void> };

function writeIntegration(root: string, manifest: Record<string, unknown>, source: string) {
  const directory = join(root, manifest.id as string);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      version: "1.0.0",
      author: "Synthetic fixture",
      license: "MIT",
      quality: "built-in",
      ...manifest,
    }),
  );
  writeFileSync(join(directory, "index.ts"), source);
}

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "application-only integration settings with migrated PostgreSQL and no host agent",
  () => {
    let migrated: Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
      api: ReturnType<typeof Fastify>;
    const headers = { cookie: TEST_ADMIN_COOKIE, "user-agent": "settings-fixture" };
    beforeAll(async () => {
      migrated = await createMigratedPostgresFixture();
    }, 90000);
    afterAll(async () => {
      await migrated?.stop();
    });

    let output: string;
    async function startApi() {
      const { createProcessLogger } = await import("../process-logger");
      output = "";
      const server = Fastify({
        loggerInstance: createProcessLogger("warn", {
          write(chunk) {
            output += Buffer.from(chunk).toString();
          },
        }),
      });
      await server.register((await import("../routes/integrations")).integrationsRoute, {
        prefix: "/api",
      });
      await (await import("../integration-host")).initIntegrations(server, [
        { directory: join(state.root, "integrations"), isBuiltIn: true },
      ]);
      server.addHook("preHandler", async (request: import("fastify").FastifyRequest) => {
        if (request.url.startsWith("/api/admin/"))
          request.adminSession = await (await import("../utils/require-admin")).requireAdmin(
            request,
          );
      });
      for (const route of [
        (await import("../routes/admin-integration-credentials")).adminIntegrationCredentialsRoute,
        (await import("../routes/admin-integrations")).adminIntegrationsRoute,
        (await import("../routes/admin-provider-order")).adminProviderOrderRoute,
      ])
        await server.register(route, { prefix: "/api" });
      await server.ready();
      return server;
    }

    beforeEach(async () => {
      vi.stubEnv("BETTER_AUTH_SECRET", "settings-owned-synthetic-auth-secret-only");
      vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
      vi.stubEnv("OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL", migrated.connectionUri);
      vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x52).toString("base64url"));
      // No operations agent is configured, and any attempt to reach one fails the test.
      vi.stubEnv("OPS_AGENT_URL", "");
      vi.stubEnv("OPS_AGENT_TOKEN_FILE", "");
      const ops = await import("./ops-client");
      vi.spyOn(ops, "createApiOpsClient").mockImplementation(() => {
        throw Error("The host agent must not take part in integration settings");
      });
      state.fixture = await createConfigurationPostgresFixture();
      state.root = mkdtempSync(join(tmpdir(), "omx-integration-settings-"));
      mkdirSync(join(state.root, "services"));
      const integrations = join(state.root, "integrations");
      writeIntegration(
        integrations,
        {
          id: "secret-test",
          domains: ["knowledge"],
          backend: { routes: true },
          configSchema: {
            properties: {
              token: { type: "string", "x-openmapx-secret": true, default: "old-synthetic-token" },
              label: { type: "string", default: "plain" },
            },
          },
        },
        [
          "export async function setup(ctx) {",
          "  await globalThis.__omxSettingsDuringSetup?.();",
          "  const token = ctx.config.token;",
          `  if (token === ${JSON.stringify(BROKEN_TOKEN)}) throw new Error("synthetic rejection of " + token);`,
          "  const state = { rotated: token === " +
            JSON.stringify(NEW_TOKEN) +
            ", label: ctx.config.label };",
          "  ctx.registerRoute('GET', '/state', async (_req, reply) => reply.send(state));",
          "}",
        ].join("\n"),
      );
      writeIntegration(
        integrations,
        {
          id: "weather",
          domains: ["weather"],
          configSchema: {
            properties: {
              providerOrder: { type: "array", items: { type: "string" }, default: [] },
            },
          },
        },
        "export function setup() {}\n",
      );
      for (const id of ["weather-a", "weather-b"])
        writeIntegration(
          integrations,
          { id, domains: ["weather"] },
          "export function setup() {}\n",
        );
      await (await import("./service-registry")).initServiceRegistry();
      api = await startApi();
    }, 60000);

    afterEach(async () => {
      delete g.__omxSettingsDuringSetup;
      vi.restoreAllMocks();
      await (await import("../integration-host")).shutdownIntegrations();
      await api?.close();
      await state.fixture?.stop();
      rmSync(state.root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    async function served() {
      return (await api.inject("/api/integrations/secret-test/state")).json();
    }
    async function credentials() {
      const response = await api.inject({ url: "/api/admin/credentials/secret-test", headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    }
    async function credential(
      method: "PUT" | "DELETE",
      revision: string,
      options: { key?: string; value?: string } = {},
    ) {
      (await import("../utils/rate-limit")).serviceActionLimit.reset();
      return api.inject({
        method,
        url: "/api/admin/credentials/secret-test/token",
        headers: { ...headers, "idempotency-key": options.key ?? randomUUID() },
        payload: {
          expectedRevision: revision,
          ...(method === "PUT" ? { value: options.value ?? NEW_TOKEN } : {}),
        },
      });
    }
    async function mutate(method: "PATCH" | "POST", url: string, payload: unknown) {
      (await import("../utils/rate-limit")).serviceActionLimit.reset();
      return api.inject({
        method,
        url,
        headers: { ...headers, "idempotency-key": randomUUID() },
        payload: payload as Record<string, unknown>,
      });
    }
    /** Every place a request's values could be retained. */
    async function retained() {
      const sql = state.fixture.sql;
      return JSON.stringify([
        await sql`SELECT * FROM admin_job`,
        await sql`SELECT * FROM admin_audit_log`,
        await sql`SELECT * FROM integration_secret`,
        await sql`SELECT * FROM integration_config`,
      ]);
    }
    async function providerOrder() {
      const response = await api.inject({ url: "/api/admin/provider-order", headers });
      expect(response.statusCode, response.body).toBe(200);
      return response
        .json()
        .domains.find((entry: { domain: string }) => entry.domain === "weather");
    }

    it("rotates, replays, refuses a stale revision and deletes a credential", async () => {
      const ops = await import("./ops-client");
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      const before = await credentials(),
        key = randomUUID();
      const rotated = await credential("PUT", before.configurationRevision, { key });
      expect(rotated.statusCode, rotated.body).toBe(200);
      expect(rotated.json()).toMatchObject({
        integrationId: "secret-test",
        database: "retained",
        runtime: "applied",
        runtimeGenerationId: expect.any(String),
      });
      expect(rotated.json()).not.toHaveProperty("hostApply");
      expect(await served()).toEqual({ rotated: true, label: "plain" });
      expect((await credential("PUT", before.configurationRevision, { key })).json()).toEqual(
        rotated.json(),
      );
      const current = await credentials();
      expect(current.configurationRevision).toBe(rotated.json().desiredRevision);
      expect(current.application).toEqual(rotated.json());
      expect(current.credentials[0]).toMatchObject({ key: "token", source: "vault" });

      const staleKey = randomUUID();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const stale = await credential("PUT", before.configurationRevision, {
          key: staleKey,
          value: "stale-synthetic-token",
        });
        expect(stale.statusCode, stale.body).toBe(409);
        expect(stale.json()).toMatchObject({ code: "CONFIGURATION_VERSION_CONFLICT" });
      }
      expect(await served()).toEqual({ rotated: true, label: "plain" });

      const removed = await credential("DELETE", current.configurationRevision);
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json().runtime).toBe("applied");
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(0);
      const audit = await state.fixture
        .sql`SELECT action, actor_user_id, target_id, user_agent, ip_address FROM admin_audit_log ORDER BY created_at`;
      expect(audit).toEqual(
        ["integration.credential.set", "integration.credential.delete"].map((action) => ({
          action,
          actor_user_id: ADMIN_ID,
          target_id: "secret-test",
          user_agent: "settings-fixture",
          ip_address: "127.0.0.1",
        })),
      );
      const stored = await retained();
      for (const value of [NEW_TOKEN, "stale-synthetic-token"]) {
        expect(stored).not.toContain(value);
        expect(rotated.body + removed.body).not.toContain(value);
      }
      expect(ops.createApiOpsClient).not.toHaveBeenCalled();
    }, 90000);

    it("orders providers and keeps saved settings across a restart", async () => {
      expect((await providerOrder()).stored).toEqual([]);
      const ordered = await mutate("PATCH", "/api/admin/integrations/weather/config", {
        providerOrder: ["weather-b", "weather-a"],
      });
      expect(ordered.statusCode, ordered.body).toBe(200);
      expect(ordered.json()).toMatchObject({
        ok: true,
        updated: ["providerOrder"],
        reloaded: 4,
        enabled: 4,
      });
      expect((await providerOrder()).stored).toEqual(["weather-b", "weather-a"]);
      const revision = (await credentials()).configurationRevision;
      expect((await credential("PUT", revision)).json().runtime).toBe("applied");
      const labelled = await mutate("PATCH", "/api/admin/integrations/secret-test/config", {
        label: "saved",
      });
      expect(labelled.statusCode, labelled.body).toBe(200);
      expect(await served()).toEqual({ rotated: true, label: "saved" });

      await (await import("../integration-host")).shutdownIntegrations();
      await api.close();
      api = await startApi();

      // `stored` is the serving generation's order, as orchestrators read it.
      expect((await providerOrder()).stored).toEqual(["weather-b", "weather-a"]);
      expect(await served()).toEqual({ rotated: true, label: "saved" });
      const view = await credentials();
      expect(view.application).toMatchObject({ database: "retained" });
      expect(await retained()).not.toContain(NEW_TOKEN);
    }, 90000);

    it("keeps the previous credential when the integration does not start with the new one", async () => {
      const revision = (await credentials()).configurationRevision,
        key = randomUUID(),
        host = await import("../integration-host"),
        current = host.getIntegration("secret-test");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await credential("PUT", revision, { key, value: BROKEN_TOKEN });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toEqual({
          error:
            "These settings were not applied. Nothing was saved, and the previous settings remain active.",
        });
        expect(refused.body).not.toContain(BROKEN_TOKEN);
      }
      expect(host.getIntegration("secret-test")).toBe(current);
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(0);
      const [job] = await state.fixture.sql`SELECT status, result, error FROM admin_job`;
      expect(job).toMatchObject({
        status: "failed",
        result: { integrationSettings: { outcome: "not_applied" } },
      });
      expect(await retained()).not.toContain(BROKEN_TOKEN);
      expect(output).toContain("Failed to stage integration secret-test");
      expect(output).not.toContain(BROKEN_TOKEN);
      expect(await state.fixture.sql`SELECT action FROM admin_audit_log`).toHaveLength(0);
      // The unchanged revision still accepts a working value.
      expect((await credential("PUT", revision)).json().runtime).toBe("applied");
    }, 90000);

    it("rolls back a settings change when its audit row cannot be written", async () => {
      await state.fixture
        .sql`ALTER TABLE admin_audit_log ADD CONSTRAINT refuse_audit CHECK (action <> 'integration.config.update')`;
      const response = await mutate("PATCH", "/api/admin/integrations/secret-test/config", {
        label: "refused",
      });
      expect(response.statusCode).toBe(409);
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      expect(await state.fixture.sql`SELECT * FROM integration_config`).toHaveLength(0);
      expect(await state.fixture.sql`SELECT * FROM admin_audit_log`).toHaveLength(0);
    }, 90000);

    it("keeps the previous settings when the save fails after staging", async () => {
      const revision = (await credentials()).configurationRevision;
      await state.fixture.sql.unsafe(
        `CREATE FUNCTION refuse_secret() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic save failure'; END $$`,
      );
      await state.fixture.sql.unsafe(
        `CREATE TRIGGER refuse_secret BEFORE INSERT OR UPDATE ON integration_secret FOR EACH ROW EXECUTE FUNCTION refuse_secret()`,
      );
      const staged = vi.fn(async () => {});
      g.__omxSettingsDuringSetup = staged;
      const refused = await credential("PUT", revision);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(staged).toHaveBeenCalled();
      expect(output).toContain("Integration settings could not be applied");
      expect(output).not.toContain("synthetic save failure");
      expect(output).not.toContain(NEW_TOKEN);
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      await state.fixture.sql.unsafe(`DROP TRIGGER refuse_secret ON integration_secret`);

      // A change saved by someone else while the generation was staged is a conflict.
      g.__omxSettingsDuringSetup = async () => {
        delete g.__omxSettingsDuringSetup;
        await state.fixture
          .sql`INSERT INTO integration_config(integration_id, config) VALUES ('weather', ${JSON.stringify({ providerOrder: ["weather-a"] })}::jsonb)`;
      };
      const conflict = await credential("PUT", revision);
      expect(conflict.statusCode, conflict.body).toBe(409);
      expect(conflict.json()).toMatchObject({ code: "CONFIGURATION_VERSION_CONFLICT" });
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(0);
      expect(await retained()).not.toContain(NEW_TOKEN);
    }, 90000);

    it.each(["credential", "disable"])(
      "reports a saved %s change when activation stops before the swap",
      async (kind) => {
        const host = await import("../integration-host");
        const reload = host.reloadIntegrations;
        vi.spyOn(host, "reloadIntegrations").mockImplementationOnce(
          (context, owner, commit, prepare) =>
            reload(context, owner, commit, async (generation) => {
              if (!prepare) throw Error("Missing activation hook");
              await prepare(generation);
              throw Error("synthetic post-save failure");
            }),
        );
        if (kind === "credential") {
          const saved = await credential("PUT", (await credentials()).configurationRevision);
          expect(saved.statusCode, saved.body).toBe(200);
          expect(saved.json()).toMatchObject({
            database: "retained",
            runtime: "failed",
            reason: "reload_failed",
          });
        } else {
          const saved = await mutate("POST", "/api/admin/integrations/secret-test/disable", {});
          expect(saved.statusCode, saved.body).toBe(409);
          expect(saved.json().error).toMatch(/saved/i);
        }
        expect(await served()).toEqual({ rotated: false, label: "plain" });
        await reload();
        if (kind === "credential") expect((await served()).rotated).toBe(true);
        else expect((await api.inject("/api/integrations/secret-test/state")).statusCode).toBe(404);
      },
      90000,
    );

    it("reports a disabled integration as pending and activates it when enabled", async () => {
      const disabled = await mutate("POST", "/api/admin/integrations/secret-test/disable", {});
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect((await api.inject("/api/integrations/secret-test/state")).statusCode).toBe(404);
      const saved = await credential("PUT", (await credentials()).configurationRevision);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({
        database: "retained",
        runtime: "pending",
        reason: "integration_disabled",
        runtimeGenerationId: null,
      });
      const enabled = await mutate("POST", "/api/admin/integrations/secret-test/enable", {});
      expect(enabled.statusCode, enabled.body).toBe(200);
      const audit = await state.fixture.sql`SELECT action FROM admin_audit_log ORDER BY created_at`;
      expect(audit.map((row) => row.action)).toEqual([
        "integration.disable",
        "integration.credential.set",
        "integration.enable",
      ]);
      expect(await served()).toEqual({ rotated: true, label: "plain" });
    }, 90000);

    it.each(["env", "config.json"] as const)(
      "refuses %s-shadowed settings without writing, then saves once the host override is gone",
      async (source) => {
        const file = join(state.root, "integrations/secret-test/config.json");
        if (source === "env") {
          vi.stubEnv("INTEGRATION_SECRET_TEST_TOKEN", "host-private-token");
          vi.stubEnv("INTEGRATION_SECRET_TEST_LABEL", "host-label");
        } else writeFileSync(file, JSON.stringify({ token: "host-private-token", label: "host" }));
        const view = await credentials();
        expect(view.credentials[0]).toMatchObject({
          source,
          ownership: { writable: false, adoption: "host_action_required" },
        });
        for (const method of ["PUT", "DELETE"] as const) {
          const refused = await credential(method, view.configurationRevision);
          expect(refused.statusCode, refused.body).toBe(409);
          expect(refused.json()).toMatchObject({ code: "CONFIGURATION_SOURCE_OWNED" });
        }
        const label = await mutate("PATCH", "/api/admin/integrations/secret-test/config", {
          label: "saved",
        });
        expect(label.statusCode, label.body).toBe(409);
        expect(label.json()).toMatchObject({ code: "CONFIGURATION_SOURCE_OWNED" });
        expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(0);
        expect(await state.fixture.sql`SELECT * FROM integration_config`).toHaveLength(0);
        expect(await retained()).not.toContain("host-private-token");
        if (source === "env") {
          vi.stubEnv("INTEGRATION_SECRET_TEST_TOKEN", "");
          vi.stubEnv("INTEGRATION_SECRET_TEST_LABEL", "");
        } else rmSync(file);
        const saved = await credential("PUT", (await credentials()).configurationRevision);
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json().runtime).toBe("applied");
        expect((await credentials()).credentials[0]).toMatchObject({
          source: "vault",
          ownership: { writable: true },
        });
      },
      90000,
    );

    it("refuses an order the provider-order owner shadows", async () => {
      vi.stubEnv("INTEGRATION_WEATHER_PROVIDER_ORDER", "weather-a");
      const order = await mutate("PATCH", "/api/admin/integrations/weather/config", {
        providerOrder: ["weather-b"],
      });
      expect(order.statusCode, order.body).toBe(409);
      expect(order.json()).toMatchObject({ code: "CONFIGURATION_SOURCE_OWNED" });
      expect(await state.fixture.sql`SELECT * FROM integration_config`).toHaveLength(0);
    }, 90000);

    it.each(["service-query", "vault", "file"] as const)(
      "refuses a change when strict %s acquisition is unavailable, writing nothing",
      async (failure) => {
        const expectedRevision = (await credentials()).configurationRevision,
          path = join(state.root, "integrations/secret-test/config.json");
        if (failure === "service-query")
          await state.fixture.sql`ALTER TABLE service_config RENAME TO unavailable_service_config`;
        if (failure === "file") writeFileSync(path, "{malformed");
        if (failure === "vault") {
          const encrypted = (await import("./secrets")).encrypt(
            "private-value",
            "integration_secret:secret-test:token",
          );
          await state.fixture
            .sql`INSERT INTO integration_secret(integration_id,key,ciphertext,iv,tag,key_version) VALUES ('secret-test','token','invalid',${encrypted.iv},${encrypted.tag},${encrypted.keyVersion})`;
        }
        try {
          const rejected = await credential("PUT", expectedRevision);
          expect(rejected.statusCode).toBeGreaterThanOrEqual(400);
          expect(rejected.body).not.toContain(NEW_TOKEN);
          expect(await state.fixture.sql`SELECT * FROM integration_config`).toHaveLength(0);
          expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(
            failure === "vault" ? 1 : 0,
          );
          expect(await served()).toEqual({ rotated: false, label: "plain" });
        } finally {
          if (failure === "service-query")
            await state.fixture
              .sql`ALTER TABLE unavailable_service_config RENAME TO service_config`;
        }
      },
      90000,
    );

    it.each([false, true])(
      "observes a saved change after interruption without crediting a later change (replaced: %s)",
      async (replaced) => {
        const revision = (await credentials()).configurationRevision,
          key = randomUUID(),
          reload = vi.spyOn(await import("../integration-host"), "reloadIntegrations");
        await state.fixture.sql.unsafe(
          `CREATE FUNCTION refuse_report() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.result ? 'integrationSettings' THEN RAISE EXCEPTION 'synthetic report failure'; END IF; RETURN NEW; END $$`,
        );
        await state.fixture.sql.unsafe(
          `CREATE TRIGGER refuse_report BEFORE UPDATE ON admin_job FOR EACH ROW EXECUTE FUNCTION refuse_report()`,
        );
        const interrupted = await credential("PUT", revision, { key });
        expect(interrupted.statusCode, interrupted.body).toBe(503);
        expect(await state.fixture.sql`SELECT action FROM admin_audit_log`).toEqual([
          { action: "integration.credential.set" },
        ]);
        const { jobRunner } = await import("./job-runner");
        const job = itemAt(await state.fixture.sql`SELECT id FROM admin_job`, 0);
        expect(await jobRunner.requestCancellation(job.id)).toBe("running-reload");
        expect(await served()).toEqual({ rotated: true, label: "plain" });
        expect(reload).toHaveBeenCalledTimes(1);
        await state.fixture.sql.unsafe(`DROP TRIGGER refuse_report ON admin_job`);
        if (replaced) {
          const newer = await credential("DELETE", (await credentials()).configurationRevision);
          expect(newer.statusCode, newer.body).toBe(200);
        }
        await state.fixture
          .sql`UPDATE admin_job SET protocol=jsonb_set(protocol,'{observationLeaseUntil}',to_jsonb('2000-01-01T00:00:00.000Z'::text))`;
        const recovered = await credential("PUT", revision, { key });
        if (replaced) {
          expect(recovered.statusCode, recovered.body).toBe(409);
          expect(recovered.json()).toMatchObject({ code: "CONFIGURATION_VERSION_CONFLICT" });
          expect((await credential("PUT", revision, { key })).statusCode).toBe(409);
          expect(await served()).toEqual({ rotated: false, label: "plain" });
          expect(reload).toHaveBeenCalledTimes(2);
          expect(await state.fixture.sql`SELECT action FROM admin_audit_log`).toHaveLength(2);
          return;
        }
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(recovered.json()).toMatchObject({ database: "retained", runtime: "applied" });
        expect(reload).toHaveBeenCalledTimes(1);
        const jobs = await state.fixture.sql`SELECT status FROM admin_job`;
        expect(jobs).toEqual([{ status: "succeeded" }]);
        expect(await state.fixture.sql`SELECT action FROM admin_audit_log`).toHaveLength(1);
        expect(await retained()).not.toContain(NEW_TOKEN);
      },
      90000,
    );

    it("concludes a job the API stopped before saving as not applied", async () => {
      const revision = (await credentials()).configurationRevision,
        key = randomUUID(),
        { createDirectAdminOpsKey } = await import("./direct-ops-idempotency"),
        { apiKeyedDigest } = await import("./admin-job-digest"),
        operationKey = createDirectAdminOpsKey(ADMIN_ID, key);
      const intent = {
        kind: "credential",
        integrationId: "secret-test",
        key: "token",
        action: "set",
        value: NEW_TOKEN,
        expectedRevision: revision,
        actorId: ADMIN_ID,
      };
      const protocol = {
        execution: { owner: randomUUID(), version: 1 },
        observationLeaseUntil: "2000-01-01T00:00:00.000Z",
        immediate: {
          actorId: ADMIN_ID,
          intentDigest: apiKeyedDigest("immediate-configuration-intent", intent),
          producer: "integration-settings",
        },
        handler: {
          _integrationSettings: {
            version: 1,
            integrationId: "secret-test",
            kind: "credential",
            phase: "staging",
          },
        },
      };
      await state.fixture.sql`INSERT INTO admin_job(type, status, started_at, payload, protocol)
        VALUES ('configuration.apply', 'running', now(), ${JSON.stringify({ operationKey })}::jsonb, ${JSON.stringify(protocol)}::jsonb)`;
      const resumed = await credential("PUT", revision, { key });
      expect(resumed.statusCode, resumed.body).toBe(409);
      expect(resumed.json().error).toMatch(/not applied/);
      const job = itemAt(await state.fixture.sql`SELECT status, result FROM admin_job`, 0);
      expect(job).toMatchObject({
        status: "failed",
        result: { integrationSettings: { outcome: "not_applied" } },
      });
      expect(await served()).toEqual({ rotated: false, label: "plain" });
      expect(await state.fixture.sql`SELECT * FROM integration_secret`).toHaveLength(0);
    }, 90000);
  },
);
