import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApiClient } from "@openmapx/core";
import {
  applyAdminConfigurationMigration,
  applyAdminCredentialTransfer,
  exportAdminConfigurationMigration,
  exportAdminCredentialTransfer,
  previewAdminConfigurationMigration,
  previewAdminCredentialTransfer,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import { services } from "@openmapx/core/server";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../../ops-agent/src/__fixtures__/owned-service-host";
import {
  IntegrationStore,
  installIntegrationRuntime,
} from "../../../../ops-agent/src/integration-store";
import { openOpsJobJournal } from "../../../../ops-agent/src/journal";
import { buildOpsAgentServer } from "../../../../ops-agent/src/server";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
  loaded: [] as services.LoadedService[],
}));
vi.mock("../../db", () => ({
  get db() {
    return state.fixture.db;
  },
  get sql() {
    return state.fixture.sql;
  },
}));
vi.mock("../service-registry", async (actual) => ({
  ...(await actual<typeof import("../service-registry")>()),
  getServiceRegistry: () => ({
    list: () => state.loaded,
    get: (id: string) => state.loaded.find((s) => s.manifest.id === id),
    applyEnabledIds: (ids: Set<string>) => {
      for (const service of state.loaded) service.enabled = ids.has(service.manifest.id);
    },
  }),
}));

