import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { services as coreServices } from "@openmapx/core/server";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schema";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";
import type { JobContext } from "./job-runner";

/**
 * The install job against migrated PostgreSQL: its settings, name claims and
 * bookkeeping are real rows; the operations agent and Docker are faked at the
 * wrappers the job calls.
 */
const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresFixture>> | null,
  healthFailure: null as Error | null,
  onRender: null as (() => Promise<void>) | null,
  onStart: null as (() => void) | null,
  published: [] as unknown[],
  /** Docker's volumes, by name, with the extension their label names. */
  volumes: new Map<string, string>(),
  repository: "https://github.com/example/demo.git",
}));

vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.db;
  },
  get sql() {
    if (!state.fixture) throw Error("The Postgres fixture is not started");
    return state.fixture.sql;
  },
}));
vi.mock("./release-status", () => ({ readReleaseStatus: async () => ({ open: false }) }));
vi.mock("./extension-store", () => ({
  normalizeExtensionLocator: (value: string) => value,
  isExtensionCompatible: () => true,
  resolveDirectExtensionManifest: async () =>
    extension("operator-ext", "https://github.com/example/operator-demo.git", "operator-demo"),
  getKillSwitch: async () => ({ removed: new Map(), critical: new Map(), stale: false }),
}));
const enforceRevocations = vi.hoisted(() => vi.fn(async () => ({ flagged: [], cleared: [] })));
vi.mock("./extension-revocation-check", () => ({ enforceRevocations }));
vi.mock("../integration-host", () => ({
  getAllIntegrations: () => [],
  reloadIntegrations: async (
    _context: unknown,
    _id: unknown,
    commit?: Parameters<typeof import("../integration-host").reloadIntegrations>[2],
  ) => {
    const result = { message: "ok", reloaded: 0, enabled: 0 };
    await commit?.(result);
    return result;
  },
  failedIntegrationLoads: () => [],
  heldBackIntegrationLoads: () => [],
}));
vi.mock("../utils/docker-compose", () => ({
  dockerComposeAction: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  dockerComposePs: async () => [{ service: "postgis", state: "running", health: "healthy" }],
}));
vi.mock("./admin-cli", () => ({
  getServiceSelectionSummary: async () => ({ source: "file", selectedRoots: [], effectiveIds: [] }),
}));
vi.mock("./trusted-config-operations", () => ({
  applyTrustedConfiguration: async () => ({ revisionId: "revision_1", enabledServiceIds: [] }),
}));
vi.mock("./admin-ops", () => ({
  renderAndPersistCompose: async () => {
    await state.onRender?.();
    return { revisionId: `cfg1_${"a".repeat(43)}` };
  },
  serviceStart: async () => {
    state.onStart?.();
  },
}));
vi.mock("./extension-recovery", () => ({
  withExtensionChangeLock: (work: () => Promise<unknown>) => work(),
  recoverInterruptedExtensionChanges: async () => undefined,
}));
vi.mock("./capability-consumers", () => ({
  capabilityEndpointSnapshot: async () => new Map(),
  applyChangedCapabilityConsumers: async () => undefined,
}));
vi.mock("./extension-health-wait", () => ({
  waitForExtensionServicesHealthy: async () => {
    if (state.healthFailure) throw state.healthFailure;
  },
}));
vi.mock("./extension-data-removal", async (actual) => ({
  ...(await actual<typeof import("./extension-data-removal")>()),
  provisionExtensionDatabase: async () => [],
  removeExtensionDatabase: async () => ({ removedRoles: [], removedSchemas: [] }),
  readExtensionVolumes: async (extensionId: string) => ({
    labelled: [...state.volumes].filter(([, owner]) => owner === extensionId).map(([name]) => name),
    foreign: [],
  }),
  removeExtensionVolumes: async (extensionId: string, options: { keep?: readonly string[] }) => {
    const removed = [...state.volumes]
      .filter(([name, owner]) => owner === extensionId && !options.keep?.includes(name))
      .map(([name]) => name);
    for (const name of removed) state.volumes.delete(name);
    return { removed };
  },
  removeExtensionNetworks: async () => ({ removed: [], inUse: [] }),
}));
const demoManifest = (id: string) => ({
  id,
  name: id,
  version: "1.0.0",
  platform: "1.0",
  quality: "community",
  container: {
    image: `registry.example.test/${id}`,
    tag: "1.0.0",
    memory: "256m",
    digest: `sha256:${"b".repeat(64)}`,
  },
  configSchema: {
    type: "object",
    properties: {
      DEMO_SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
      DEMO_INSTANCE_ID: { type: "string" },
      DEMO_SESSION_KEY: { type: "string", "x-openmapx-secret": true },
      DEMO_LEGACY_TOKEN: { type: "string", "x-openmapx-secret": true },
    },
    required: ["DEMO_SECRETS_KEY"],
  },
});
vi.mock("./community-repositories", () => ({
  hashUrl: () => "1111111111111111",
  inspectServiceRepository: async (request: { url: string; serviceIds?: readonly string[] }) => ({
    url: request.url,
    repository: "1111111111111111",
    commit: "d".repeat(40),
    valid: true,
    problems: [],
    missingHostPaths: [],
    services: (request.serviceIds ?? []).map((id) => ({ manifest: demoManifest(id), path: id })),
  }),
  publishServiceRepository: async (request: { commit: string; serviceIds: string[] }) => {
    state.published.push(request);
    return {
      repository: "1111111111111111",
      commit: request.commit,
      transactionId: `txn1_${"a".repeat(24)}`,
      serviceIds: request.serviceIds,
    };
  },
  settleServiceRepository: async (request: { repository: string; outcome: string }) => ({
    repository: request.repository,
    outcome: request.outcome,
    changed: true,
  }),
  readCommunityServices: async () => ({
    services: [],
    repositories: [],
    reportedServiceIds: [],
    incompatible: [],
  }),
  removeServiceRepository: async () => ({ removed: true }),
}));
vi.mock("./service-registry", () => ({
  restoreEnabledServiceIds: () => undefined,
  getServiceRegistry: () => ({
    list: () =>
      ["demo", "operator-demo"].map((id) => ({
        manifest: demoManifest(id),
        isBuiltIn: false,
        enabled: false,
      })),
    get: (id: string) => ({
      manifest: demoManifest(id),
      isBuiltIn: false,
      enabled: false,
    }),
  }),
  initServiceRegistry: async () => undefined,
  communityServiceRepository: () => "1111111111111111",
}));

