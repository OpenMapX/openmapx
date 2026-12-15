import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiClient } from "@openmapx/core";
import { renderAdminComposeConfiguration } from "@openmapx/core/api-admin-sdk";
import { closeControlInstallation, openControlInstallation } from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import { services } from "@openmapx/core/server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../../ops-agent/src/__fixtures__/owned-service-host";
import { openOpsJobJournal } from "../../../../ops-agent/src/journal";
import { buildOpsAgentServer } from "../../../../ops-agent/src/server";
import { adminJob, attentionItem, user } from "../../db/schema";
import {
  createAdminTestApp,
  installAdminRouteMocks,
} from "../../routes/__tests__/admin-test-helpers";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
  services: [] as services.LoadedService[],
  /** Answers `release.status` for a scenario that runs no agent. */
  releaseStatus: null as null | (() => Promise<unknown>),
}));
vi.mock("../release-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../release-status")>();
  return {
    ...actual,
    readReleaseStatus: (...args: Parameters<typeof actual.readReleaseStatus>) =>
      state.releaseStatus
        ? (state.releaseStatus() as ReturnType<typeof actual.readReleaseStatus>)
        : actual.readReleaseStatus(...args),
  };
});
vi.mock("../../db", () => ({
  get db() {
    return state.fixture.db;
  },
  get sql() {
    return state.fixture.sql;
  },
}));

vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => state.services,
    get: (id: string) => state.services.find((service) => service.manifest.id === id),
    applyEnabledIds: (ids: Set<string>) => {
      for (const service of state.services) service.enabled = ids.has(service.manifest.id);
    },
  }),
}));
const adminMocks = installAdminRouteMocks();