import type { ConfigurationMigrationDocument } from "../../../../../packages/core/src/api/contracts/integration-admin/configuration-migration";
import { integrationConfig, systemSetting, user } from "../../db/schema";
import { createDurableOpsKey } from "../ops-client";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "application configuration transfer / actual agent / owned PostgreSQL",
  () => {
    let host: Awaited<ReturnType<typeof ownedServiceHost>>,
      agent: ReturnType<typeof buildOpsAgentServer>,
      api: ReturnType<typeof Fastify>,
      installation: ReturnType<typeof openControlInstallation>;
    const password = "synthetic-migration-password-1234";
    let credentialed = false;
    /** Signs in the migration administrator, as the host CLI's session file holds one. */
    async function signInMigrationAdmin(): Promise<string> {
      if (!credentialed) {
        const schema = await import("../../db/schema"),
          { hashPassword } = await import("better-auth/crypto"),
          { eq } = await import("drizzle-orm");
        await state.fixture.db
          .update(schema.user)
          .set({ emailVerified: true })
          .where(eq(schema.user.id, "migration-admin"));
        await state.fixture.db.insert(schema.account).values({
          id: randomUUID(),
          accountId: "migration-admin",
          providerId: "credential",
          userId: "migration-admin",
          password: await hashPassword(password),
        });
        credentialed = true;
      }
      const { auth } = await import("../../auth");
      const response = await auth.api.signInEmail({
        body: { email: "migration-admin@example.test", password },
        asResponse: true,
      });
      expect(response.status).toBe(200);
      return response.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; ");
    }
    beforeAll(async () => {
      state.fixture = await createMigratedPostgresFixture();
      host = await ownedServiceHost({
        extraServiceIds: ["optional"],
        selectedRoots: ["motis"],
        schemas: { optional: { properties: { label: { type: "string", default: "old" } } } },
      });
      // The API registry synchronizes independently from the host's catalogue.
      state.loaded = host.loaded.map((service) => ({
        ...service,
        enabled: service.manifest.id !== "optional" && service.enabled,
      }));
      await state.fixture.db.insert(user).values({
        id: "migration-admin",
        email: "migration-admin@example.test",
        name: "Migration admin",
        role: "admin",
      });
      const root = join(host.root, "integrations");
      mkdirSync(root);
      for (const id of ["alpha", "beta"]) {
        const directory = join(root, id);
        mkdirSync(directory);
        writeFileSync(
          join(directory, "manifest.json"),
          JSON.stringify({
            id,
            version: "1.0.0",
            domains: ["knowledge"],
            quality: "built-in",
            configSchema: {
              properties: {
                value: { type: "string", default: "default" },
                token: { type: "string", "x-openmapx-secret": true },
              },
            },
          }),
        );
      }
      const store = new IntegrationStore({
        rootDir: host.root,
        uid: process.getuid?.() ?? 0,
        builtInIds: () => new Set(["alpha", "beta"]),
      });
      await store.recover();
      installIntegrationRuntime(host.runtime, store);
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
        BETTER_AUTH_SECRET: "migration-owned-synthetic-auth-secret",
        BETTER_AUTH_URL: "http://localhost:3001",
      }))
        vi.stubEnv(key, value);
      api = Fastify({ logger: false });
      await (await import("../../integration-host")).initIntegrations(api, [
        { directory: root, isBuiltIn: true },
      ]);
      await api.register(
        (await import("../../routes/admin-configuration-migration"))
          .adminConfigurationMigrationRoute,
        { prefix: "/api" },
      );
      await api.register(
        (await import("../../routes/admin-credential-transfer")).adminCredentialTransferRoute,
        { prefix: "/api" },
      );
      await api.listen({ host: "127.0.0.1", port: 0 });
    }, 90000);
    afterAll(async () => {
      await (await import("../../integration-host")).shutdownIntegrations();
      await api?.close();
      await agent?.close();
      if (installation) closeControlInstallation(installation);
      await state.fixture?.stop();
      if (host) rmSync(host.root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });
    function document(value: string): ConfigurationMigrationDocument {
      return {
        format: "openmapx-configuration",
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: { "legal.hosting.locations": "Migrated synthetic locations" },
        integrations: [
          { integrationId: "alpha", config: { value: value } },
          { integrationId: "beta", config: { value: value } },
        ],
        bindings: [],
        installations: [],
        prerequisites: [],
      };
    }
    it("shows a stray directory in Admin without requiring it at the migration destination", async () => {
      const stray = join(services.agentStatePaths(host.infraDir).customIntegrations, "hand-placed");
      mkdirSync(stray, { recursive: true });
      try {
        const { standaloneInventory } = await import("../standalone-integrations/ownership");
        expect((await standaloneInventory()).entries).toContainEqual(
          expect.objectContaining({ integrationId: "hand-placed", ownership: "unmanaged" }),
        );
        const { configurationMigrationInventory } = await import("./inventory");
        const { document } = await configurationMigrationInventory();
        expect(document.installations).toEqual([]);
      } finally {
        rmSync(stray, { recursive: true, force: true });
      }
    });

    it("previews without writes, commits one exact ordinary batch, preserves unrelated settings and replays its durable result", async () => {
      await state.fixture.db.insert(systemSetting).values({ key: "smtp.host", value: "preserved" });
      const { jobRunner } = await import("../job-runner");
      const original = services.readAppliedConfiguration(host.infraDir);
      const imported = document("migrated");
      imported.settings["osmQuery.primaryEngine"] = "overpass";
      const preview = await jobRunner.runImmediateConfigurationMigrationPreview({
        actorId: "migration-admin",
        operationKey: createDurableOpsKey("migration.test.preview", randomUUID()),
        document: imported,
      });
      expect(preview.denials).toEqual([]);
      expect(await state.fixture.db.select().from(integrationConfig)).toHaveLength(0);
      const input = {
          actorId: "migration-admin",
          operationKey: createDurableOpsKey("migration.test.apply", randomUUID()),
          previewId: preview.previewId,
          fingerprint: preview.fingerprint,
          kind: "migration" as const,
        },
        result = await jobRunner.runImmediateConfigurationMigration(input);
      expect(result.outcome).toBe("applied");
      expect(services.readAppliedConfiguration(host.infraDir)).toEqual(original);
      expect(
        (await state.fixture.db.select().from(systemSetting)).find(
          (r) => r.key === "osmQuery.primaryEngine",
        )?.value,
      ).toBe("overpass");
      expect(await jobRunner.runImmediateConfigurationMigration(input)).toEqual(result);
      expect(
        (await state.fixture.db.select().from(integrationConfig)).map((r) => r.config.value),
      ).toEqual(["migrated", "migrated"]);
      expect(
        (await state.fixture.db.select().from(systemSetting)).find((r) => r.key === "smtp.host")
          ?.value,
      ).toBe("preserved");
      await (await import("./inventory")).configurationMigrationInventory();
      const address = api.server.address();
      if (!address || typeof address === "string") throw Error("HTTP fixture unavailable");
      const cookie = await signInMigrationAdmin();
      const client = createApiClient({
          baseUrl: `http://127.0.0.1:${address.port}/api`,
          headerInterceptor: () => ({ cookie }),
        }),
        portable = unwrapAdminResponse(
          await exportAdminConfigurationMigration({
            client,
            maxJsonBytes: 1048576,
            maxErrorBytes: 65536,
          }),
        );
      expect(Object.keys(portable.settings).filter((key) => key.startsWith("backups."))).toEqual(
        [],
      );
      expect(portable.integrations).toEqual(
        expect.arrayContaining([{ integrationId: "alpha", config: { value: "migrated" } }]),
      );
      expect(JSON.stringify(portable)).not.toContain("***");
      expect(JSON.stringify(portable)).not.toContain("OPENMAPX_SECRETS_KEY");
    }, 90000);
    it("refuses imported backup schedules and copy limits even without host overrides", async () => {
      const { jobRunner } = await import("../job-runner");
      const controls = {
        "backups.scheduleEnabled": false,
        "backups.scheduleTime": "19:05",
        "backups.keepLocal": 1,
        "backups.keepOffHost": 1,
        "backups.verifyWeekly": false,
      };
      const denied = await jobRunner.runImmediateConfigurationMigrationPreview({
        actorId: "migration-admin",
        operationKey: createDurableOpsKey("migration.test.backups", randomUUID()),
        document: { ...document("not-written"), settings: controls },
      });
      for (const key of Object.keys(controls)) {
        expect(denied.denials).toContain(`account:settings:${key}:not_portable`);
        await expect(state.fixture.sql`INSERT INTO system_setting (key, value)
          VALUES (${key}, 'false')`).rejects.toMatchObject({
          constraint_name: "system_setting_key_check",
        });
      }
    });
    it("denies secret injection and stale source with zero selected writes", async () => {
      const { jobRunner } = await import("../job-runner");
      const beforePreview = await state.fixture.db
        .select()
        .from(integrationConfig)
        .orderBy(integrationConfig.integrationId);
      const invalid = document("not-written");
      itemAt(invalid.integrations, 0).config.token = "synthetic-secret";
      const denied = await jobRunner.runImmediateConfigurationMigrationPreview({
        actorId: "migration-admin",
        operationKey: createDurableOpsKey("migration.test.denial", randomUUID()),
        document: invalid,
      });
      expect(denied.denials).toContain("integration:alpha:token:not_portable");
      expect(
        await state.fixture.db
          .select()
          .from(integrationConfig)
          .orderBy(integrationConfig.integrationId),
      ).toEqual(beforePreview);
      const preview = await jobRunner.runImmediateConfigurationMigrationPreview({
        actorId: "migration-admin",
        operationKey: createDurableOpsKey("migration.test.stale", randomUUID()),
        document: document("stale-write"),
      });
      await state.fixture.sql`INSERT INTO integration_config(integration_id,config)
             VALUES ('beta','{"value":"external-race"}'::jsonb)
             ON CONFLICT (integration_id) DO UPDATE SET config=excluded.config`;
      const beforeApply = await state.fixture.db
        .select()
        .from(integrationConfig)
        .orderBy(integrationConfig.integrationId);
      await expect(
        jobRunner.runImmediateConfigurationMigration({
          actorId: "migration-admin",
          operationKey: createDurableOpsKey("migration.test.refuse", randomUUID()),
          previewId: preview.previewId,
          fingerprint: preview.fingerprint,
          kind: "migration",
        }),
      ).rejects.toThrow();
      expect(
        await state.fixture.db
          .select()
          .from(integrationConfig)
          .orderBy(integrationConfig.integrationId),
      ).toEqual(beforeApply);
    }, 90000);
    it("round trips actual full-admin sessions and purpose proofs through generated HTTP migration and vault clients", async () => {
      const schema = await import("../../db/schema");
      const { auth } = await import("../../auth");
      let cookie = "";
      const login = async () => {
        cookie = await signInMigrationAdmin();
        const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
        if (!session) throw Error("Synthetic administrator session unavailable");
        return session;
      };
      await login();
      const address = api.server.address();
      if (!address || typeof address === "string") throw Error("HTTP fixture unavailable");
      const client = createApiClient({
        baseUrl: `http://127.0.0.1:${address.port}/api`,
        headerInterceptor: () => ({ cookie }),
      });
      const preview = unwrapAdminResponse(
        await previewAdminConfigurationMigration(
          document("http-migrated"),
          { "idempotency-key": randomUUID() },
          { client, maxJsonBytes: 1048576, maxErrorBytes: 65536 },
        ),
      );
      const applied = unwrapAdminResponse(
        await applyAdminConfigurationMigration(
          { previewId: preview.previewId, fingerprint: preview.fingerprint },
          { "idempotency-key": randomUUID() },
          { client, maxJsonBytes: 1048576, maxErrorBytes: 65536 },
        ),
      );
      expect(applied.outcome).toBe("applied");
      expect(applied.steps.some((s) => s.id === "alpha" && s.status === "applied")).toBe(true);
      const { AdminActionReauthentication, ADMIN_REAUTH_COOKIE_NAME } = await import(
          "../../account/admin-reauthentication"
        ),
        reauth = new AdminActionReauthentication(state.fixture.db);
      const ceremony = async (
        purpose: "credential.export" | "credential.import",
        targetId: string,
        intentFingerprint?: string,
      ) => {
        const current = await auth.api.getSession({ headers: new Headers({ cookie }) });
        if (!current) throw Error("Synthetic administrator session unavailable");
        const proof = await reauth.start({
          actorId: "migration-admin",
          startingSessionId: current.session.id,
          purpose,
          targetId,
          ...(intentFingerprint ? { intentFingerprint } : {}),
        });
        await new Promise((resolve) => setTimeout(resolve, 2));
        const fresh = await login();
        await reauth.complete({
          challengeId: proof.challengeId,
          nonce: proof.nonce,
          session: {
            id: fresh.session.id,
            userId: fresh.user.id,
            method: "password",
            authenticatedAt: new Date(fresh.session.createdAt),
            mfaConfigured: false,
          },
        });
        cookie += `; ${ADMIN_REAUTH_COOKIE_NAME}=${proof.nonce.toString("base64url")}`;
        return proof.challengeId;
      };
      await state.fixture.db.insert(schema.integrationSecret).values({
        integrationId: "alpha",
        key: "token",
        ...(await import("../secrets")).encrypt(
          "synthetic-http-vault-value",
          "integration_secret:alpha:token",
        ),
      });
      const exportProof = await ceremony("credential.export", "vault-transfer"),
        response = await exportAdminCredentialTransfer(
          {
            selection: [{ scope: "integration", id: "alpha", key: "token" }],
            passphrase: "synthetic transfer passphrase",
            confirmed: true,
          },
          {
            client,
            headers: { "x-admin-reauth-proof": exportProof },
            maxJsonBytes: 1048576,
            maxErrorBytes: 65536,
          },
        );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const envelope = unwrapAdminResponse(response),
        decoded = await (await import("./credential-transfer")).decryptCredentialTransfer(
          "destination",
          envelope,
          "synthetic transfer passphrase",
        );
      expect(decoded.entries).toEqual([
        { scope: "integration", id: "alpha", key: "token", value: "synthetic-http-vault-value" },
      ]);
      const previewProof = await ceremony(
          "credential.import",
          "vault-transfer",
          (
            await import(
              "../../../../../packages/core/src/api/contracts/integration-admin/credential-transfer"
            )
          ).CREDENTIAL_TRANSFER_PREVIEW_INTENT,
        ),
        credentialPreview = unwrapAdminResponse(
          await previewAdminCredentialTransfer(
            {
              envelope,
              passphrase: "synthetic transfer passphrase",
              choices: {
                entries: [{ scope: "integration", id: "alpha", key: "token", action: "import" }],
              },
            },
            { "idempotency-key": randomUUID(), "x-admin-reauth-proof": previewProof },
            { client, maxJsonBytes: 1048576, maxErrorBytes: 65536 },
          ),
        );
      expect(JSON.stringify(credentialPreview)).not.toContain("synthetic-http-vault-value");
      expect(credentialPreview.applyable).toBe(true);
      const importProof = await ceremony(
          "credential.import",
          credentialPreview.previewId,
          credentialPreview.intentFingerprint,
        ),
        importKey = randomUUID(),
        importBody = {
          previewId: credentialPreview.previewId,
          intentFingerprint: credentialPreview.intentFingerprint,
          importProofToken: importProof,
        },
        imported = unwrapAdminResponse(
          await applyAdminCredentialTransfer(
            importBody,
            { "idempotency-key": importKey },
            { client },
          ),
        );
      expect(imported.outcome).toBe("applied");
      expect(
        unwrapAdminResponse(
          await applyAdminCredentialTransfer(
            importBody,
            { "idempotency-key": importKey },
            { client },
          ),
        ),
      ).toEqual(imported);
      const proofs = (
        await state.fixture.db.select().from(schema.adminActionReauthentication)
      ).filter((p) => [exportProof, previewProof, importProof].includes(p.id));
      expect(proofs.map((proof) => proof.id).sort()).toEqual(
        [exportProof, previewProof, importProof].sort(),
      );
      expect(proofs.every((proof) => proof.status === "consumed")).toBe(true);
    }, 90000);
  },
);