const enabled = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1";

function extension(
  id: string,
  repo = state.repository,
  service = "demo",
): coreServices.ExtensionManifest {
  return {
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    services: [{ repo, service }],
    config: [
      {
        key: "secretsKey",
        secret: true,
        generated: true,
        targets: [{ component: `service:${service}`, key: "DEMO_SECRETS_KEY" }],
      },
    ],
  } as coreServices.ExtensionManifest;
}

describe.skipIf(!enabled)("the install job on migrated PostgreSQL", () => {
  let installer: typeof import("./extension-installer");
  let review: typeof import("./extension-preview");

  beforeAll(async () => {
    state.fixture = await createMigratedPostgresFixture();
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
    installer = await import("./extension-installer");
    review = await import("./extension-preview");
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await state.fixture?.stop();
  });
  beforeEach(() => {
    state.healthFailure = null;
    state.onRender = null;
    state.onStart = null;
    state.published = [];
    state.volumes.clear();
  });

  /** A job row and its context, whose checkpoint persists like the job runner's. */
  async function job(
    payload: Record<string, unknown>,
    existing?: JobContext,
    type: "extension.install" | "extension.remove" = "extension.install",
  ): Promise<JobContext> {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    const id = existing?.jobId ?? randomUUID();
    const execution = { owner: randomUUID(), version: (existing?.execution?.version ?? 0) + 1 };
    if (existing)
      await fixture.db
        .update(schema.adminJob)
        .set({ protocol: { execution } })
        .where(eq(schema.adminJob.id, id));
    else
      await fixture.db.insert(schema.adminJob).values({
        id,
        type,
        payload,
        status: "running",
        protocol: { execution },
      });
    const { jobCheckpoint, replaceJobCheckpoint } = await import("./admin-job-state");
    const ctx: JobContext = {
      jobId: id,
      jobType: type,
      execution,
      payload,
      signal: new AbortController().signal,
      checkpointResult: existing?.checkpointResult ?? {},
      protocol: { execution },
      log: async () => {},
      setProgress: async () => {},
      checkpoint: async (value) => {
        const [saved] = await fixture.db
          .update(schema.adminJob)
          .set(replaceJobCheckpoint(value))
          .where(eq(schema.adminJob.id, id))
          .returning();
        if (!saved) throw Error("job row missing");
        ctx.checkpointResult = jobCheckpoint(saved.result, saved.protocol);
      },
    };
    return ctx;
  }
  async function confirmed(manifest: coreServices.ExtensionManifest) {
    const preview = await review.previewExtensionInstall({ manifest, sourceTrust: "community" });
    return { manifest, sourceTrust: "community" as const, confirmation: preview.confirmation };
  }
  const rows = async (extensionId: string) => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    return {
      settings: await fixture.db
        .select({ key: schema.extensionSetting.key })
        .from(schema.extensionSetting)
        .where(eq(schema.extensionSetting.extensionId, extensionId)),
      claims: await fixture.db
        .select({ name: schema.extensionNameClaim.name })
        .from(schema.extensionNameClaim)
        .where(eq(schema.extensionNameClaim.extensionId, extensionId)),
      installed: await fixture.db
        .select({ id: schema.installedExtension.id })
        .from(schema.installedExtension)
        .where(eq(schema.installedExtension.id, extensionId)),
    };
  };

  it("rolls a first install back to no settings, claims or records", async () => {
    const payload = await confirmed(extension("rollback-ext"));
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    const ctx = await job(payload);
    await expect(installer.handleExtensionInstallJob(ctx)).rejects.toThrow(
      'Install failed at step "health.wait"',
    );
    expect(await rows("rollback-ext")).toEqual({ settings: [], claims: [], installed: [] });
  }, 60_000);

  it("keeps the generated secret when an interrupted install resumes from the same job", async () => {
    const payload = await confirmed(extension("resume-ext"));
    const { OpsObservationPending } = await import("./ops-client");
    state.healthFailure = new OpsObservationPending(
      { kind: "stack.status", operationKey: "opk1_interrupted-health-wait" },
      "transport",
    );
    const first = await job(payload);
    await expect(installer.handleExtensionInstallJob(first)).rejects.toBeInstanceOf(
      OpsObservationPending,
    );
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    const generated = async () =>
      (
        await fixture.db
          .select()
          .from(schema.extensionSetting)
          .where(eq(schema.extensionSetting.extensionId, "resume-ext"))
      ).map(({ key, ciphertext, generated }) => ({ key, ciphertext, generated }));
    const afterFirstAttempt = await generated();
    expect(afterFirstAttempt).toEqual([
      { key: "secretsKey", ciphertext: expect.any(String), generated: true },
    ]);
    state.healthFailure = null;
    const resumed = await job(payload, first);
    enforceRevocations.mockClear();
    enforceRevocations.mockRejectedValueOnce(new Error("feed check failed"));
    await expect(installer.handleExtensionInstallJob(resumed)).resolves.toMatchObject({
      id: "resume-ext",
    });
    // Checked against a fresh read once the install is committed; a failed
    // check does not fail the committed install.
    expect(enforceRevocations).toHaveBeenCalledWith({
      only: "resume-ext",
      maxAgeMs: 0,
      exceptJobId: resumed.jobId,
    });
    expect(await generated()).toEqual(afterFirstAttempt);
    expect(state.published).toHaveLength(1);
    expect((await rows("resume-ext")).installed).toEqual([{ id: "resume-ext" }]);
  }, 60_000);

  it("leaves the installed version's rows as they were when an update fails, and renders it again", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    const withInstance = (version: string): coreServices.ExtensionManifest => ({
      ...extension("update-ext"),
      version,
      config: [
        ...(extension("update-ext").config ?? []),
        {
          key: "instanceId",
          default: "maps.example.org",
          targets: [{ component: "service:demo", key: "DEMO_INSTANCE_ID" }],
        },
      ],
    });
    const installed = await job(await confirmed(withInstance("1.0.0")));
    await installer.handleExtensionInstallJob(installed);
    const stored = () =>
      fixture.db
        .select()
        .from(schema.extensionSetting)
        .where(eq(schema.extensionSetting.extensionId, "update-ext"));
    const before = await stored();

    const { listExtensionSettingRows } = await import("./extension-settings");
    const rendered: Array<string | null | undefined> = [];
    state.onRender = async () => {
      const rows = await listExtensionSettingRows();
      rendered.push(rows.find((row) => row.key === "instanceId")?.value);
    };
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    const update = await job({
      ...(await confirmed(withInstance("1.1.0"))),
      backup: false,
      settings: [{ key: "instanceId", value: "next.example.org" }],
    });
    await expect(installer.handleExtensionInstallJob(update)).rejects.toThrow(
      /^Update failed at step "health\.wait"/,
    );
    // The update's start saw its value; the rollback renders the installed one.
    expect(rendered).toEqual(["next.example.org", "maps.example.org"]);
    expect(await stored()).toEqual(before);
  }, 60_000);

  it("removes the rows a failed update added, keeping only a generated value the installed version never reads", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    const target = (key: string) => [{ component: "service:demo", key }];
    const installedVersion: coreServices.ExtensionManifest = {
      ...extension("added-ext"),
      config: [
        ...(extension("added-ext").config ?? []),
        { key: "instanceId", targets: target("DEMO_INSTANCE_ID") },
      ],
    };
    const nextVersion: coreServices.ExtensionManifest = {
      ...installedVersion,
      version: "1.1.0",
      config: [
        ...(extension("added-ext").config ?? []),
        { key: "instanceId", default: "eu.example.org", targets: target("DEMO_INSTANCE_ID") },
        { key: "sessionKey", secret: true, generated: true, targets: target("DEMO_SESSION_KEY") },
        { key: "legacyToken", secret: true, targets: target("DEMO_LEGACY_TOKEN") },
      ],
    };
    await installer.handleExtensionInstallJob(await job(await confirmed(installedVersion)));
    // A generated value an older version created and the installed one dropped.
    const { listExtensionSettingRows, sealExtensionSettings } = await import(
      "./extension-settings"
    );
    const [legacy] = sealExtensionSettings(nextVersion, { legacyToken: "kept-from-before" });
    if (!legacy?.sealed) throw Error("not sealed");
    await fixture.db.insert(schema.extensionSetting).values({
      extensionId: "added-ext",
      key: "legacyToken",
      targets: target("DEMO_LEGACY_TOKEN"),
      generated: true,
      ...legacy.sealed,
    });
    const stored = () =>
      fixture.db
        .select()
        .from(schema.extensionSetting)
        .where(eq(schema.extensionSetting.extensionId, "added-ext"))
        .orderBy(schema.extensionSetting.key);
    const before = await stored();
    expect(before.map((row) => [row.key, row.value])).toEqual([
      ["legacyToken", null],
      ["secretsKey", null],
    ]);

    const rendered: Array<string | null | undefined> = [];
    state.onRender = async () => {
      const rows = await listExtensionSettingRows();
      rendered.push(
        rows.find((row) => row.extensionId === "added-ext" && row.key === "instanceId")?.value,
      );
    };
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    const update = await job({
      ...(await confirmed(nextVersion)),
      backup: false,
      settings: [{ key: "legacyToken", value: "entered-for-the-update" }],
    });
    await expect(installer.handleExtensionInstallJob(update)).rejects.toThrow(
      /failed at step "health\.wait"/,
    );
    const after = await stored();
    expect(after.filter((row) => row.key !== "sessionKey")).toEqual(before);
    // Kept for the next attempt of the update, which finds the same value.
    expect(after.find((row) => row.key === "sessionKey")).toMatchObject({
      generated: true,
      ciphertext: expect.any(String),
    });
    // The update's start saw its default; the installed version renders without
    // it, and never reads the generated value it does not declare.
    expect(rendered).toEqual(["eu.example.org", undefined]);
    expect(
      (await listExtensionSettingRows()).filter(
        (row) => row.extensionId === "added-ext" && row.key === "sessionKey",
      ),
    ).toEqual([]);
  }, 60_000);

  it("gives a retried update the generated value its first attempt set up, and removes only the volumes the attempts made", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    const installedVersion = extension("retry-ext");
    const nextVersion: coreServices.ExtensionManifest = {
      ...installedVersion,
      version: "1.1.0",
      config: [
        ...(installedVersion.config ?? []),
        {
          key: "sessionKey",
          secret: true,
          generated: true,
          targets: [{ component: "service:demo", key: "DEMO_SESSION_KEY" }],
        },
      ],
    };
    state.onStart = () => state.volumes.set("openmapx_openmapx-demo-data", "retry-ext");
    await installer.handleExtensionInstallJob(await job(await confirmed(installedVersion)));

    const sessionKey = async () =>
      (
        await fixture.db
          .select({
            key: schema.extensionSetting.key,
            ciphertext: schema.extensionSetting.ciphertext,
          })
          .from(schema.extensionSetting)
          .where(eq(schema.extensionSetting.extensionId, "retry-ext"))
      ).find((row) => row.key === "sessionKey")?.ciphertext;
    // The value the update's services start with: their data is set up with it.
    const startedWith: Array<string | null | undefined> = [];
    state.onRender = async () => {
      startedWith.push(await sessionKey());
    };
    state.onStart = () => state.volumes.set("openmapx_openmapx-demo-sessions", "retry-ext");
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const update = await job({ ...(await confirmed(nextVersion)), backup: false });
      await expect(installer.handleExtensionInstallJob(update)).rejects.toThrow(
        /failed at step "health\.wait"/,
      );
      // The installed version's volume stays; the one the update made goes.
      expect([...state.volumes.keys()]).toEqual(["openmapx_openmapx-demo-data"]);
    }
    // Each attempt renders twice: its own start, then the rollback's.
    expect(startedWith).toHaveLength(4);
    expect(startedWith[0]).toEqual(expect.any(String));
    expect(startedWith[2]).toBe(startedWith[0]);
  }, 60_000);

  it("keeps the data an uninstall kept when a reinstall fails, and removes what the reinstall made", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    state.onStart = () => state.volumes.set("openmapx_openmapx-demo-data", "kept-ext");
    await installer.handleExtensionInstallJob(await job(await confirmed(extension("kept-ext"))));
    // What an uninstall that keeps the data leaves: the volume, claims and settings, no record.
    await fixture.db
      .delete(schema.installedExtension)
      .where(eq(schema.installedExtension.id, "kept-ext"));
    expect((await rows("kept-ext")).claims).not.toEqual([]);

    state.onStart = () => state.volumes.set("openmapx_openmapx-demo-cache", "kept-ext");
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    const reinstall = await job(await confirmed(extension("kept-ext")));
    await expect(installer.handleExtensionInstallJob(reinstall)).rejects.toThrow(
      'Install failed at step "health.wait"',
    );
    expect([...state.volumes.keys()]).toEqual(["openmapx_openmapx-demo-data"]);
    // The record taken before the first mutation is in the job's durable checkpoint.
    const [saved] = await fixture.db
      .select({ result: schema.adminJob.result, protocol: schema.adminJob.protocol })
      .from(schema.adminJob)
      .where(eq(schema.adminJob.id, reinstall.jobId));
    const { jobCheckpoint } = await import("./admin-job-state");
    const checkpoint = jobCheckpoint(saved?.result, saved?.protocol) as {
      _extensionWorkflow: { body: string };
    };
    const workflow = JSON.parse(checkpoint._extensionWorkflow.body) as {
      steps: Record<string, { result?: unknown }>;
    };
    expect(workflow.steps["volumes.before"]?.result).toEqual(["openmapx_openmapx-demo-data"]);
  }, 60_000);

  it("leaves the settings an uninstall kept as they were when a reinstall fails", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    const target = (key: string) => [{ component: "service:demo", key }];
    const withInstance = (extra: coreServices.ExtensionManifest["config"] = []) => ({
      ...extension("kept-settings-ext"),
      config: [
        ...(extension("kept-settings-ext").config ?? []),
        { key: "instanceId", targets: target("DEMO_INSTANCE_ID") },
        ...(extra ?? []),
      ],
    });
    await installer.handleExtensionInstallJob(
      await job({
        ...(await confirmed(
          withInstance([
            { key: "legacyToken", secret: true, targets: target("DEMO_LEGACY_TOKEN") },
          ]),
        )),
        settings: [
          { key: "instanceId", value: "kept.example.org" },
          { key: "legacyToken", value: "kept-token" },
        ],
      }),
    );
    await fixture.db
      .delete(schema.installedExtension)
      .where(eq(schema.installedExtension.id, "kept-settings-ext"));
    const stored = () =>
      fixture.db
        .select()
        .from(schema.extensionSetting)
        .where(eq(schema.extensionSetting.extensionId, "kept-settings-ext"))
        .orderBy(schema.extensionSetting.key);
    const before = await stored();

    const { listExtensionSettingRows } = await import("./extension-settings");
    const rendered: Array<string | null | undefined> = [];
    state.onRender = async () => {
      const rows = await listExtensionSettingRows();
      rendered.push(
        rows.find((row) => row.extensionId === "kept-settings-ext" && row.key === "instanceId")
          ?.value,
      );
    };
    state.healthFailure = new Error("Services did not become healthy within 15 minutes: demo");
    // The reinstalled version no longer declares `legacyToken` and gets a new instance.
    const reinstall = await job({
      ...(await confirmed(withInstance())),
      settings: [{ key: "instanceId", value: "new.example.org" }],
    });
    await expect(installer.handleExtensionInstallJob(reinstall)).rejects.toThrow(
      /failed at step "health\.wait"/,
    );
    expect(rendered[0]).toBe("new.example.org");
    expect(await stored()).toEqual(before);
  }, 60_000);

  it("reinstalls over the data a keep-data uninstall left, reusing it", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    state.onStart = () => state.volumes.set("openmapx_openmapx-demo-data", "reuse-ext");
    await installer.handleExtensionInstallJob(await job(await confirmed(extension("reuse-ext"))));
    // A database role's password, as the role provisioning stores it.
    await fixture.db.insert(schema.serviceSecret).values({
      serviceId: "demo",
      key: "DEMO_DATABASE_PASSWORD",
      ciphertext: "role-password-ciphertext",
      iv: "iv",
      tag: "tag",
      keyVersion: 1,
      ownerExtensionId: "reuse-ext",
    });
    const kept = async () => ({
      settings: (
        await fixture.db
          .select()
          .from(schema.extensionSetting)
          .where(eq(schema.extensionSetting.extensionId, "reuse-ext"))
      ).map(({ key, ciphertext, iv, tag, generated }) => ({ key, ciphertext, iv, tag, generated })),
      claims: (
        await fixture.db
          .select({ kind: schema.extensionNameClaim.kind, name: schema.extensionNameClaim.name })
          .from(schema.extensionNameClaim)
          .where(eq(schema.extensionNameClaim.extensionId, "reuse-ext"))
      ).sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`)),
      rolePasswords: (
        await fixture.db
          .select({ key: schema.serviceSecret.key, ciphertext: schema.serviceSecret.ciphertext })
          .from(schema.serviceSecret)
          .where(eq(schema.serviceSecret.ownerExtensionId, "reuse-ext"))
      ).sort((a, b) => a.key.localeCompare(b.key)),
      volumes: [...state.volumes].filter(([, owner]) => owner === "reuse-ext").map(([n]) => n),
    });
    const installed = await kept();
    expect(installed.settings).toEqual([
      expect.objectContaining({
        key: "secretsKey",
        generated: true,
        ciphertext: expect.any(String),
      }),
    ]);
    expect(installed.claims).not.toEqual([]);
    expect(installed.rolePasswords).toEqual([
      { key: "DEMO_DATABASE_PASSWORD", ciphertext: "role-password-ciphertext" },
    ]);

    await expect(
      installer.handleExtensionRemoveJob(
        await job({ id: "reuse-ext", data: "keep" }, undefined, "extension.remove"),
      ),
    ).resolves.toMatchObject({ id: "reuse-ext", data: "keep" });
    expect((await rows("reuse-ext")).installed).toEqual([]);
    expect(await kept()).toEqual(installed);

    state.onStart = () => {
      if (![...state.volumes.values()].includes("reuse-ext"))
        state.volumes.set("openmapx_openmapx-demo-fresh", "reuse-ext");
    };
    await expect(
      installer.handleExtensionInstallJob(await job(await confirmed(extension("reuse-ext")))),
    ).resolves.toMatchObject({ id: "reuse-ext" });
    expect((await rows("reuse-ext")).installed).toEqual([{ id: "reuse-ext" }]);
    // The same generated value, the same names and role password, and no new volume.
    expect(await kept()).toEqual(installed);
  }, 60_000);

  it("refuses a second extension that asks for a retained name, before any mutation", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    await fixture.db.delete(schema.installedExtension);
    await fixture.db.delete(schema.extensionNameClaim);
    // What a kept-data uninstall of the owner leaves: its claims, no record.
    await fixture.db.insert(schema.extensionNameClaim).values({
      kind: "service",
      name: "demo",
      extensionId: "owner-ext",
      source: state.repository,
    });
    const imposter = extension("imposter-ext", "https://github.com/someone-else/demo.git");
    const preview = await review.previewExtensionInstall({
      manifest: imposter,
      sourceTrust: "community",
    });
    expect(preview.confirmation).toBeNull();
    expect(preview.problems).toContain('Service id "demo" belongs to extension "owner-ext"');
    const ctx = await job({
      manifest: imposter,
      sourceTrust: "community",
      confirmation: "a".repeat(64),
    });
    await expect(installer.handleExtensionInstallJob(ctx)).rejects.toThrow(
      'Service id "demo" belongs to extension "owner-ext"',
    );
    expect(state.published).toEqual([]);
    expect(await rows("imposter-ext")).toEqual({ settings: [], claims: [], installed: [] });
  }, 60_000);
  it("admits one host install, records its origin and lets the live worker claim it", async () => {
    const fixture = state.fixture;
    if (!fixture) throw Error("no fixture");
    const { runHostExtensionCommand } = await import("./extension-host-command");
    const { jobRunner } = await import("./job-runner");
    const target = {
      manifestUrl: "https://github.com/example/demo/releases/download/v1/extension.json",
    };
    const run = (request: unknown) =>
      runHostExtensionCommand(
        Readable.from([Buffer.from(JSON.stringify(request))]),
        join(import.meta.dirname, "../db/migrations"),
      );
    const resolved = await run({ action: "resolve", target });
    expect(resolved).toMatchObject({ outcome: "resolved", installedVersion: null });
    if (resolved.outcome !== "resolved") throw Error("no resolution");
    const reviewed = await run({
      action: "preview",
      target,
      inspections: {
        identity: coreServices.extensionReviewIdentity(resolved),
        repositories: [
          {
            url: "https://github.com/example/operator-demo.git",
            commit: "d".repeat(40),
            services: [{ manifest: demoManifest("operator-demo"), path: "operator-demo" }],
            missingHostPaths: [],
          },
        ],
        integrations: [],
      },
    });
    expect(reviewed).toMatchObject({
      outcome: "preview",
      preview: { problems: [], extension: { id: "operator-ext" } },
    });
    if (reviewed.outcome !== "preview") throw Error("no review");
    const request = {
      action: "install",
      target: { ...target, confirmation: reviewed.preview.confirmation },
    };
    // Publishing requires the previous rollback to have finished, even
    // when it belonged to a different extension and was parked at restart.
    const [recovering] = await fixture.db
      .insert(schema.adminJob)
      .values({
        type: "extension.install",
        status: "running",
        payload: { manifest: { id: "another-ext" } },
        result: {
          rollback: { outcome: "incomplete" },
          observation: { reason: "recovery_required" },
        },
      })
      .returning({ id: schema.adminJob.id });
    if (!recovering) throw Error("missing interrupted install");
    try {
      expect(await run(request)).toEqual({ outcome: "refused", reason: "recovery" });
      expect(
        await fixture.db
          .select()
          .from(schema.adminAuditLog)
          .where(eq(schema.adminAuditLog.targetId, "operator-ext")),
      ).toEqual([]);
    } finally {
      await fixture.db.delete(schema.adminJob).where(eq(schema.adminJob.id, recovering.id));
    }
    const results = await Promise.all([run(request), run(request)]);
    expect(results).toContainEqual({ outcome: "refused", reason: "busy" });
    const queued = results.find((r) => r.outcome === "queued");
    if (!queued) throw Error("Admission did not queue a job");
    const { jobId } = queued;
    const job = async () =>
      (await fixture.db.select().from(schema.adminJob).where(eq(schema.adminJob.id, jobId)))[0];
    expect(await job()).toMatchObject({
      status: "queued",
      type: "extension.install",
      createdByUserId: null,
      payload: { confirmation: request.target.confirmation, sourceTrust: "community" },
    });
    const audit = await fixture.db
      .select()
      .from(schema.adminAuditLog)
      .where(eq(schema.adminAuditLog.targetId, "operator-ext"));
    expect(audit).toEqual([
      expect.objectContaining({
        actorUserId: null,
        action: "extension.install",
        details: expect.objectContaining({ origin: "host", jobId }),
      }),
    ]);
    expect(JSON.stringify(audit)).not.toContain(target.manifestUrl);
    const handler = vi.fn(installer.handleExtensionInstallJob);
    jobRunner.register("extension.install", handler);
    // No HTTP request and no enqueue in the worker process. Its ordinary
    // reconciliation pass notices the committed row.
    await jobRunner.reconcile();
    await vi.waitFor(async () => expect((await job())?.status).toMatch(/^(failed|succeeded)$/), {
      timeout: 8000,
    });
    const done = await job();
    expect({ status: done?.status, error: done?.error }).toMatchObject({
      status: "succeeded",
      error: null,
    });
    await jobRunner.reconcile();
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await rows("operator-ext")).installed).toEqual([{ id: "operator-ext" }]);
  }, 30_000);

  it.each(["enable", "disable", "remove", "purge"] as const)(
    "queues one host %s with its matching audit entry, even with concurrent requests",
    async (action) => {
      const fixture = state.fixture;
      if (!fixture) throw Error("no fixture");
      const { runHostExtensionCommand } = await import("./extension-host-command");
      const id = `owned-${action}`;
      if (action === "purge") {
        await fixture.db.insert(schema.extensionNameClaim).values({
          kind: "service",
          name: "purge-example",
          extensionId: id,
          source: state.repository,
        });
      } else {
        await fixture.db.insert(schema.installedExtension).values({
          id,
          name: id,
          installedVersion: "1.0.0",
          enabled: action !== "enable",
          manifest: extension(id),
        });
      }
      const target = action === "remove" ? { id, data: "keep" } : { id };
      const run = () =>
        runHostExtensionCommand(
          Readable.from([Buffer.from(JSON.stringify({ action, target }))]),
          join(import.meta.dirname, "../db/migrations"),
        );
      const replies = await Promise.all([run(), run()]);
      expect(replies).toContainEqual({ outcome: "refused", reason: "busy" });
      const queued = replies.find((reply) => reply.outcome === "queued");
      if (!queued) throw Error("No queued request");
      const jobs = await fixture.db
        .select()
        .from(schema.adminJob)
        .where(
          and(
            eq(schema.adminJob.type, `extension.${action}`),
            sql`${schema.adminJob.payload}->>'id' = ${id}`,
          ),
        );
      expect(jobs).toMatchObject([
        {
          id: queued.jobId,
          createdByUserId: null,
          status: "queued",
          payload: { ...target, actorId: null },
        },
      ]);
      const audits = await fixture.db
        .select()
        .from(schema.adminAuditLog)
        .where(eq(schema.adminAuditLog.targetId, id));
      expect(audits).toMatchObject([
        {
          actorUserId: null,
          action: `extension.${action}`,
          details: { origin: "host", jobId: queued.jobId },
        },
      ]);
    },
  );
});