import { JobOwnershipLost } from "../admin-job-state";
import type { JobContext } from "../job-runner";
import {
  MaintenanceRequestConflict,
  retainExtensionConsumerApply,
  retainMaintenanceJob,
} from "../retained-maintenance-job";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
dbDescribe("retained finite maintenance requests", () => {
  let root: string, actor: string;
  beforeAll(async () => {
    state.fixture = await createMigratedPostgresFixture();
    root = await mkdtemp(join(tmpdir(), "openmapx-maintenance-key-"));
    const token = join(root, "token");
    await writeFile(token, Buffer.alloc(32, 91).toString("base64url"), { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", token);
    actor = randomUUID();
    adminMocks.session.user.id = actor;
    await state.fixture.db.insert(user).values({
      id: actor,
      email: `${actor}@example.test`,
      name: "Synthetic administrator",
      role: "admin",
    });
  }, 90000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await state.fixture?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });
  const body = { serviceIds: ["motis"] };
  it.each([
    "extension.install",
    "extension.enable",
    "extension.disable",
    "extension.remove",
  ] as const)(
    "retains one Data Manager Apply for a host %s without a user account",
    async (jobType) => {
      const { applyChangedCapabilityConsumers, capabilityEndpointSnapshot } = await import(
        "../capability-consumers"
      );
      const { jobRunner } = await import("../job-runner");
      const wake = vi.spyOn(jobRunner, "wake").mockImplementation(() => {});
      const execution = { owner: randomUUID(), version: 2 };
      const jobId = randomUUID();
      const ctx = { jobId, jobType, execution } as JobContext;
      const { db } = state.fixture;
      await db.insert(adminJob).values({
        id: jobId,
        type: jobType,
        status: "running",
        protocol: { execution },
        payload: {},
        createdByUserId: null,
      });
      const applied = async () =>
        (await db.select().from(adminJob).where(eq(adminJob.type, "service.apply"))).filter(
          (job) => (job.payload as { service?: string }).service === "data-manager",
        );
      state.releaseStatus = async () => ({ update: null, progress: null, open: false });
      try {
        const dataManager: services.LoadedService = {
          manifest: {
            id: "data-manager",
            name: "Data Manager",
            version: "1.0",
            quality: "built-in",
            container: { image: "data-manager", tag: "1" },
          },
          directory: root,
          isBuiltIn: true,
          enabled: true,
        };
        const feed: services.LoadedService = {
          manifest: {
            id: "feed",
            name: "Feed",
            version: "1.0",
            quality: "community",
            platform: "1.0",
            provides: ["road-conditions-feed"],
            container: { image: "feed", tag: "1", expose: [8080] },
          },
          directory: root,
          isBuiltIn: false,
          enabled: true,
          extension: { id: "oc", approvedGrants: ["reachable-by-platform"] },
        };
        const adding = jobType === "extension.install" || jobType === "extension.enable";
        state.services = adding ? [dataManager] : [dataManager, feed];
        const before = await capabilityEndpointSnapshot();
        state.services = adding ? [dataManager, feed] : [dataManager];
        const apply = (job: JobContext) =>
          applyChangedCapabilityConsumers(job, before, "OpenConditions");
        const stale = { ...ctx, execution: { owner: randomUUID(), version: 1 } };
        await apply(stale);
        await apply({ ...ctx, jobId: randomUUID() });
        await apply({ ...ctx, jobType: adding ? "extension.remove" : "extension.install" });
        await apply({ ...ctx, jobType: "service.restart" });
        await expect(retainExtensionConsumerApply(ctx, "api")).rejects.toThrow("platform consumer");
        expect(wake).not.toHaveBeenCalled();
        expect(await applied()).toEqual([]);
        await Promise.all([apply(ctx), apply(ctx)]);
        const jobs = await applied();
        expect(jobs).toHaveLength(1);
        const job = itemAt(jobs, 0);
        expect(job).toMatchObject({
          status: "queued",
          createdByUserId: null,
          payload: {
            service: "data-manager",
            _maintenanceRequest: { actorId: null, key: expect.stringMatching(/^opk1_/) },
          },
        });
        expect(wake).toHaveBeenCalledTimes(2);
        // A superseded worker must not restore the warning after the new worker succeeded.
        await apply(stale);
        expect(
          await db
            .select()
            .from(attentionItem)
            .where(eq(attentionItem.key, "capability-consumer-apply:data-manager")),
        ).toEqual([]);
        await db
          .update(adminJob)
          .set({ status: "succeeded", finishedAt: new Date() })
          .where(eq(adminJob.id, job.id));
        await apply(ctx);
        expect(wake).toHaveBeenCalledTimes(3);
        expect((await applied()).map((entry) => entry.id)).toEqual([job.id]);
      } finally {
        wake.mockRestore();
        state.services = [];
        state.releaseStatus = null;
        await db
          .delete(adminJob)
          .where(inArray(adminJob.id, [jobId, ...(await applied()).map((job) => job.id)]));
      }
    },
  );
  it("keeps a recorded user on the consumer Apply and refuses a completed parent", async () => {
    const execution = { owner: randomUUID(), version: 1 };
    const jobId = randomUUID();
    const ctx = { jobId, jobType: "extension.install", execution } as JobContext;
    const { db } = state.fixture;
    await db.insert(adminJob).values({
      id: jobId,
      type: "extension.install",
      status: "running",
      protocol: { execution },
      payload: {},
      createdByUserId: actor,
    });
    const id = await retainExtensionConsumerApply(ctx, "data-manager");
    try {
      const [row] = await db.select().from(adminJob).where(eq(adminJob.id, id));
      expect(row).toMatchObject({
        createdByUserId: actor,
        payload: { _maintenanceRequest: { actorId: actor } },
      });
      await db
        .update(adminJob)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(adminJob.id, jobId));
      await expect(retainExtensionConsumerApply(ctx, "data-manager")).rejects.toThrow(
        JobOwnershipLost,
      );
    } finally {
      await db.delete(adminJob).where(inArray(adminJob.id, [jobId, id]));
    }
  });
  it("generates configuration only through the actual retained API job and production agent", async () => {
    const host = await ownedServiceHost();
    state.services = host.loaded;
    const installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((service) => service.manifest.id),
      }),
      journal = await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json")),
      agent = buildOpsAgentServer({
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal,
        controlInstallation: installation,
        tokens: { api: host.token, "data-manager": "d".repeat(43) },
      });
    const tokenFile = join(host.root, "render-api-token");
    writeFileSync(tokenFile, host.token, { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_URL", await agent.listen({ host: "127.0.0.1", port: 0 }));
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", tokenFile);
    vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x71).toString("base64url"));
    const { jobRunner } = await import("../job-runner"),
      { handleComposeRenderJob } = await import("../admin-compose-render"),
      { registerAdminComposeRoutes } = await import("../../routes/admin-compose");
    jobRunner.register("compose.render", handleComposeRenderJob);
    const api = await createAdminTestApp(registerAdminComposeRoutes, { prefix: "/api" }),
      url = await api.listen({ host: "127.0.0.1", port: 0 }),
      options = { client: createApiClient({ baseUrl: url }) };
    const request = {
        expectedCurrentRevisionId: host.initial.revisionId,
        confirmed: true as const,
      },
      key = { "idempotency-key": "actual-compose-render-retained-001" };
    try {
      const accepted = await renderAdminComposeConfiguration(request, key, options);
      expect(accepted.status).toBe(202);
      if (accepted.status !== 202) throw Error("Render unavailable");
      await vi.waitFor(
        async () => {
          const [row] = await state.fixture.db
            .select()
            .from(adminJob)
            .where(eq(adminJob.id, accepted.data.jobId));
          expect(row?.status, JSON.stringify({ error: row?.error, result: row?.result })).toBe(
            "succeeded",
          );
          expect(row?.result).toMatchObject({
            configuration: { outcome: "committed", followUp: "complete", restartRequired: true },
          });
        },
        { timeout: 20000, interval: 100 },
      );
      const rendered = services.currentConfigurationGeneration(host.infraDir);
      expect(rendered).not.toBe(host.initial.revisionId);
      expect(
        host.calls.some(
          (args) =>
            args.includes("up") ||
            args.includes("stop") ||
            args.includes("restart") ||
            args.includes("pull"),
        ),
      ).toBe(false);
      expect((await renderAdminComposeConfiguration(request, key, options)).data).toEqual(
        accepted.data,
      );
      expect(services.currentConfigurationGeneration(host.infraDir)).toBe(rendered);
      expect(journal.records().filter((job) => job.operation.kind === "stack.render")).toHaveLength(
        1,
      );
    } finally {
      await api.close();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const worker = jobRunner as unknown as { active: Map<string, unknown>; pumping: boolean };
      await vi.waitFor(() => {
        expect(worker.active.size).toBe(0);
        expect(worker.pumping).toBe(false);
      });
      await agent.close();
      closeControlInstallation(installation);
      state.services = [];
      rmSync(host.cleanupRoot, { recursive: true, force: true });
      vi.stubEnv("OPS_AGENT_TOKEN_FILE", join(root, "token"));
    }
  }, 60000);
  it("reuses service admission after lost audit acknowledgement before mutable capability checks", async () => {
    const host = await ownedServiceHost();
    state.services = host.loaded;
    const { adminServicesRoute } = await import("../../routes/admin-services"),
      api = await createAdminTestApp(adminServicesRoute, { prefix: "/api" }),
      key = "retained-service-apply-lost-audit-001",
      request = {
        method: "POST" as const,
        url: "/api/admin/services/motis/action",
        headers: { "idempotency-key": key },
        payload: { action: "apply" },
      };
    // No agent runs here to say whether an update is open; none is.
    state.releaseStatus = async () => ({ update: null, progress: null, open: false });
    try {
      adminMocks.writeAuditLog.mockRejectedValueOnce(Error("audit acknowledgement lost"));
      expect((await api.inject(request)).statusCode).toBe(500);
      const [original] = await state.fixture.db
        .select()
        .from(adminJob)
        .where(eq(adminJob.type, "service.apply"));
      assert.isDefined(original, "the apply job was not retained");
      (await import("../../utils/rate-limit")).serviceActionLimit.reset();
      const duplicate = await api.inject(request);
      expect(duplicate.statusCode).toBe(200);
      expect(duplicate.json().jobId).toBe(original.id);
      expect(
        await state.fixture.db.select().from(adminJob).where(eq(adminJob.type, "service.apply")),
      ).toHaveLength(1);
      state.services = [];
      (await import("../../utils/rate-limit")).serviceActionLimit.reset();
      expect((await api.inject(request)).json().jobId).toBe(original.id);
      (await import("../../utils/rate-limit")).serviceActionLimit.reset();
      expect((await api.inject({ ...request, payload: { action: "restart" } })).statusCode).toBe(
        409,
      );
    } finally {
      state.releaseStatus = null;
      await api.close();
      const { jobRunner } = await import("../job-runner"),
        runner = jobRunner as unknown as { active: Map<string, unknown>; pumping: boolean };
      await vi.waitFor(() => {
        expect(runner.active.size).toBe(0);
        expect(runner.pumping).toBe(false);
      });
      state.services = [];
      rmSync(host.cleanupRoot, { recursive: true, force: true });
    }
  }, 60000);
  it.each([
    "service.start",
    "service.stop",
    "service.restart",
    "service.core.restart",
    "service.apply",
    "service.batch.run",
    "backup.copy.run",
  ] as const)("serializes %s requests and preserves terminal duplicates", async (type) => {
    const request = type === "service.batch.run" ? { ...body, action: "restart" } : body,
      key = `same-retained-intent-${type}`,
      ids = await Promise.all(
        Array.from({ length: 3 }, () => retainMaintenanceJob(type, request, actor, key)),
      );
    expect(new Set(ids).size).toBe(1);
    const id = itemAt(ids, 0);
    await state.fixture.db
      .update(adminJob)
      .set({ status: "succeeded", result: { completed: true }, finishedAt: new Date() })
      .where(eq(adminJob.id, id));
    expect(await retainMaintenanceJob(type, request, actor, key)).toBe(id);
    const [row] = await state.fixture.db.select().from(adminJob).where(eq(adminJob.id, id));
    expect(row?.status).toBe("succeeded");
    expect(row?.result).toEqual({ completed: true });
    await expect(
      retainMaintenanceJob(type, { ...request, serviceIds: ["martin"] }, actor, key),
    ).rejects.toBeInstanceOf(MaintenanceRequestConflict);
  });
  it("allows only one changed-intent winner and scopes equal keys to the original actor", async () => {
    const key = "competing-batch-intent-002",
      results = await Promise.allSettled([
        retainMaintenanceJob("service.batch.run", { ...body, action: "restart" }, actor, key),
        retainMaintenanceJob(
          "service.batch.run",
          { action: "restart", serviceIds: ["martin"] },
          actor,
          key,
        ),
      ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const other = randomUUID();
    await state.fixture.db.insert(user).values({
      id: other,
      email: `${other}@example.test`,
      name: "Other synthetic administrator",
      role: "admin",
    });
    const otherId = await retainMaintenanceJob(
      "service.batch.run",
      { ...body, action: "restart" },
      other,
      key,
    );
    const acceptedIds = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(acceptedIds).not.toContain(otherId);
    await state.fixture.db
      .update(adminJob)
      .set({ status: "failed" })
      .where(inArray(adminJob.id, [...acceptedIds, otherId]));
  });
});
