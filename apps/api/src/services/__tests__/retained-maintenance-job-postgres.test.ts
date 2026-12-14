import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { createApiClient } from "@openmapx/core";
import {
  createAdminArtifactTransfer,
  downloadAdminArtifactTransferContent,
  exportAdminArtifactTransfer,
  getAdminArtifactTransferCapabilities,
  importAdminArtifactTransfer,
  previewAdminArtifactImport,
  previewAdminBackupPrune,
  pruneAdminServiceBackups,
  renderAdminComposeConfiguration,
  uploadAdminArtifactTransferContent,
  validateAdminArtifactTransfer,
} from "@openmapx/core/api-admin-sdk";
import {
  closeControlInstallation,
  DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
  openControlInstallation,
  writeBuildBundle,
} from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import { services } from "@openmapx/core/server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { ownedServiceHost } from "../../../../ops-agent/src/__fixtures__/owned-service-host";
import { openOpsJobJournal } from "../../../../ops-agent/src/journal";
import {
  createProductionOpsRuntime,
  productionOwnedServices,
} from "../../../../ops-agent/src/production-runtime";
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
  it.each([false, true, "cancel"] as const)(
    "validates uploaded bundle bytes through actual SDK, queued SQL job and production agent (result loss=%s)",
    async (loseImportResult) => {
      const keySuffix =
        loseImportResult === "cancel" ? "-canceled-result" : loseImportResult ? "-lost-result" : "";
      const host = await ownedServiceHost({ extraServiceIds: ["osrm"] });
      state.services = host.loaded;
      const installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((service) => service.manifest.id),
      });
      let journal = await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json"));
      const { ArtifactTransferStore } = await import(
          "../../../../ops-agent/src/artifact-transfer/store"
        ),
        { installArtifactTransferRuntime } = await import(
          "../../../../ops-agent/src/artifact-transfer/runtime"
        );
      let store = new ArtifactTransferStore({
        dataRoot: join(host.infraDir, "data/.openmapx-transfers"),
        privateRoot: join(host.infraDir, "state/ops-agent/artifact-transfers"),
        capacity: () => ({ bytes: 4 * 1024 ** 3, inodes: 100000 }),
      });
      const stores = [store];
      installArtifactTransferRuntime(host.runtime, store);
      const { installPreparedImportRuntime } = await import(
        "../../../../ops-agent/src/artifact-transfer/import-runtime"
      );
      installPreparedImportRuntime(host.runtime, store, {
        rootDir: host.root,
        infraDir: host.infraDir,
        stack: host.stack,
        loadAuthority: host.loadAuthority,
        ownedServices: host.owned,
        execFile: host.execFile,
      });
      let agent = buildOpsAgentServer({
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal,
        controlInstallation: installation,
        artifactTransfers: store,
        tokens: { api: host.token, "data-manager": "d".repeat(43) },
      });
      agent.addHook("preHandler", async (request, reply) => {
        const operation = (
          request.body as
            | { operation?: { kind?: string; identity?: { executionId?: string } } }
            | undefined
        )?.operation;
        if (
          loseImportResult &&
          operation?.kind === "artifactTransfer.inspectClaim" &&
          journal
            .records()
            .some(
              (record) =>
                record.operationId === operation.identity?.executionId &&
                record.operation.kind === "artifactTransfer.import",
            )
        )
          return reply.code(503).send({ error: "Named unavailable original import observer" });
      });
      let lostAdmission = false;
      agent.addHook("onSend", async (request, reply, payload) => {
        if (
          !lostAdmission &&
          reply.statusCode === 202 &&
          (request.body as { operation?: { kind?: string } } | undefined)?.operation?.kind ===
            "artifactTransfer.validate"
        ) {
          lostAdmission = true;
          reply.code(503);
          return JSON.stringify({ error: "Synthetic lost validation admission response" });
        }
        return payload;
      });
      const tokenFile = join(host.root, "validation-api-token");
      writeFileSync(tokenFile, host.token, { mode: 0o600 });
      const agentUrl = await agent.listen({ host: "127.0.0.1", port: 0 });
      vi.stubEnv("OPS_AGENT_URL", agentUrl);
      vi.stubEnv("OPS_AGENT_TOKEN_FILE", tokenFile);
      const { jobRunner } = await import("../job-runner"),
        {
          handlePreparedArtifactValidationJob,
          handlePreparedArtifactImportJob,
          handlePreparedArtifactExportJob,
        } = await import("../admin-artifact-validation"),
        { adminArtifactTransfersRoute } = await import("../../routes/admin-artifact-transfers");
      jobRunner.register("artifact.validate", handlePreparedArtifactValidationJob);
      jobRunner.register("artifact.import", handlePreparedArtifactImportJob);
      jobRunner.register("artifact.export", handlePreparedArtifactExportJob);
      const api = await createAdminTestApp(adminArtifactTransfersRoute, { prefix: "/api" }),
        url = await api.listen({ host: "127.0.0.1", port: 0 }),
        options = { client: createApiClient({ baseUrl: url }) };
      const source = join(host.root, "validation-source");
      mkdirSync(join(source, "osrm-graph"), { recursive: true });
      for (const name of [
        "region.osrm",
        "region.osrm.partition",
        "region.osrm.cells",
        "region.osrm.mldgr",
      ])
        writeFileSync(join(source, "osrm-graph", name), `synthetic ${name}`);
      const chunks: Buffer[] = [];
      await writeBuildBundle({
        dataRoot: source,
        serviceId: "osrm",
        record: {
          schemaVersion: 1,
          service: "osrm",
          builtAt: "2026-10-30T00:00:00.000Z",
          runtimeImages: { osrm: "example/osrm:1" },
          toolImages: {},
        },
        target: new Writable({
          write(chunk, _encoding, done) {
            chunks.push(Buffer.from(chunk));
            done();
          },
        }),
        limits: DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
        signal: new AbortController().signal,
      });
      const bytes = Buffer.concat(chunks);
      try {
        const created = await createAdminArtifactTransfer(
          { purpose: "prepared-artifact", direction: "upload", declaredBytes: bytes.length },
          { "idempotency-key": `actual-prepared-stage-create-001${keySuffix}` },
          options,
        );
        expect(created.status).toBe(200);
        if (created.status !== 200) throw Error("No stage");
        expect(
          (
            await uploadAdminArtifactTransferContent(
              created.data.stageId,
              new Blob([bytes]),
              options,
            )
          ).status,
        ).toBe(200);
        const key = { "idempotency-key": `actual-prepared-stage-validation-001${keySuffix}` },
          accepted = await validateAdminArtifactTransfer(created.data.stageId, key, options);
        expect(accepted.status).toBe(202);
        if (accepted.status !== 202) throw Error("Validation unavailable");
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
              operation: "validate-artifact",
              stage: { stageId: created.data.stageId, state: "ready" },
            });
          },
          { timeout: 20000, interval: 100 },
        );
        expect(
          (await validateAdminArtifactTransfer(created.data.stageId, key, options)).data,
        ).toEqual(accepted.data);
        const preview = await previewAdminArtifactImport(created.data.stageId, options);
        expect(preview.status).toBe(200);
        if (preview.status !== 200) throw Error("Import preview unavailable");
        expect(preview.data.blockers).toEqual([]);
        const body = {
            expectedSha256: preview.data.sha256,
            previewFingerprint: preview.data.fingerprint,
            expectedCurrentRevisionId: preview.data.currentRevisionId,
          },
          importKey = { "idempotency-key": `actual-prepared-stage-import-001${keySuffix}` };
        if (loseImportResult) {
          const originalRead = store.withPreparedArtifact.bind(store);
          let lost = false;
          vi.spyOn(store, "withPreparedArtifact").mockImplementation(async (input, consume) => {
            const value = await originalRead(input, consume);
            if (!lost && existsSync(join(host.infraDir, "data/.openmapx-builds/osrm.json"))) {
              lost = true;
              throw Error("Named lost completed-import result");
            }
            return value;
          });
        }
        const imported = await importAdminArtifactTransfer(
          created.data.stageId,
          body,
          importKey,
          options,
        );
        expect(imported.status).toBe(202);
        if (imported.status !== 202) throw Error("Import admission unavailable");
        let historicalTerminal: string | undefined;
        const purposeReads: { status: number; publication: boolean }[] = [];
        if (loseImportResult) {
          await vi.waitFor(
            () =>
              expect(
                journal.records().find((row) => row.operation.kind === "artifactTransfer.import")
                  ?.state,
              ).toBe("failed"),
            { timeout: 30000, interval: 50 },
          );
          const original = journal
            .records()
            .find((row) => row.operation.kind === "artifactTransfer.import");
          assert.isDefined(original, "the import was not journaled");
          historicalTerminal = JSON.stringify({
            state: original.state,
            errorClass: original.errorClass,
            terminalAt: original.terminalAt,
            updatedAt: original.updatedAt,
          });
          if (loseImportResult === "cancel") {
            // false means containment is pending, not that the intent was lost.
            expect(await jobRunner.cancel(imported.data.jobId)).toBe(false);
            const [canceling] = await state.fixture.db
              .select()
              .from(adminJob)
              .where(eq(adminJob.id, imported.data.jobId));
            expect(canceling?.status).toBe("cancel_pending");
          }
          await agent.close();
          const runtime = await createProductionOpsRuntime({
            rootDir: host.root,
            stack: host.stack,
            loadAuthority: host.loadAuthority,
            communityRepositories: host.repositories,
            docker: { execFile: host.execFile, fileExists: existsSync },
          });
          store = new ArtifactTransferStore({
            dataRoot: join(host.infraDir, "data/.openmapx-transfers"),
            privateRoot: join(host.infraDir, "state/ops-agent/artifact-transfers"),
            capacity: () => ({ bytes: 4 * 1024 ** 3, inodes: 100000 }),
          });
          stores.push(store);
          installArtifactTransferRuntime(runtime, store);
          installPreparedImportRuntime(runtime, store, {
            rootDir: host.root,
            infraDir: host.infraDir,
            stack: host.stack,
            loadAuthority: host.loadAuthority,
            ownedServices: productionOwnedServices(runtime),
            execFile: host.execFile,
          });
          journal = await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json"));
          agent = buildOpsAgentServer({
            runtime,
            journal,
            resourceClaimer: host.createResourceClaimer(runtime),
            controlInstallation: installation,
            artifactTransfers: store,
            tokens: { api: host.token, "data-manager": "d".repeat(43) },
          });
          agent.addHook("onSend", async (request, reply, payload) => {
            const op = (
              request.body as { operation?: { kind?: string; operationKey?: string } } | undefined
            )?.operation;
            if (op?.kind === "artifactTransfer.inspectClaim") {
              const value = typeof payload === "string" ? JSON.parse(payload) : {};
              purposeReads.push({
                status: reply.statusCode,
                publication: JSON.stringify(value).includes('"publication"'),
              });
            }
            return payload;
          });
          await agent.listen({ host: "127.0.0.1", port: Number(new URL(agentUrl).port) });
        }
        await vi.waitFor(
          async () => {
            // This route-only Fastify fixture omits application bootstrap's
            // daemon timer; invoke its actual observer entrypoint explicitly.
            if (loseImportResult) await jobRunner.reconcile();
            const [row] = await state.fixture.db
              .select()
              .from(adminJob)
              .where(eq(adminJob.id, imported.data.jobId));

            expect(
              row?.status,
              JSON.stringify({ error: row?.error, result: row?.result, purposeReads }),
            ).toBe("succeeded");
            expect(row?.result).toMatchObject({
              operation: "import-artifact",
              publication: { outcome: "committed", followUp: "complete" },
            });
          },
          { timeout: 30000, interval: 100 },
        );
        if (historicalTerminal) {
          const original = journal
            .records()
            .find((row) => row.operation.kind === "artifactTransfer.import");
          assert.isDefined(original, "the import is no longer journaled");
          expect(
            JSON.stringify({
              state: original.state,
              errorClass: original.errorClass,
              terminalAt: original.terminalAt,
              updatedAt: original.updatedAt,
            }),
          ).toBe(historicalTerminal);
        }
        expect(
          (await importAdminArtifactTransfer(created.data.stageId, body, importKey, options)).data,
        ).toEqual(imported.data);
        expect(readFileSync(join(host.infraDir, "data/osrm-graph/region.osrm"), "utf8")).toBe(
          "synthetic region.osrm",
        );
        expect(
          journal.records().filter((job) => job.operation.kind === "artifactTransfer.import"),
        ).toHaveLength(1);
        const capabilities = await getAdminArtifactTransferCapabilities(options);
        expect(capabilities.status).toBe(200);
        if (capabilities.status !== 200) throw Error("Export capabilities unavailable");
        const osrm = capabilities.data.targets.find((target) => target.serviceId === "osrm");
        expect(osrm?.available).toBe(true);
        if (!osrm?.artifactFingerprint) throw Error("Prepared fingerprint missing");
        const exportBody = {
            serviceId: "osrm" as const,
            expectedArtifactFingerprint: osrm.artifactFingerprint,
          },
          exportKey = { "idempotency-key": `actual-prepared-export-001${keySuffix}` },
          exporting = await exportAdminArtifactTransfer(exportBody, exportKey, options);
        expect(exporting.status).toBe(202);
        if (exporting.status !== 202) throw Error("Export admission unavailable");
        let exported: { stageId: string; sha256: string; bytes: number } | undefined;
        await vi.waitFor(
          async () => {
            const [row] = await state.fixture.db
              .select()
              .from(adminJob)
              .where(eq(adminJob.id, exporting.data.jobId));
            expect(row?.status, JSON.stringify({ error: row?.error, result: row?.result })).toBe(
              "succeeded",
            );
            exported = (row?.result as { stage?: typeof exported }).stage;
            expect(exported?.stageId).toBeTruthy();
          },
          { timeout: 30000, interval: 100 },
        );
        if (!exported) throw Error("Export result missing");
        const downloadChunks: Buffer[] = [];
        const downloaded = await downloadAdminArtifactTransferContent(exported.stageId, {
          ...options,
          onByteChunk: async (chunk) => {
            downloadChunks.push(Buffer.from(chunk));
          },
        });
        expect(downloaded.status).toBe(200);
        expect(createHash("sha256").update(Buffer.concat(downloadChunks)).digest("hex")).toBe(
          exported.sha256,
        );
        expect(Buffer.concat(downloadChunks).length).toBe(exported.bytes);
        expect((await exportAdminArtifactTransfer(exportBody, exportKey, options)).data).toEqual(
          exporting.data,
        );
        expect(
          journal.records().filter((job) => job.operation.kind === "artifactTransfer.export"),
        ).toHaveLength(1);
        expect(lostAdmission).toBe(true);
        expect(
          journal.records().filter((job) => job.operation.kind === "artifactTransfer.validate"),
        ).toHaveLength(1);
        if (loseImportResult === false) {
          await store.deleteStage({ stageId: created.data.stageId, ownerId: actor });
          expect(
            await store.getStage({
              stageId: created.data.stageId,
              ownerId: actor,
              purpose: "prepared-artifact",
            }),
          ).toMatchObject({ state: "expired" });
          const replay = await validateAdminArtifactTransfer(created.data.stageId, key, options);
          expect(replay.status).toBe(202);
          expect(replay.data).toEqual(accepted.data);
        }

        expect(
          host.calls.some(
            (args) => args.includes("up") || args.includes("stop") || args.includes("pull"),
          ),
        ).toBe(false);
      } finally {
        await api.close();
        await new Promise((resolve) => setTimeout(resolve, 25));
        const runner = jobRunner as unknown as { active: Map<string, unknown>; pumping: boolean };
        await vi.waitFor(() => {
          expect(runner.active.size).toBe(0);
          expect(runner.pumping).toBe(false);
        });
        await agent.close();
        for (const originalStore of stores.reverse()) originalStore.close();
        closeControlInstallation(installation);
        state.services = [];
        rmSync(host.cleanupRoot, { recursive: true, force: true });
        vi.stubEnv("OPS_AGENT_TOKEN_FILE", join(root, "token"));
      }
    },
    120000,
  );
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
  it("retains the actual preview-bound backup prune across lost admission and terminal replay", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
    const host = await ownedServiceHost(),
      backupRoot = join(host.infraDir, "backups");
    function archive(name: string, age: number) {
      const path = join(backupRoot, name);
      mkdirSync(path, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(path, "manifest.json"),
        JSON.stringify({
          formatVersion: 1,
          name,
          createdAt: new Date(Date.now() - age * 86400000).toISOString(),
          scope: "instance",
          labels: {},
          release: null,
          databaseMigration: null,
          services: [],
        }),
        { mode: 0o600 },
      );
      return path;
    }
    const old = archive("expired", 40),
      fresh = archive("fresh", 2),
      freshBytes = readFileSync(join(fresh, "manifest.json"));
    state.services = host.loaded;
    const installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((service) => service.manifest.id),
      }),
      journal = await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json"));
    const agent = buildOpsAgentServer({
      runtime: host.runtime,
      resourceClaimer: host.claimer,
      journal,
      controlInstallation: installation,
      tokens: { api: host.token, "data-manager": "d".repeat(43) },
    });
    let lost = false;
    agent.addHook("onSend", async (request, reply, payload) => {
      if (
        !lost &&
        reply.statusCode === 202 &&
        (request.body as { operation?: { kind?: string } } | undefined)?.operation?.kind ===
          "backup.prune"
      ) {
        lost = true;
        reply.code(503);
        return JSON.stringify({ error: "Synthetic lost admission response" });
      }
      return payload;
    });
    const endpoint = await agent.listen({ host: "127.0.0.1", port: 0 }),
      tokenFile = join(host.root, "backup-api-token");
    writeFileSync(tokenFile, host.token, { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_URL", endpoint);
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", tokenFile);
    const { jobRunner } = await import("../job-runner"),
      { handleBackupPruneJob } = await import("../admin-backup-maintenance"),
      { adminBackupMaintenanceRoute } = await import("../../routes/admin-backup-maintenance");
    jobRunner.register("backup.prune", handleBackupPruneJob);
    const api = await createAdminTestApp(adminBackupMaintenanceRoute, { prefix: "/api" }),
      url = await api.listen({ host: "127.0.0.1", port: 0 }),
      options = { client: createApiClient({ baseUrl: url }) };
    try {
      const preview = await previewAdminBackupPrune(options);
      expect(preview.status).toBe(200);
      if (preview.status !== 200) throw Error("Preview unavailable");
      expect(preview.data.candidates.map((entry) => entry.backupId)).toEqual(["expired"]);
      expect(existsSync(old)).toBe(true);
      const request = { proof: preview.data.proof, confirmation: "PRUNE EXPIRED BACKUPS" as const },
        key = { "idempotency-key": "actual-backup-prune-retained-001" };
      const accepted = await pruneAdminServiceBackups(request, key, options);
      expect(accepted.status).toBe(202);
      if (accepted.status !== 202) throw Error("Prune unavailable");
      await vi.waitFor(
        async () => {
          const [job] = await state.fixture.db
            .select()
            .from(adminJob)
            .where(eq(adminJob.id, accepted.data.jobId));
          expect(job?.status).toBe("succeeded");
          expect(job?.result).toMatchObject({ deleted: ["expired"], retainedCount: 1 });
        },
        { timeout: 20000, interval: 100 },
      );
      expect(lost).toBe(true);
      expect(existsSync(old)).toBe(false);
      expect(readFileSync(join(fresh, "manifest.json"))).toEqual(freshBytes);
      const newcomer = archive("after-preview", 40),
        replay = await pruneAdminServiceBackups(request, key, options);
      expect(replay.data).toEqual(accepted.data);
      expect(existsSync(newcomer)).toBe(true);
      expect(journal.records().filter((job) => job.operation.kind === "backup.prune")).toHaveLength(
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
    "backup.operation.run",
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
