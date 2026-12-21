import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "./app";
import { createMigratedPostgresFixture } from "./test/postgres-fixture";

const describeDatabase = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

/**
 * The start hooks createApp() and start() called, by name. Background hooks
 * only record the call; the hooks serving needs record it and run.
 */
const hooks = vi.hoisted(() => {
  const calls: string[] = [];
  const record =
    <A extends unknown[], R>(name: string, run: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name);
      return run(...args);
    };
  const done = () => Promise.resolve();
  return { calls, record, done };
});

vi.mock("./integration-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./integration-host")>();
  return {
    ...actual,
    recoverInterruptedIntegrationTasks: hooks.record("recoverInterruptedIntegrationTasks", () =>
      Promise.resolve(0),
    ),
    startAttributionLicenseWatch: hooks.record(
      "startAttributionLicenseWatch",
      actual.startAttributionLicenseWatch,
    ),
    startIntegrationHealthRefresh: hooks.record(
      "startIntegrationHealthRefresh",
      actual.startIntegrationHealthRefresh,
    ),
  };
});
vi.mock("./integration-scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./integration-scheduler")>();
  return {
    ...actual,
    createIntegrationScheduler: (deps: Parameters<typeof actual.createIntegrationScheduler>[0]) => {
      hooks.calls.push(`integration scheduler runTasks=${deps.runTasks}`);
      return actual.createIntegrationScheduler(deps);
    },
  };
});
vi.mock("./services/data-use-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./services/data-use-policy")>();
  return {
    ...actual,
    startDataUsePolicyRefresh: hooks.record(
      "startDataUsePolicyRefresh",
      actual.startDataUsePolicyRefresh,
    ),
  };
});
vi.mock("./privacy/encrypted-source-spool", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./privacy/encrypted-source-spool")>()),
  janitorEncryptedSourceSpools: hooks.record("janitorEncryptedSourceSpools", hooks.done),
}));
vi.mock("./services/configuration-migration/staging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/configuration-migration/staging")>()),
  startMigrationStagePruning: hooks.record("startMigrationStagePruning", () => {}),
}));
vi.mock("./privacy/cleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./privacy/cleanup")>()),
  runPrivacyDatabaseCleanup: hooks.record("runPrivacyDatabaseCleanup", hooks.done),
}));
vi.mock("./privacy/notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./privacy/notifications")>();
  return {
    ...actual,
    createPrivacyNotificationWorker: (
      ...args: Parameters<typeof actual.createPrivacyNotificationWorker>
    ) => ({
      ...actual.createPrivacyNotificationWorker(...args),
      start: hooks.record("privacyNotificationWorker.start", () => {}),
    }),
  };
});
vi.mock("./privacy/operations-monitor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./privacy/operations-monitor")>();
  return {
    ...actual,
    createPrivacyOperationsMonitor: (
      ...args: Parameters<typeof actual.createPrivacyOperationsMonitor>
    ) => ({
      ...actual.createPrivacyOperationsMonitor(...args),
      start: hooks.record("privacyOperationsMonitor.start", () => {}),
    }),
  };
});
vi.mock("./privacy/deadline-reminders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./privacy/deadline-reminders")>()),
  schedulePrivacyDeadlineReminders: hooks.record("schedulePrivacyDeadlineReminders", hooks.done),
}));
vi.mock("./services/backup-schedule-observation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/backup-schedule-observation")>()),
  observeBackupSchedule: hooks.record("observeBackupSchedule", hooks.done),
}));
vi.mock("./services/integration-task-runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/integration-task-runs")>()),
  pruneIntegrationTaskRuns: hooks.record("pruneIntegrationTaskRuns", hooks.done),
}));
vi.mock("./account/account-mail-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./account/account-mail-outbox")>()),
  startAccountMailWorker: hooks.record("startAccountMailWorker", () => hooks.done),
}));
vi.mock("./services/job-reconciliation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/job-reconciliation")>()),
  startAdminJobReconciliation: hooks.record("startAdminJobReconciliation", () => {}),
}));
vi.mock("./services/scheduler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/scheduler")>()),
  startPeriodicTasks: hooks.record("startPeriodicTasks", () => {}),
}));
vi.mock("./services/extension-revocation-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/extension-revocation-check")>()),
  registerExtensionRevocationCheck: hooks.record("registerExtensionRevocationCheck", () => {}),
  enforceRevocations: hooks.record("enforceRevocations", hooks.done),
}));
vi.mock("./services/update-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/update-check")>()),
  registerUpdateCheck: hooks.record("registerUpdateCheck", () => {}),
}));
vi.mock("./services/backups-tick", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/backups-tick")>()),
  registerBackupsTick: hooks.record("registerBackupsTick", () => {}),
}));
vi.mock("./services/backup-targets/retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/backup-targets/retention")>()),
  registerBackupsTargetRetention: hooks.record("registerBackupsTargetRetention", () => {}),
}));
vi.mock("./services/operations-sweep", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/operations-sweep")>()),
  registerOperationsSweep: hooks.record("registerOperationsSweep", () => {}),
}));
vi.mock("./services/attention-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/attention-notifications")>()),
  registerAttentionNotifications: hooks.record("registerAttentionNotifications", () => {}),
}));
vi.mock("./services/extension-compatibility", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./services/extension-compatibility")>()),
  // A serve-only process holds incompatible code back in itself, without attention items.
  startExtensionReconciliation: (options?: { attention?: boolean }) => {
    hooks.calls.push(
      options?.attention === false ? "holdBackIncompatibleCode" : "startExtensionReconciliation",
    );
  },
}));

