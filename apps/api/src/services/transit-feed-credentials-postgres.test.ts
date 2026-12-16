import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, assert, it as base, beforeAll, describe, expect, vi } from "vitest";
import { ownedDataManager } from "../../../ops-agent/src/__fixtures__/owned-data-manager";
import { ownedServiceHost } from "../../../ops-agent/src/__fixtures__/owned-service-host";
import { installPinnedCredentialCatalog } from "../../../ops-agent/src/__fixtures__/pinned-feed-credentials";
import { openOpsJobJournal } from "../../../ops-agent/src/journal";
import { buildOpsAgentServer } from "../../../ops-agent/src/server";
import { createConfigurationPostgresFixture } from "../test/configuration-postgres-fixture";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as unknown as Awaited<ReturnType<typeof createConfigurationPostgresFixture>>,
  services: [] as services.LoadedService[],
}));
vi.mock("../db", () => ({
  get db() {
    return state.fixture.db;
  },
  get sql() {
    return state.fixture.sql;
  },
}));
vi.mock("../integration-host", () => ({ getAllIntegrations: () => [] }));
vi.mock("./service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => state.services,
    get: (id: string) => state.services.find((service) => service.manifest.id === id),
    applyEnabledIds: (ids: Set<string>) => {
      for (const service of state.services) service.enabled = ids.has(service.manifest.id);
    },
  }),
}));

import { AdminActionReauthentication } from "../account/admin-reauthentication";
import * as schema from "../db/schema";
import { dataManagerTokenFile } from "../test/data-manager-token";
import { jobRunner } from "./job-runner";
import { decrypt, encrypt, secretAad } from "./secrets";
import { bindTransitCredentialAuthorization } from "./transit-credential-authorization";

const FEED_AAD = secretAad.serviceSecret("data-manager", "TRANSITOUS_API_KEYS");
const ORDINARY_AAD = secretAad.serviceSecret("data-manager", "ORDINARY_TOKEN");

import { transitCredentialRevision } from "./transit-credential-revision";
import { inspectFeedCredentials, previewFeedCredentialChanges } from "./transit-feed-credentials";

/** What one test changes in the shared database, agent and data-manager setup. */
interface CredentialScenario {
  /** The database also holds the configuration migration tables. */
  configurationMigration: boolean;
  /** The agent drops its first accepted prepare, apply and settle replies, and the
   * data manager loses its first prepare, hardlink and settle responses. */
  loseResponses: boolean;
  /** The agent holds this step's accepted reply until the test releases it, while
   * a native producer process is killed and replaced. */
  pauseAt: "configurationMaintenance.prepare" | "configurationMaintenance.apply" | null;
  /** The host supports hardlinks. */
  hardlinks: boolean;
}
const ORDINARY: CredentialScenario = {
  configurationMigration: false,
  loseResponses: false,
  pauseAt: null,
  hardlinks: true,
};
const it = base.extend<{ scenario: CredentialScenario }>({ scenario: ORDINARY });
/** Sets the scenario of the current suite's tests. */
function scenario(patch: Partial<CredentialScenario>) {
  it.override("scenario", { ...ORDINARY, ...patch });
}

const enabled = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1";
describe.skipIf(!enabled)(
  "actual pinned managed credentials / original configuration maintenance / PostgreSQL",
  () => {
    let pauseKind: CredentialScenario["pauseAt"] = null;
    let faults = false;
    const dropped = new Set<string>();
    let stopCoordinator: () => void;
    let releaseAdmission: (() => void) | undefined;
    const children: ReturnType<typeof spawn>[] = [];
    let wire: unknown[] = [];
    let journal: Awaited<ReturnType<typeof openOpsJobJournal>>;

    let migrated: Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
      host: Awaited<ReturnType<typeof ownedServiceHost>>,
      agent: ReturnType<typeof buildOpsAgentServer>,
      installation: ReturnType<typeof openControlInstallation>,
      dm: Awaited<ReturnType<typeof ownedDataManager>>;
    beforeAll(async () => {
      migrated = await createMigratedPostgresFixture();
    }, 90000);
    afterAll(async () => {
      await migrated?.stop();
    });
    it.beforeEach(async ({ scenario }) => {
      faults = scenario.loseResponses;
      dropped.clear();
      pauseKind = scenario.pauseAt;
      vi.stubEnv("OPENMAPX_RELEASE", "local");
      vi.stubEnv("OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL", migrated.connectionUri);
      vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x71).toString("base64url"));
      state.fixture = await createConfigurationPostgresFixture({
        withAccountAdministration: true,
        withConfigurationMigration: scenario.configurationMigration,
      });
      const schemas = Object.fromEntries(
        ["motis", "ops-agent", "api", "traefik", "postgis", "redis", "data-manager"].map((id) => [
          id,
          {
            type: "object",
            properties: {
              TRANSITOUS_API_KEYS: { type: "string", "x-openmapx-secret": true },
              ORDINARY_TOKEN: { type: "string", "x-openmapx-secret": true },
            },
          },
        ]),
      );
      host = await ownedServiceHost({
        schemas,
        actualComposeConfig: true,
        withCoordinator: true,
        withHardlinks: scenario.hardlinks,
      });
      state.services = host.loaded;
      installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((service) => service.manifest.id),
      });
      await installPinnedCredentialCatalog(host.root);
      // Data Manager reads the pins at its store and the credentials it consumes.
      vi.stubEnv("CATALOG_PINS_DIR", join(host.infraDir, "catalog-pins"));
      journal = await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json"));
      agent = buildOpsAgentServer({
        tokens: {
          api: host.token,
          "data-manager": Buffer.alloc(32, 23).toString("base64url"),
        },
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal,
        controlInstallation: installation,
      });
      wire = [];
      agent.addHook("preHandler", async (request) => {
        const kind = (request.body as { operation?: { kind?: string } } | undefined)?.operation
          ?.kind;
        if (kind) wire.push({ kind, phase: "entered", at: Date.now() });
      });
      agent.addHook("onSend", async (request, reply, payload) => {
        if ((request.body as { operation?: { kind?: string } } | undefined)?.operation?.kind) {
          const body = typeof payload === "string" ? JSON.parse(payload) : {};
          const kind = (request.body as { operation: { kind: string } }).operation.kind;
          wire.push({
            kind,
            phase: "response",
            status: reply.statusCode,
            errorClass: body.error?.class,
            at: Date.now(),
          });
          if (
            faults &&
            [
              "configurationMaintenance.prepare",
              "configurationMaintenance.apply",
              "configurationMaintenance.settle",
            ].includes(kind) &&
            reply.statusCode === 202 &&
            !dropped.has(kind)
          ) {
            dropped.add(kind);
            reply.raw.destroy();
          }
        }
        if (
          pauseKind &&
          (request.body as { operation?: { kind?: string } } | undefined)?.operation?.kind ===
            pauseKind &&
          reply.statusCode === 202
        )
          await new Promise<void>((resolve) => {
            releaseAdmission = resolve;
          });
        return payload;
      });
      const url = await agent.listen({ host: "127.0.0.1", port: 0 }),
        token = join(host.root, "api-token");
      writeFileSync(token, host.token, { mode: 0o600 });
      for (const [key, value] of Object.entries({
        OPS_AGENT_URL: url,
        OPS_AGENT_TOKEN_FILE: token,
      }))
        vi.stubEnv(key, value);
      dm = await ownedDataManager({
        sql: state.fixture.sql,
        infraDir: host.infraDir,
        serviceIds: host.loaded.map((service) => service.manifest.id),
        losePrepareResponseOnce: faults,
        loseHardlinkResponse: faults,
        loseSettleResponseOnce: faults,
      });
      vi.stubEnv("DATA_MANAGER_URL", dm.baseUrl);
      vi.stubEnv("DATA_MANAGER_TOKEN_FILE", dataManagerTokenFile(dm.token));
      const dmRow = {
        ...host.row,
        Id: "c".repeat(64),
        ConfigImage: "example/data-manager:1",
        Labels: { ...host.row.Labels, "com.docker.compose.service": "data-manager" },
      };
      host.setRows([host.row, dmRow]);
      stopCoordinator = () => host.setRows([host.row, { ...dmRow, State: "exited" }]);
      host.setCreatingProcess(async (args) => {
        if (!args.includes("--force-recreate")) return;
        const revision = services.currentConfigurationGeneration(host.infraDir);
        if (!revision) throw Error("Actual committed configuration generation unavailable");
        const compose = services.stackComposeArgs(host.stack),
          options = {
            signal: new AbortController().signal,
            timeout: 15000,
            maxBuffer: 1024 * 1024,
          };
        const config = JSON.parse(
            (await host.execFile("docker", [...compose, "config", "--format", "json"], options))
              .stdout,
          ),
          hash = (
            await host.execFile("docker", [...compose, "config", "--hash", "data-manager"], options)
          ).stdout
            .trim()
            .replace(/^.*\s/s, "");
        const row = {
            ...dmRow,
            Id: "d".repeat(64),
            Labels: {
              ...dmRow.Labels,
              "com.docker.compose.project.working_dir": dirname(
                services.configurationGenerationComposeFile(host.infraDir, revision),
              ),
              "com.docker.compose.project.config_files":
                services.configurationGenerationComposeFile(host.infraDir, revision),
              "com.docker.compose.config-hash": hash,
            },
          },
          service = config.services["data-manager"];
        host.setRows([host.row, row]);
        host.setRuntimeInspections({
          [row.Id]: {
            Id: row.Id,
            Image: row.Image,
            State: { Status: "running", Running: true, Health: { Status: "healthy" } },
            Config: {
              Image: row.ConfigImage,
              Labels: row.Labels,
              Env: Object.entries(service.environment ?? {}).map(
                ([key, value]) => `${key}=${value}`,
              ),
            },
            Mounts: [
              ...(service.volumes ?? []).map(
                (value: { source: string; target: string; type: string; read_only?: boolean }) => ({
                  Type: value.type,
                  Source: value.source,
                  Destination: value.target,
                  RW: !value.read_only,
                }),
              ),
              ...(service.secrets ?? []).map((value: { source: string; target: string }) => ({
                Type: "bind",
                Source: config.secrets[value.source].file,
                Destination: `/run/secrets/${value.target}`,
                RW: false,
              })),
            ],
          },
        });
      });
      const source = join(host.infraDir, "data/source-osm");
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "fixture.pbf"), "public-osm-fixture");
    }, 90000);
    afterEach(async () => {
      releaseAdmission?.();
      releaseAdmission = undefined;
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      children.length = 0;
      await dm?.close();
      await agent?.close();
      if (installation) closeControlInstallation(installation);
      await state.fixture?.stop();
      if (host) rmSync(host.root, { recursive: true, force: true });
      vi.unstubAllEnvs();
      state.services = [];
    });
    async function authorizedInput(options: { seed?: boolean } = {}) {
      const actor = randomUUID();
      await state.fixture.db.insert(schema.user).values({
        id: actor,
        name: "Synthetic admin",
        email: `${actor}@example.test`,
        emailVerified: true,
        role: "admin",
      });
      const login = async () => {
        const id = randomUUID(),
          at = new Date();
        await state.fixture.db.insert(schema.session).values({
          id,
          userId: actor,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000),
          createdAt: at,
          updatedAt: at,
        });
        await state.fixture.db.insert(schema.sessionAuthAssurance).values({
          sessionId: id,
          userId: actor,
          method: "password",
          authenticatedAt: at,
          originIndependentPasswordLogin: true,
        });
        return {
          id,
          userId: actor,
          authenticatedAt: at,
          method: "password" as const,
          mfaConfigured: false,
        };
      };
      const old = await login(),
        operationKey = `opk1_${randomUUID().replaceAll("-", "")}`;
      const { readCatalogPinSet } = await import("@openmapx/core/catalog-pins");
      const pins = readCatalogPinSet(host.root);
      assert.exists(pins, "no catalog pin set is installed");
      const catalog = pins.generationId;
      const prior = {
        serviceId: "data-manager",
        key: "TRANSITOUS_API_KEYS",
        ...encrypt('{"orphan":" untouched "}', FEED_AAD),
        createdAt: new Date(),
        updatedAt: new Date(),
        updatedBy: null,
      };
      if (options.seed !== false) await state.fixture.db.insert(schema.serviceSecret).values(prior);
      const [currentRow] = await state.fixture.db.select().from(schema.serviceSecret);
      const preview = await previewFeedCredentialChanges({
        actorId: actor,
        catalogRevisionId: catalog,
        expectedCredentialsRevision: transitCredentialRevision(currentRow),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(host.infraDir),
        changes: [{ key: "de/A", action: "set", value: "synthetic-private-key" }],
        operationKey,
      });
      const reauth = new AdminActionReauthentication(state.fixture.db),
        challenge = await reauth.start({
          actorId: actor,
          startingSessionId: old.id,
          purpose: "transit.credential.update",
          targetId: catalog,
          intentFingerprint: preview.intentFingerprint,
        });
      await new Promise((resolve) => setTimeout(resolve, 2));
      const fresh = await login();
      await reauth.complete({
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        session: fresh,
      });
      const input = {
        actorId: actor,
        previewId: preview.previewId,
        intentFingerprint: preview.intentFingerprint,
        operationKey,
      };
      await bindTransitCredentialAuthorization({
        ...input,
        transitProofToken: challenge.challengeId,
        sessionId: fresh.id,
        nonce: challenge.nonce.toString("base64url"),
      });
      return { input, catalog, challenge, preview, sessionId: fresh.id, nonce: challenge.nonce };
    }
    describe("with configuration migration", () => {
      scenario({ configurationMigration: true });
      it("staged mixed credential import consumes both proofs atomically under one original maintenance root", async () => {
        const { input: initial, catalog, sessionId } = await authorizedInput();
        const { previewCredentialTransfer } = await import(
          "./configuration-migration/credential-preview"
        );
        await state.fixture.db
          .update(schema.serviceSecret)
          .set(
            encrypt(
              JSON.stringify({
                orphan: "untouched",
                retained: "existing",
                unselected: "preserved orphan",
              }),
              FEED_AAD,
            ),
          )
          .where(eq(schema.serviceSecret.serviceId, "data-manager"));
        const importedMap = JSON.stringify({
          "de/A": "a".repeat(7000),
          orphan: "b".repeat(7000),
          retained: "c".repeat(7000),
        });
        // Actual declared source vault export under a different source master key.
        vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x92).toString("base64url"));
        await state.fixture.db
          .update(schema.serviceSecret)
          .set(encrypt(importedMap, FEED_AAD))
          .where(eq(schema.serviceSecret.key, "TRANSITOUS_API_KEYS"));
        await state.fixture.db.insert(schema.serviceSecret).values({
          serviceId: "data-manager",
          key: "ORDINARY_TOKEN",
          ...encrypt("synthetic ordinary credential", ORDINARY_AAD),
        });
        const { exportCredentialSelection } = await import(
          "./configuration-migration/credential-preview"
        );
        const envelope = await exportCredentialSelection({
          actorId: initial.actorId,
          selection: [
            { scope: "service", id: "data-manager", key: "ORDINARY_TOKEN" },
            { scope: "service", id: "data-manager", key: "TRANSITOUS_API_KEYS" },
          ],
          passphrase: "synthetic transfer passphrase",
        });
        await state.fixture.db.delete(schema.serviceSecret);
        vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x71).toString("base64url"));
        await state.fixture.db.insert(schema.serviceSecret).values({
          serviceId: "data-manager",
          key: "TRANSITOUS_API_KEYS",
          ...encrypt(
            JSON.stringify({
              orphan: "untouched",
              retained: "existing",
              unselected: "preserved orphan",
            }),
            FEED_AAD,
          ),
        });
        const [prior] = await state.fixture.db.select().from(schema.serviceSecret);
        const preview = await previewCredentialTransfer({
          actorId: initial.actorId,
          envelope,
          passphrase: "synthetic transfer passphrase",
          choices: {
            entries: [
              { scope: "service", id: "data-manager", key: "ORDINARY_TOKEN", action: "import" },
              {
                scope: "service",
                id: "data-manager",
                key: "TRANSITOUS_API_KEYS",
                action: "import",
              },
            ],
            feedMap: {
              catalogRevisionId: catalog,
              expectedCredentialsRevision: transitCredentialRevision(prior),
              setKeys: ["de/A", "orphan", "retained"],
              deleteKeys: [],
            },
          },
        });
        expect(preview.applyable).toBe(true);
        const reauth = new AdminActionReauthentication(state.fixture.db),
          importProof = await reauth.start({
            actorId: initial.actorId,
            startingSessionId: sessionId,
            purpose: "credential.import",
            targetId: preview.previewId,
            intentFingerprint: preview.intentFingerprint,
          }),
          transitProof = await reauth.start({
            actorId: initial.actorId,
            startingSessionId: sessionId,
            purpose: "transit.credential.update",
            targetId: catalog,
            intentFingerprint: preview.intentFingerprint,
            nonce: importProof.nonce,
          });
        await new Promise((resolve) => setTimeout(resolve, 2));
        const fresh = {
          id: randomUUID(),
          userId: initial.actorId,
          authenticatedAt: new Date(),
          method: "password" as const,
          mfaConfigured: false,
        };
        await state.fixture.db.insert(schema.session).values({
          id: fresh.id,
          userId: fresh.userId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000),
          createdAt: fresh.authenticatedAt,
          updatedAt: fresh.authenticatedAt,
        });
        await state.fixture.db.insert(schema.sessionAuthAssurance).values({
          sessionId: fresh.id,
          userId: fresh.userId,
          method: "password",
          authenticatedAt: fresh.authenticatedAt,
          originIndependentPasswordLogin: true,
        });
        for (const challengeId of [importProof.challengeId, transitProof.challengeId])
          await reauth.complete({ challengeId, nonce: importProof.nonce, session: fresh });
        const result = await jobRunner
          .runImmediateConfigurationMigration({
            actorId: initial.actorId,
            operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
            kind: "credentials",
            previewId: preview.previewId,
            fingerprint: preview.intentFingerprint,
            expectedCurrentRevisionId: preview.expectedCurrentRevisionId,
            proof: {
              sessionId: fresh.id,
              nonce: importProof.nonce,
              importProofToken: importProof.challengeId,
              transitProofToken: transitProof.challengeId,
            },
          })
          .catch(async (error) => {
            const jobs = await state.fixture.db.select().from(schema.adminJob);
            console.log(
              "MIGRATION_FAILURE_DIAGNOSTIC",
              jobs.map((j) => {
                const r = j.result as Record<string, unknown> | null;
                return {
                  status: j.status,
                  type: j.type,
                  failure: (j.protocol as { handler?: { _migrationFailure?: unknown } })?.handler
                    ?._migrationFailure,
                  configuration: r?.configuration,
                  phase: (j.protocol as { candidate?: { phase?: unknown } })?.candidate?.phase,
                };
              }),
            );
            throw error;
          });
        expect(result.outcome).toBe("applied");
        const rows = await state.fixture.db.select().from(schema.serviceSecret),
          ordinary = rows.find((r) => r.key === "ORDINARY_TOKEN"),
          managed = rows.find((r) => r.key === "TRANSITOUS_API_KEYS");
        expect(ordinary && decrypt(ordinary, ORDINARY_AAD)).toBe("synthetic ordinary credential");
        expect(managed && JSON.parse(decrypt(managed, FEED_AAD))).toEqual({
          "de/A": "a".repeat(7000),
          orphan: "b".repeat(7000),
          retained: "c".repeat(7000),
          unselected: "preserved orphan",
        });
        const proofs = await state.fixture.db.select().from(schema.adminActionReauthentication);
        expect(
          proofs
            .filter((p) => [importProof.challengeId, transitProof.challengeId].includes(p.id))
            .map((p) => p.status),
        ).toEqual(["consumed", "consumed"]);
        expect(dm.preparePosts).toBe(1);
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(1);
        expect(services.readAppliedTransitCredentialsRevision(host.infraDir)).toBe(
          transitCredentialRevision(managed),
        );
        const logs = await state.fixture.db.select().from(schema.adminJobLog),
          jobs = await state.fixture.db.select().from(schema.adminJob);
        expect(JSON.stringify({ logs, jobs })).not.toContain("synthetic ordinary credential");
        expect(JSON.stringify({ logs, jobs })).not.toContain("synthetic transfer passphrase");
      }, 90000);
      it("staged portable platform and pending auth share the same guarded candidate transaction", async () => {
        const { input } = await authorizedInput();
        const { createDurableOpsKey } = await import("./ops-client");
        const preview = await jobRunner.runImmediateConfigurationMigrationPreview({
          actorId: input.actorId,
          operationKey: createDurableOpsKey("migration.platform.preview", randomUUID()),
          document: {
            format: "openmapx-configuration",
            version: 1,
            exportedAt: new Date().toISOString(),
            settings: {
              "legal.hosting.locations": "Synthetic migrated locations",
              "auth.passwordMinLength": 12,
            },
            platform: {
              version: 1,
              defaultRegion: { source: "database", value: "europe/austria" },
            },
            integrations: [],
            serviceConfigs: [],
            bindings: [],
            installations: [],
            prerequisites: [],
          },
        });
        expect(preview.platform?.configuration.defaultRegion).toEqual({
          source: "database",
          value: "europe/austria",
        });
        const result = await jobRunner.runImmediateConfigurationMigration({
          actorId: input.actorId,
          operationKey: createDurableOpsKey("migration.platform.apply", randomUUID()),
          previewId: preview.previewId,
          fingerprint: preview.fingerprint,
          kind: "migration",
          platformAuthorization: {
            confirmations: {
              domain: false,
              dnsTls: false,
              oauth: false,
              passkeys: false,
              alternateLogin: false,
            },
          },
        });
        expect(result.outcome).toBe("partial");
        expect(result.steps.find((s) => s.id === "auth.passwordMinLength")).toMatchObject({
          scope: "pending-auth",
          status: "pending",
        });
        const settings = await state.fixture.db.select().from(schema.systemSetting);
        expect(settings.find((r) => r.key === "auth.passwordMinLength")?.value).toBe(12);
        await expect(
          (await import("../account/auth-policy")).loadAuthPolicy(state.fixture.db),
        ).resolves.toMatchObject({ passwordMinLength: 8 });
        expect(services.readAppliedConfiguration(host.infraDir).platform?.defaultRegion).toEqual({
          source: "database",
          value: "europe/austria",
        });
        expect(dm.preparePosts).toBe(1);
      }, 90000);
    });
    describe("with lost agent and data-manager responses", () => {
      scenario({ loseResponses: true });
      it("consumes one real purpose proof and commits a preserved map through one original guard, recreation and active mounted revision", async () => {
        const startedAt = Date.now();
        const { input, catalog, challenge } = await authorizedInput();
        const competing = await authorizedInput({ seed: false }),
          applying = jobRunner.applyImmediateTransitCredentials(input);
        const until = Date.now() + 30000;
        while (dm.preparePosts === 0) {
          if (Date.now() > until) throw Error("Original preparation not observed");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await expect(jobRunner.applyImmediateTransitCredentials(competing.input)).rejects.toThrow();
        const result = await applying;
        const [unusedProof] = await state.fixture.db
          .select()
          .from(schema.adminActionReauthentication)
          .where(eq(schema.adminActionReauthentication.id, competing.challenge.challengeId));
        expect(unusedProof?.status).toBe("completed");
        expect(result.configuration).toMatchObject({ outcome: "committed", followUp: "complete" });
        const row = itemAt(await state.fixture.db.select().from(schema.serviceSecret), 0);
        expect(JSON.parse(decrypt(row, FEED_AAD))).toEqual({
          orphan: " untouched ",
          "de/A": "synthetic-private-key",
        });
        expect(result.credentialsRevision).toBe(transitCredentialRevision(row));
        const [proof] = await state.fixture.db
          .select()
          .from(schema.adminActionReauthentication)
          .where(eq(schema.adminActionReauthentication.id, challenge.challengeId));
        expect(proof?.status).toBe("consumed");
        // The first prepare reply is lost; the agent repeats the same body.
        expect(dm.preparePosts).toBe(2);
        // So is the first /link answer: the agent asks again under the same key and
        // observes the one application data-manager ran under the maintenance's
        // lease, beside its prepared fence.
        expect(dm.posts).toBe(2);
        const links = await state.fixture
          .sql`SELECT status, execution_input FROM data_manager.job WHERE kind = 'generation-link' AND admitted_at >= ${new Date(startedAt).toISOString()}::text::timestamptz`;
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ status: "succeeded" });
        expect(itemAt(links, 0).execution_input.leaseId).toEqual(expect.any(String));
        expect(await dm.fenceStates()).toEqual(["settled"]);
        expect(dropped.size).toBe(3);
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(1);
        expect(services.readAppliedTransitCredentialsRevision(host.infraDir)).toBe(
          result.credentialsRevision,
        );
        const view = await inspectFeedCredentials({ catalogRevisionId: catalog });
        // Data Manager reports what it reads, not the revision the host applied.
        expect(view).toMatchObject({ appliedCredentialsRevision: null, pendingApplication: false });
        expect(JSON.stringify(view)).not.toContain("synthetic-private-key");
        expect(await jobRunner.applyImmediateTransitCredentials(input)).toEqual(result);
        expect(dm.preparePosts).toBe(2);
        const [job] = await state.fixture.db.select().from(schema.adminJob);
        expect(job?.status).toBe("succeeded");
        const logs = await state.fixture.db.select().from(schema.adminJobLog),
          audit = await state.fixture.db.select().from(schema.adminAuditLog);
        expect(JSON.stringify({ logs, audit })).not.toContain("synthetic-private-key");
        expect(JSON.stringify({ payload: job?.payload, result: job?.result })).not.toContain(
          "synthetic-private-key",
        );
      }, 120000);
    });
    describe.each([
      { phase: "candidate_prepared", pauseAt: "configurationMaintenance.prepare" },
      // The saved case pauses at the agent's apply, whose first step writes the generation.
      { phase: "rows_saved", pauseAt: "configurationMaintenance.apply" },
    ] as const)("phase=$phase", ({ phase, pauseAt }) => {
      scenario({ pauseAt });
      it("recovers a killed native credential producer without consuming or applying twice", async () => {
        const { input } = await authorizedInput(),
          database = new URL(migrated.connectionUri);
        database.searchParams.set("search_path", state.fixture.schema);
        // Every API process of one installation shares its secret, which keys
        // the immediate job's intent digest.
        const authSecret =
          process.env.BETTER_AUTH_SECRET ?? "synthetic-transit-native-auth-fixture";
        vi.stubEnv("BETTER_AUTH_SECRET", authSecret);
        const loader = createRequire(new URL("../../package.json", import.meta.url)).resolve(
            "tsx/esm",
          ),
          script = fileURLToPath(
            new URL("./__tests__/fixtures/native-transit-credentials-api.ts", import.meta.url),
          );
        const start = (reconcile = false) => {
          const child = spawn(process.execPath, ["--import", loader, script], {
            cwd: host.root,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
              ...process.env,
              DATABASE_URL: database.toString(),
              OPENMAPX_ROOT_DIR: host.root,
              NODE_ENV: "test",
              BETTER_AUTH_SECRET: authSecret,
            },
          });
          children.push(child);
          let output = "";
          child.stdout.on("data", (chunk) => {
            output += chunk;
          });
          child.stderr.on("data", () => {});
          const exited = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) => resolve(code));
          });
          child.stdin.end(JSON.stringify({ ...input, reconcile }));
          return { child, exited, output: () => output };
        };
        const waitFor = async (check: () => boolean | Promise<boolean>, ms = 90000) => {
          const deadline = Date.now() + ms;
          while (!(await check())) {
            if (Date.now() > deadline) throw Error("Original credential checkpoint not observed");
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        };
        const first = start();
        await waitFor(
          () =>
            Boolean(releaseAdmission) &&
            journal
              .records()
              .some(
                (record) => record.operation.kind === pauseKind && record.state === "succeeded",
              ),
        );
        const [before] = await state.fixture.db.select().from(schema.adminJob),
          [proof] = await state.fixture.db.select().from(schema.adminActionReauthentication),
          [secret] = await state.fixture.db.select().from(schema.serviceSecret);
        assert.isDefined(before, "the credential job row is missing");
        expect(proof?.status).toBe(phase === "rows_saved" ? "consumed" : "completed");
        expect((before.protocol as { candidate: { phase: string } }).candidate.phase).toBe(phase);
        first.child.kill("SIGKILL");
        await first.exited;
        releaseAdmission?.();
        releaseAdmission = undefined;
        const lease = (before.protocol as { observationLeaseUntil: string }).observationLeaseUntil;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, Date.parse(lease) - Date.now() + 100)),
        );
        const replacement = start(true);
        const code = await replacement.exited;
        console.info(
          "Native recovery result",
          JSON.stringify({ code, output: replacement.output() }),
        );
        expect(code).toBe(phase === "rows_saved" ? 0 : 2);
        const [after] = await state.fixture.db.select().from(schema.adminJob),
          [afterProof] = await state.fixture.db.select().from(schema.adminActionReauthentication),
          [afterSecret] = await state.fixture.db.select().from(schema.serviceSecret);
        assert.isDefined(after, "the credential job row is missing after recovery");
        expect(after.id).toBe(before.id);
        expect(after.status).toBe(phase === "rows_saved" ? "succeeded" : "failed");
        expect(afterProof?.consumedAt).toEqual(proof?.consumedAt);
        expect(afterSecret).toEqual(secret);
        expect(dm.preparePosts).toBe(1);
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(
          phase === "rows_saved" ? 1 : 0,
        );
        if (phase === "candidate_prepared") {
          const replay = await jobRunner.applyImmediateTransitCredentials(input);
          expect(replay.configuration.outcome).toBe("not_committed");
        }
        expect(
          (after.result as { transitCredentials: { credentialsRevision: string } })
            .transitCredentials.credentialsRevision,
        ).toBe(transitCredentialRevision(secret));
      }, 240000);
    });

    describe("without hardlink support", () => {
      scenario({ hardlinks: false });
      it("refuses an empty-plan credential follow-up when the original DM is stopped, before proof consumption or admission", async () => {
        // No service produces or consumes a hardlinked input, so the plan is empty.
        expect(
          host.loaded.flatMap((s) => [
            ...(s.manifest.produces ?? []),
            ...(s.manifest.consumes ?? []),
          ]),
        ).toEqual([]);
        const { input, challenge } = await authorizedInput();
        stopCoordinator();
        const [before] = await state.fixture.db.select().from(schema.serviceSecret);
        await expect(jobRunner.applyImmediateTransitCredentials(input)).rejects.toThrow();
        expect(
          wire.filter(
            (value) => (value as { kind: string }).kind === "configurationMaintenance.prepare",
          ),
        ).toHaveLength(0);
        const [after] = await state.fixture.db.select().from(schema.serviceSecret),
          [proof] = await state.fixture.db
            .select()
            .from(schema.adminActionReauthentication)
            .where(eq(schema.adminActionReauthentication.id, challenge.challengeId));
        expect(after).toEqual(before);
        expect(proof?.status).toBe("completed");
        expect(dm.preparePosts).toBe(0);
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(0);
      }, 90000);
    });
    it("rejects a nominal patch whose values differ from its immutable reviewed private preview", async () => {
      const { input, catalog, challenge, preview, sessionId, nonce } = await authorizedInput();
      const { withAdministrativeConfigurationJob, withAdministrativeConfigurationWriter } =
        await import("./administrative-configuration-writer-owner");
      const {
        withTransitCredentialProofContext,
        prepareFeedCredentialImportPatch,
        authorizePreparedFeedCredentialPatch,
      } = await import("./transit-feed-credential-participant");
      const attempted = Promise.withResolvers<void>();
      jobRunner.register("integration.reload", async (ctx) => {
        try {
          await withAdministrativeConfigurationJob(ctx, () =>
            withAdministrativeConfigurationWriter(
              { actorId: input.actorId, operationKey: input.operationKey, integrationIds: [] },
              async (writer) =>
                withTransitCredentialProofContext(
                  { actorId: input.actorId, sessionId, nonce },
                  async () => {
                    const patch = await prepareFeedCredentialImportPatch({
                      actorId: input.actorId,
                      catalogRevisionId: catalog,
                      expectedCredentialsRevision: preview.credentialsRevision,
                      expectedCurrentRevisionId: preview.expectedCurrentRevisionId,
                      changes: [{ key: "de/A", action: "set", value: "synthetic-private-kex" }],
                      importPreviewId: preview.previewId,
                      operationKey: input.operationKey,
                    });
                    await authorizePreparedFeedCredentialPatch({
                      patch,
                      writer,
                      authorization: { kind: "direct", transitProofToken: challenge.challengeId },
                      preview,
                    });
                  },
                ),
            ),
          );
          attempted.resolve();
          return {};
        } catch (error) {
          attempted.reject(error);
          throw error;
        }
      });
      const id = await jobRunner.enqueue("integration.reload", {}, input.actorId);
      const outcome = await attempted.promise.then(
        () => null,
        (error) => error,
      );
      await vi.waitFor(async () => {
        const [job] = await state.fixture.db
          .select()
          .from(schema.adminJob)
          .where(eq(schema.adminJob.id, id));
        expect(["succeeded", "failed"]).toContain(job?.status);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("TRANSIT_CREDENTIALS_CHANGED");
      const [proof] = await state.fixture.db
        .select()
        .from(schema.adminActionReauthentication)
        .where(eq(schema.adminActionReauthentication.id, challenge.challengeId));
      expect(proof?.status).toBe("completed");
      expect(dm.preparePosts).toBe(0);
      expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(0);
    }, 90000);
  },
);