/** What only the process that runs the background work starts. */
const BACKGROUND_HOOKS = [
  "recoverInterruptedIntegrationTasks",
  "janitorEncryptedSourceSpools",
  "startMigrationStagePruning",
  "runPrivacyDatabaseCleanup",
  "scrubExpiredHandoffs",
  "privacyNotificationWorker.start",
  "privacyOperationsMonitor.start",
  "schedulePrivacyDeadlineReminders",
  "observeBackupSchedule",
  "pruneIntegrationTaskRuns",
  "startAccountMailWorker",
  "jobRunner.initialize",
  "startAdminJobReconciliation",
  "registerExtensionRevocationCheck",
  "registerUpdateCheck",
  "registerBackupsTick",
  "registerBackupsTargetRetention",
  "registerOperationsSweep",
  "registerAttentionNotifications",
  "startPeriodicTasks",
  "startExtensionReconciliation",
  "enforceRevocations",
].sort();
/** What serving reads, so every process starts it. */
const SERVING_HOOKS = [
  "startAttributionLicenseWatch",
  "startDataUsePolicyRefresh",
  "startIntegrationHealthRefresh",
];

const CLOSED_LOCAL_URL = "http://127.0.0.1:9";

describeDatabase("the background work of createApp() and start()", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
  let customIntegrations: string;
  let runtimeDir: string;

  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    await fixture.sql`INSERT INTO installed_extension (last_operation_id, manifest, id,name,installed_version) VALUES ('tx', '{}', 'missing-parent','Missing','1.0.0')`;
    customIntegrations = await mkdtemp(join(tmpdir(), "openmapx-serve-only-integrations-"));
    // An installed integration with a scheduled task, so the scheduler exists.
    const installed = join(customIntegrations, "serve-only-demo");
    await mkdir(join(installed, "dist", "backend"), { recursive: true });
    await writeFile(
      join(installed, "manifest.json"),
      JSON.stringify({
        id: "serve-only-demo",
        name: "Serve Only Demo",
        version: "1.0.0",
        platform: "1.0",
        license: "MIT",
        domains: ["knowledge"],
        quality: "community",
        backend: { entry: "dist/backend/index.mjs" },
      }),
    );
    await writeFile(
      join(installed, "dist", "backend", "index.mjs"),
      'export function setup(ctx) {\n  ctx.schedule("tick", { everyMs: 60000, deadlineMs: 5000 }, async () => {});\n}\n',
    );
    runtimeDir = await mkdtemp(join(tmpdir(), "openmapx-serve-only-runtime-"));
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PORT", "0");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("LOG_LEVEL", "silent");
    vi.stubEnv("DATABASE_URL", fixture.connectionUri);
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("BETTER_AUTH_SECRET", "fixture-secret-with-enough-length-for-auth-0123456789");
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0xab).toString("base64url"));
    vi.stubEnv("CORS_ORIGIN", "https://web.example.test");
    vi.stubEnv("OSM_API_URL", CLOSED_LOCAL_URL);
    vi.stubEnv("OSM_WEB_URL", CLOSED_LOCAL_URL);
    vi.stubEnv("OSM_DISCOVERY_URL", `${CLOSED_LOCAL_URL}/.well-known/openid-configuration`);
    vi.stubEnv("OPENMAPX_CUSTOM_INTEGRATIONS_DIR", customIntegrations);
    vi.stubEnv("OPENMAPX_TRUST_CHECKOUT_INTEGRATIONS", "1");
    vi.stubEnv("OPENMAPX_API_RUNTIME_DIR", runtimeDir);
    vi.stubEnv("OPENMAPX_SAFE_MODE", "");
    // Integration setup may request its upstreams; keep this suite off the network.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("External network forbidden in the application fixture");
      }),
    );
  }, 240_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(customIntegrations, { recursive: true, force: true });
    await rm(runtimeDir, { recursive: true, force: true });
    await fixture?.stop();
  }, 60_000);

  describe.each([
    { mode: "serve-only", flag: "1", background: false },
    { mode: "default", flag: "", background: true },
  ])("$mode", ({ flag, background }) => {
    let app: App;

    beforeAll(async () => {
      vi.resetModules();
      hooks.calls.length = 0;
      vi.stubEnv("OPENMAPX_API_SERVE_ONLY", flag);
      const { MobileAuthHandoffService } = await import("./services/mobileAuthHandoff");
      vi.spyOn(MobileAuthHandoffService.prototype, "scrubExpired").mockImplementation(
        hooks.record("scrubExpiredHandoffs", hooks.done),
      );
      const { jobRunner } = await import("./services/job-runner");
      vi.spyOn(jobRunner, "initialize").mockImplementation(
        hooks.record("jobRunner.initialize", hooks.done),
      );
      const stopPumping = jobRunner.stopPumping.bind(jobRunner);
      vi.spyOn(jobRunner, "stopPumping").mockImplementation(
        hooks.record("jobRunner.stopPumping", stopPumping),
      );
      const { createApp } = await import("./app");
      app = await createApp();
      expect(
        await fixture.sql`select detail from attention_item where key='extension-reinstall:missing-parent'`,
      ).toEqual([{ detail: expect.stringMatching(/reinstall.*openmapx ext install/) }]);
      await app.start();
    }, 240_000);

    afterAll(async () => {
      try {
        await app?.stop();
        const { extensionSql, integrationSql, sql } = await import("./db/index");
        await Promise.all([
          sql.end({ timeout: 5 }),
          integrationSql.end({ timeout: 5 }),
          extensionSql.end({ timeout: 5 }),
        ]);
      } finally {
        vi.restoreAllMocks();
      }
    }, 60_000);

    it(`${background ? "starts" : "starts none of"} the background work`, () => {
      const started = hooks.calls.filter((call) => BACKGROUND_HOOKS.includes(call));
      // The privacy retention loop runs the spool janitor too.
      if (background) expect([...new Set(started)].sort()).toEqual(BACKGROUND_HOOKS);
      else expect(started).toEqual([]);
      // Mocked modules survive vi.resetModules(), so the integration host and
      // its scheduler are created once, in the serve-only phase that runs first.
      if (!background) {
        expect(hooks.calls).toContain("integration scheduler runTasks=false");
        expect(hooks.calls).not.toContain("integration scheduler runTasks=true");
      }
      // A serve-only process refuses to pump before any request can queue a job.
      expect(hooks.calls.filter((call) => call === "jobRunner.stopPumping")).toHaveLength(
        background ? 0 : 1,
      );
    });

    it.skipIf(background)(
      "reloads saved provider changes without Redis on a serve-only replica",
      async () => {
        const host = await import("./integration-host");
        const { refreshDataUsePolicy } = await import("./services/data-use-policy");
        const { hostedSourceAllowed } = await import("./services/provider-access");
        const id = "serve-only-demo";
        expect(host.getIntegration(id)?.enabled).toBe(true);
        try {
          await fixture.sql`insert into integration_config(integration_id, config) values (${id}, '{"enabled":false}')`;
          await refreshDataUsePolicy();
          expect(hostedSourceAllowed("media")).toBe(false);
          await vi.waitFor(() => expect(host.getIntegration(id)?.enabled).toBe(false), {
            timeout: 30000,
          });
        } finally {
          await fixture.sql`delete from integration_config where integration_id = ${id}`;
          await vi.waitFor(
            async () => {
              await refreshDataUsePolicy();
              expect(host.getIntegration(id)?.enabled).toBe(true);
            },
            { timeout: 30000 },
          );
        }
      },
      75000,
    );

    it("starts what serving reads and serves health checks", async () => {
      for (const hook of SERVING_HOOKS) expect(hooks.calls).toContain(hook);
      expect(hooks.calls.includes("holdBackIncompatibleCode")).toBe(!background);
      expect(app.server.server.listening).toBe(true);
      const health = await app.server.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: "ok" });
      // A public route that reads the integration health kept in memory.
      const capabilities = await app.server.inject({ method: "GET", url: "/api/capabilities" });
      expect(capabilities.statusCode).toBe(200);
    });

    it.runIf(!background)("declares the scheduled task of the installed integration", async () => {
      const { activeIntegrationTasks } = await import("./integration-host");
      expect(activeIntegrationTasks()?.get("serve-only-demo")).toEqual(new Set(["tick"]));
    });
  });

  it.each(["integrations", "community", "extensions", "selection", "malformed parent"])(
    "serves with unavailable extension state (%s) and ignores unrecorded code",
    async (missing) => {
      vi.resetModules();
      const root = await mkdtemp(join(tmpdir(), "openmapx-api-mounts-"));
      const state = join(root, "infra/docker/state");
      const records = join(root, "integration-records");
      const mounts = {
        integrations: records,
        community: join(state, "host/community"),
        extensions: join(state, "host/extensions"),
        selection: join(state, "api/selection"),
      };
      for (const [name, path] of Object.entries(mounts)) {
        if (name !== missing) await mkdir(path, { recursive: true, mode: 0o700 });
      }
      if (missing === "malformed parent")
        await writeFile(join(mounts.extensions, "missing-parent.json"), "{");
      await fixture.sql`delete from attention_item where key='extension-reinstall:missing-parent'`;
      vi.stubEnv("OPENMAPX_ROOT_DIR", root);
      vi.stubEnv("OPENMAPX_API_SERVE_ONLY", "1");
      vi.stubEnv("OPENMAPX_TRUST_CHECKOUT_INTEGRATIONS", "");
      // Redirect the fixed image mount into this fixture, including discovery.
      vi.doMock("./services/agent-integrations", async (original) => ({
        ...(await original<typeof import("./services/agent-integrations")>()),
        DEPLOYED_INTEGRATION_RECORDS_DIR: records,
        installedIntegrationTrust: () => ({ kind: "records", directory: records }),
      }));
      let app: App | undefined;
      try {
        // Exercise the real loader with just one built-in for these five starts.
        const builtins = join(root, "integrations");
        await mkdir(join(builtins, "fixture"), { recursive: true });
        await writeFile(
          join(builtins, "fixture/manifest.json"),
          JSON.stringify({ id: "fixture", version: "1.0.0", domains: ["knowledge"] }),
        );
        const host = await import("./integration-host");
        const init = host.initIntegrations;
        vi.spyOn(host, "initIntegrations").mockImplementation((server, dirs) =>
          init(server, [{ directory: builtins, isBuiltIn: true }, ...dirs.slice(1)]),
        );
        const { createApp } = await import("./app");
        // The disposable database uses a test password. Exercise production
        // mount handling after its connection has been configured.
        vi.stubEnv("NODE_ENV", "production");
        app = await createApp();
        await app.start();
        expect((await app.server.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
        expect(host.getIntegration("serve-only-demo")).toBeUndefined();
        const { canLoadHostExtension, missingHostExtensionParents } = await import(
          "./services/extension-host-decision"
        );
        expect(await canLoadHostExtension("missing-parent", "serve-only-demo")).toBe(false);
        if (missing === "integrations")
          await expect(missingHostExtensionParents()).rejects.toMatchObject({ code: "ENOENT" });
        if (missing !== "malformed parent")
          expect(
            await fixture.sql`select key from attention_item where key='extension-reinstall:missing-parent'`,
          ).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
        vi.stubEnv("NODE_ENV", "test");
        vi.doUnmock("./services/agent-integrations");
        await app?.stop();
        const { extensionSql, integrationSql, sql } = await import("./db/index");
        await Promise.all([sql.end(), integrationSql.end(), extensionSql.end()]);
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
