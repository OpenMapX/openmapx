import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  closeControlInstallation,
  journalExecutionRow,
  openControlInstallation,
} from "@openmapx/core/build-artifacts";
import { itemAt } from "@openmapx/core/item-at";
import {
  createControlRootOperationKey,
  inspectPreparedConfigurationRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyRequest } from "fastify";
import type postgres from "postgres";
import { afterEach, assert, it as base, describe, expect, vi } from "vitest";
import { ownedDataManager } from "../../../../ops-agent/src/__fixtures__/owned-data-manager";
import { ownedServiceHost } from "../../../../ops-agent/src/__fixtures__/owned-service-host";
import { runContainedProcess } from "../../../../ops-agent/src/docker-runtime";
import { openOpsJobJournal } from "../../../../ops-agent/src/journal";
import { buildOpsAgentServer } from "../../../../ops-agent/src/server";
import * as schema from "../../db/schema";
import { TEST_ADMIN_COOKIE } from "../../test/admin-session";
import { createConfigurationPostgresFixture } from "../../test/configuration-postgres-fixture";
import { dataManagerTokenFile } from "../../test/data-manager-token";

/** The maintenance a job prepared, as its recorded prepare operation names it. */
function maintenanceIdOf(job: { protocol: unknown }): string | undefined {
  const recorded = (
    job.protocol as {
      operations?: { operations?: Record<string, { kind?: string; operation?: unknown }> };
    }
  )?.operations?.operations;
  const prepare = Object.values(recorded ?? {}).find(
    (operation) => operation.kind === "configurationMaintenance.prepare",
  );
  return (prepare?.operation as { maintenanceId?: string } | undefined)?.maintenanceId;
}
/** The agent's execution rows, as its journal holds them. */
function agentRows(infraDir: string) {
  const file = JSON.parse(readFileSync(join(infraDir, "state/ops-agent/jobs.json"), "utf8")) as {
    jobs: Parameters<typeof journalExecutionRow>[0][];
  };
  return file.jobs.flatMap((job) => journalExecutionRow(job) ?? []);
}
function agentRow(infraDir: string, operationKey: string) {
  return agentRows(infraDir).find((row) => row.admission.execution.operationKey === operationKey);
}

/** What one test changes in the shared host, agent and API setup. */
interface CoordinatorScenario {
  /** The old coordinator is stopped, its HTTP paused, before the Apply starts. */
  coordinatorStopped: boolean;
  /** The API's first write of a saved candidate decision fails before delivery. */
  refuseDecisionWrite: boolean;
}
const ORDINARY: CoordinatorScenario = {
  coordinatorStopped: false,
  refuseDecisionWrite: false,
};
const it = base.extend<{ scenario: CoordinatorScenario }>({ scenario: ORDINARY });
/** Sets the scenario of the current suite's tests. */
function scenario(patch: Partial<CoordinatorScenario>) {
  it.override("scenario", { ...ORDINARY, ...patch });
}
type Fixture = Awaited<ReturnType<typeof createConfigurationPostgresFixture>>;
const state = vi.hoisted(() => ({ fixture: null as unknown as Fixture }));
// Only the database connection boundary is replaced; every query/transaction
// executes on the verified owned PostgreSQL instance and current schema copies.
vi.mock("../../db", () => ({
  get db() {
    return state.fixture.db;
  },
  get sql() {
    return state.fixture.sql;
  },
}));
vi.mock("../../utils/require-admin", async (actual) =>
  (await import("../../test/admin-session")).testAdminSessionModule(await actual()),
);

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "actual coordinator lifecycle API / production agent / PostgreSQL",
  () => {
    let fixture: Fixture, host: Awaited<ReturnType<typeof ownedServiceHost>>;
    let dm: Awaited<ReturnType<typeof ownedDataManager>>;
    let agent: ReturnType<typeof buildOpsAgentServer>, api: ReturnType<typeof Fastify>;
    let installation: ReturnType<typeof openControlInstallation>;
    let refusedDecisionWrites = 0,
      issuedKnownRollbacks = 0;
    let nativeTrace: string;
    let afterPreviewReply: (() => void) | undefined;
    let decisionReplyGate: { reached: () => void; release: Promise<void> } | undefined;
    const posts = new Map<string, number>();
    const arrivals = new Map<string, number>();
    /** Registry pulls the host ran; a coordinator Apply pulls nothing. */
    const imagePulls = () =>
      host.calls.filter((args) => args[0] === "image" && args[1] === "pull").length;

    it.beforeEach(async ({ scenario }) => {
      fixture = await createConfigurationPostgresFixture();
      state.fixture = fixture;
      refusedDecisionWrites = 0;
      issuedKnownRollbacks = 0;
      if (scenario.refuseDecisionWrite)
        state.fixture = {
          ...fixture,
          sql: new Proxy(fixture.sql, {
            get(target, name, receiver) {
              if (name !== "reserve") return Reflect.get(target, name, receiver);
              return async () => {
                const reserved = await target.reserve();
                return new Proxy(reserved, {
                  get(connection, member, owned) {
                    if (member !== "unsafe") return Reflect.get(connection, member, owned);
                    return (
                      query: string,
                      // postgres v4 adds an `unsafe(query, options)` overload, which
                      // `Parameters<>` would pick; name the values parameter directly.
                      parameters?: postgres.ParameterOrJSON<never>[],
                    ) => {
                      const continuation = parameters?.some((value) => {
                        if (typeof value !== "string" || !value.startsWith("{")) return false;
                        try {
                          const v = JSON.parse(value);
                          return v.phase === "rows_saved" && Array.isArray(v.rowVersions);
                        } catch {
                          return false;
                        }
                      });
                      if (
                        refusedDecisionWrites === 0 &&
                        /^update "admin_job"/.test(query) &&
                        continuation
                      ) {
                        refusedDecisionWrites++;
                        throw Error("Named SQL continuation write refused before delivery");
                      }
                      if (refusedDecisionWrites && query === "ROLLBACK") issuedKnownRollbacks++;
                      return connection.unsafe(query, parameters);
                    };
                  },
                });
              };
            },
          }),
        };
      afterPreviewReply = undefined;
      decisionReplyGate = undefined;
      vi.stubEnv("BETTER_AUTH_SECRET", "task012-coordinator-synthetic-auth-fixture");
      vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
      vi.stubEnv("OPENMAPX_RELEASE", "local");
      vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "");
      host = await ownedServiceHost({
        withCoordinator: true,
        actualComposeConfig: true,
        defaultCliEntry: fileURLToPath(
          new URL("../../../../ops-agent/src/index.ts", import.meta.url),
        ),
      });
      dm = await ownedDataManager({
        sql: fixture.sql,
        infraDir: host.infraDir,
        serviceIds: host.loaded.map((s) => s.manifest.id),
      });
      const dataManager = host.loaded.find((s) => s.manifest.id === "data-manager");
      assert.isDefined(dataManager, "the data-manager service is not loaded");
      const old = {
        ...host.row,
        Id: "c".repeat(64),
        ConfigImage:
          services.readServiceReleaseImageSelection(host.infraDir, "data-manager").imageReference ??
          services.serviceContainerImageReference(dataManager.manifest.container),
        Labels: { ...host.row.Labels, "com.docker.compose.service": "data-manager" },
      };
      if (scenario.coordinatorStopped) {
        old.State = "exited";
        await dm.pauseHttp();
      }
      host.setRows([host.row, old]);
      let recreatedContainers = 0;
      host.setCreatingProcess(async (args) => {
        if (!args.includes("--force-recreate")) {
          if (args.includes("--no-recreate") && args.at(-1) === "data-manager") {
            old.State = "running";
            await dm.resumeHttp();
          }
          return;
        }
        const revision = services.currentConfigurationGeneration(host.infraDir);
        if (!revision) throw Error("Actual committed coordinator generation unavailable");
        const prefix = services.stackComposeArgs(host.stack),
          io = { signal: new AbortController().signal, timeout: 15000, maxBuffer: 1024 * 1024 },
          config = JSON.parse(
            (await host.execFile("docker", [...prefix, "config", "--format", "json"], io)).stdout,
          ),
          hash = (
            await host.execFile("docker", [...prefix, "config", "--hash", "data-manager"], io)
          ).stdout
            .trim()
            .replace(/^.*\s/s, ""),
          row = {
            ...old,
            Id: (BigInt(`0x${"d".repeat(64)}`) + BigInt(recreatedContainers++))
              .toString(16)
              .padStart(64, "0"),
            Labels: {
              ...old.Labels,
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
              Env: Object.entries(service.environment ?? {}).map(([k, v]) => `${k}=${v}`),
            },
            Mounts: [
              ...(service.volumes ?? []).map(
                (v: { type: string; source: string; target: string; read_only?: boolean }) => ({
                  Type: v.type,
                  Source: v.source,
                  Destination: v.target,
                  RW: !v.read_only,
                }),
              ),
              ...(service.secrets ?? []).map((v: { source: string; target: string }) => ({
                Type: "bind",
                Source: config.secrets[v.source].file,
                Destination: `/run/secrets/${v.target}`,
                RW: false,
              })),
            ],
          },
        });
      });
      installation = openControlInstallation({
        infraDir: host.infraDir,
        role: "ops-agent",
        serviceIds: host.loaded.map((s) => s.manifest.id),
      });
      agent = buildOpsAgentServer({
        operationTimeoutMs: 180000,
        tokens: {
          api: host.token,
          "data-manager": Buffer.alloc(32, 23).toString("base64url"),
        },
        runtime: host.runtime,
        resourceClaimer: host.claimer,
        journal: await openOpsJobJournal(join(host.infraDir, "state/ops-agent/jobs.json")),
        controlInstallation: installation,
      });
      posts.clear();
      arrivals.clear();
      agent.addHook("preHandler", async (request) => {
        const kind = (request.body as { operation?: { kind?: string } } | undefined)?.operation
          ?.kind;
        if (request.method === "POST" && kind) arrivals.set(kind, (arrivals.get(kind) ?? 0) + 1);
      });
      agent.addHook("onSend", async (request, _reply, payload) => {
        const kind = (request.body as { operation?: { kind?: string } } | undefined)?.operation
          ?.kind;
        if (request.method === "POST" && request.url === "/v1/operations" && kind)
          posts.set(kind, (posts.get(kind) ?? 0) + 1);
        if (request.method === "POST" && kind === "configuration.hardlinks.preview") {
          const observed = afterPreviewReply;
          afterPreviewReply = undefined;
          observed?.();
        }
        if (kind === "configurationMaintenance.apply" && decisionReplyGate) {
          const gate = decisionReplyGate;
          gate.reached();
          await gate.release;
        }
        return payload;
      });
      const tokenFile = join(host.root, "api-token");
      writeFileSync(tokenFile, host.token, { mode: 0o600 });
      const realDocker = execFileSync("which", ["docker"], { encoding: "utf8" }).trim(),
        bin = join(host.root, "fixture-bin");
      nativeTrace = join(host.root, "native-docker-argv.jsonl");
      mkdirSync(bin);
      // Real default CLI/process/containment; only Docker's external effects
      // are synthetic. Native Compose config/hash still executes unchanged.
      writeFileSync(
        join(bin, "docker"),
        `#!${process.execPath}\nconst fs=require("node:fs"),cp=require("node:child_process"),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(nativeTrace)},JSON.stringify(a)+"\\n");if(a[0]==="compose"&&a.includes("config")){const r=cp.spawnSync(${JSON.stringify(realDocker)},a,{encoding:"utf8"});process.stdout.write(r.stdout||"");process.stderr.write(r.stderr||"");process.exit(r.status??1);}\n`,
        { mode: 0o700 },
      );
      for (const [key, value] of Object.entries({
        OPS_AGENT_URL: await agent.listen({ host: "127.0.0.1", port: 0 }),
        OPS_AGENT_TOKEN_FILE: tokenFile,
        OPENMAPX_ROOT_DIR: host.root,
        OPENMAPX_SECRETS_KEY: Buffer.alloc(32, 0x71).toString("base64url"),
        DATA_MANAGER_URL: dm.baseUrl,
        DATA_MANAGER_TOKEN_FILE: dataManagerTokenFile(dm.token),
        DOMAIN: "example.test",
        POSTGRES_PASSWORD: "p".repeat(24),
        PATH: `${bin}:${process.env.PATH}`,
      }))
        vi.stubEnv(key, value);
      const { initServiceRegistry } = await import("../service-registry");
      await initServiceRegistry({ strict: true });
      const { jobRunner } = await import("../job-runner"),
        { serviceApply } = await import("../admin-ops"),
        { handleServiceBulkJob } = await import("../admin-job-handlers");
      // Exact current server registration wrapper, with the actual production
      // serviceApply and JobRunner; no agent handler/authority is substituted.
      jobRunner.register("service.apply", async (ctx) => {
        const result = await serviceApply(ctx.payload.service as string, ctx);
        return { service: ctx.payload.service, action: "apply", ...result };
      });
      jobRunner.register("service.batch.run", handleServiceBulkJob);
      api = Fastify({ logger: false });
      api.setErrorHandler((await import("../../server-wiring")).uniformErrorHandler);
      const { initIntegrations } = await import("../../integration-host");
      await initIntegrations(api, []);
      const { requireAdmin } = await import("../../utils/require-admin");
      api.addHook("preHandler", async (request: FastifyRequest) => {
        request.adminSession = await requireAdmin(request);
      });
      // The per-service action limiter is a module singleton that outlives
      // each test's API, so an earlier test's action would otherwise count
      // against this one. Every test starts with a fresh API's empty limiter.
      (await import("../../utils/rate-limit")).serviceActionLimit.reset();
      const { adminServicesRoute } = await import("../../routes/admin-services");
      await api.register(adminServicesRoute, { prefix: "/api" });
      await api.ready();
    }, 60000);
    afterEach(async () => {
      // The process-wide host outlives Fastify; retire providers before
      // deleting this fixture's manifests and replacing its database.
      const { shutdownIntegrations } = await import("../../integration-host");
      await shutdownIntegrations();
      await api?.close();
      // Observe the actual runner's scheduled pump/active work before closing
      // its owned SQL transport. This changes no scheduler or handler result.
      const { jobRunner } = await import("../job-runner"),
        runner = jobRunner as unknown as { active: Map<string, unknown>; pumping: boolean };
      const until = Date.now() + 5000;
      let idleTurns = 0;
      while (idleTurns < 2) {
        await delay(0);
        idleTurns = runner.active.size === 0 && !runner.pumping ? idleTurns + 1 : 0;
        if (Date.now() > until) throw Error("Actual fixture runner did not quiesce");
      }
      await agent?.close();
      await dm?.close();
      if (installation) closeControlInstallation(installation);
      await fixture?.stop();
      if (host) rmSync(host.cleanupRoot, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });
    async function finished(id: string) {
      const until = performance.now() + 150000;
      let diagnostic = false;
      for (;;) {
        const [row] = await fixture.db
          .select()
          .from(schema.adminJob)
          .where(eq(schema.adminJob.id, id));
        if (row && ["succeeded", "failed", "cancelled"].includes(row.status)) return row;
        if (!diagnostic && performance.now() >= until - 105000) {
          diagnostic = true;
          console.info(
            "actual host-root later source",
            JSON.stringify({
              status: row?.status,
              error: row?.error,
              posts: [...posts],
              dm: await dm.diagnostics(),
              projection: Object.values(
                (
                  row?.protocol as {
                    operations?: {
                      operations?: Record<
                        string,
                        { kind?: string; phase?: string; errorClass?: string }
                      >;
                    };
                  }
                )?.operations?.operations ?? {},
              ).map((value) => ({
                kind: value.kind,
                phase: value.phase,
                errorClass: value.errorClass,
              })),
              candidate: (row?.protocol as { candidate?: { phase?: string } })?.candidate?.phase,
            }),
          );
        }
        if (performance.now() >= until) throw Error("Actual coordinator API job did not settle");
        await delay(25);
      }
    }
    it("refuses a direct coordinator image pull before admission", async () => {
      const { createApiOpsClient } = await import("../ops-client"),
        client = createApiOpsClient();
      host.setImagePullProcess(async (_reference, signal) => {
        await runContainedProcess(process.execPath, ["-e", "process.exit(17)"], {
          signal,
          timeout: 15000,
          maxBuffer: 1024,
        });
      });
      const deadlineAt = Date.now() + 180000,
        operationKey = createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: randomBytes(16),
        });
      let failure: unknown,
        admitted = false;
      try {
        const result = await client.execute(
          {
            kind: "service.pull",
            serviceId: "data-manager",
            expectedConfigurationRevisionId: host.initial.revisionId,
          },
          { operationKey, execution: { requestedDeadlineAt: deadlineAt } },
        );
        if (result.execution === "async") {
          admitted = true;
          const until = performance.now() + 30000;
          while (
            !["failed", "succeeded", "timed_out"].includes(
              (await client.status("service.pull", result.operationId)).state,
            )
          ) {
            if (performance.now() > until) throw Error("Actual bare pull did not settle");
            await delay(25);
          }
        }
      } catch (error) {
        failure = error;
      }
      console.info("actual bare DM pull", JSON.stringify({ admitted, imagePulls: imagePulls() }));
      // The agent decides which refusal it reports; none admits the pull.
      expect(failure).toHaveProperty("errorClass");
      expect(admitted).toBe(false);
      expect(imagePulls()).toBe(0);
      expect(agentRow(host.infraDir, operationKey)).toBeUndefined();
    }, 90000);
    it.each(["image-id", "reference"] as const)(
      "does not count a coordinator as its own after its %s drifted from what its generation names",
      async (kind) => {
        const rows = (
          await host.execFile("docker", ["container", "inspect", "--format", "owned-snapshot"], {
            signal: new AbortController().signal,
            timeout: 15000,
            maxBuffer: 1024 * 1024,
          })
        ).stdout
          .trim()
          .split("\n")
          .map((row) => JSON.parse(row));
        const dm = rows.find((row) => row.Labels["com.docker.compose.service"] === "data-manager");
        // Not the image or the reference its generation recorded.
        if (kind === "image-id") dm.Image = `sha256:${"f".repeat(64)}`;
        if (kind === "reference") dm.ConfigImage = "example/unrelated:1";
        host.setRows(rows);
        let observed: { serviceId: string }[] | undefined;
        try {
          observed = await host.owned.inspectOwnedServices(new AbortController().signal);
        } catch (error) {
          expect((error as Error).message).toBe("Owned service inventory unavailable");
        }
        expect(observed?.some((service) => service.serviceId === "data-manager") ?? false).toBe(
          false,
        );
      },
      120000,
    );
    it("guards the actual existing coordinator Apply entry even with empty links", async () => {
      const response = await api.inject({
        method: "POST",
        url: "/api/admin/services/data-manager/action",
        headers: {
          "idempotency-key": randomUUID(),
          cookie: TEST_ADMIN_COOKIE,
        },
        payload: { action: "apply" },
      });
      expect(response.statusCode).toBe(200);
      const row = await finished(response.json().jobId);
      expect(
        row.status,
        `${row.error ?? "no job error"}; posted kinds ${JSON.stringify([...posts])}`,
      ).toBe("succeeded");
      expect(posts.get("configurationMaintenance.prepare") ?? 0).toBe(1);
      expect(dm.preparePosts).toBe(1);
      expect(posts.get("configurationMaintenance.apply")).toBe(1);
      expect(posts.get("configurationMaintenance.settle")).toBe(1);
      expect(host.calls.filter((a) => a.includes("--force-recreate"))).toHaveLength(1);
      expect(await fixture.db.select().from(schema.serviceConfig)).toEqual([]);
      expect(await fixture.db.select().from(schema.serviceSecret)).toEqual([]);
      expect(posts.get("service.start") ?? 0).toBe(0);
      expect(posts.get("service.pull") ?? 0).toBe(0);
      expect(imagePulls()).toBe(0);
    }, 180000);
    // A coordinator Update replaced the running image from the web. The host
    // pulls and updates now; the API takes no Update and asks the agent nothing.
    it("refuses a coordinator Update before a job, an agent request or a host effect", async () => {
      const candidates = () => (existsSync(host.candidates) ? readdirSync(host.candidates) : []),
        observe = () => ({
          calls: host.calls.length,
          candidates: candidates(),
          generation: services.currentConfigurationGeneration(host.infraDir),
          arrivals: Object.fromEntries(arrivals),
        }),
        before = observe();
      for (const serviceIds of [["data-manager"], ["motis", "data-manager"]]) {
        const reply = await api.inject({
          method: "POST",
          url: "/api/admin/services/bulk-action",
          headers: {
            "idempotency-key": randomUUID(),
            cookie: TEST_ADMIN_COOKIE,
          },
          payload: { action: "update", serviceIds },
        });
        expect(reply.statusCode, reply.body).toBe(400);
      }
      expect(await fixture.db.select().from(schema.adminJob)).toEqual([]);
      expect(observe()).toEqual(before);
      expect(imagePulls()).toBe(0);
      expect(await dm.fenceStates()).toEqual([]);
    }, 60000);
    /** Starts the native API fixture on this test's database schema; the caller kills `children`. */
    function startNativeApi(input: Record<string, unknown>, children: ReturnType<typeof spawn>[]) {
      const databaseUrl = process.env.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL;
      assert.isDefined(databaseUrl, "the admin job test database is not configured");
      const database = new URL(databaseUrl);
      database.searchParams.set("search_path", fixture.schema);
      const loader = createRequire(new URL("../../../package.json", import.meta.url)).resolve(
          "tsx/esm",
        ),
        script = fileURLToPath(new URL("./fixtures/native-coordinator-api.ts", import.meta.url));
      const args = ["--import", loader, script],
        child = spawn(process.execPath, args, {
          cwd: host.root,
          env: { ...process.env, DATABASE_URL: database.toString(), NODE_ENV: "test" },
          stdio: ["pipe", "pipe", "pipe"],
        });
      children.push(child);
      let queued!: (id: string) => void,
        settled!: (event: Record<string, unknown>) => void,
        output = "";
      const jobId = new Promise<string>((r) => {
        queued = r;
      });
      const result = new Promise<Record<string, unknown>>((r) => {
        settled = r;
      });
      child.stdout.on("data", (chunk) => {
        output += chunk.toString();
        const lines = output.split("\n");
        // The last piece is the incomplete line the next chunk continues.
        output = itemAt(lines.splice(-1, 1), 0);
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.event === "queued") queued(event.jobId);
          if (event.event === "result") settled(event);
        }
      });
      child.stderr.on("data", () => {});
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signal) => {
            console.info(
              JSON.stringify({
                proof: "native-coordinator-api-exit",
                argv: [process.execPath, ...args],
                code,
                signal,
              }),
            );
            resolve({ code, signal });
          });
        },
      );
      child.stdin.end(JSON.stringify(input));
      return { child, jobId, result, exited };
    }
    it.each(["decision", "candidate unlink"] as const)(
      "preserves native coordinator apply after original %s without another admission or save",
      async (point) => {
        let reached!: () => void, release!: () => void;
        const atDecision = new Promise<void>((r) => {
            reached = r;
          }),
          reply = new Promise<void>((r) => {
            release = r;
          });
        if (point === "decision") decisionReplyGate = { reached, release: reply };
        const children: ReturnType<typeof spawn>[] = [];
        const start = (input: Record<string, unknown>) => startNativeApi(input, children);
        const first = start({
          action: "apply",
          ...(point === "candidate unlink" ? { filesystemFault: "after-retirement-unlink" } : {}),
        });
        try {
          const id = await first.jobId;
          const unlinkBoundary = async () => {
            const marker = join(host.root, "coordinator-retirement-unlinked"),
              until = Date.now() + 150000;
            while (!existsSync(marker)) {
              if (Date.now() > until) throw Error("Actual retirement unlink boundary missing");
              await delay(10);
            }
          };
          await Promise.race([
            point === "candidate unlink" ? unlinkBoundary() : atDecision,
            first.exited.then(() => {
              throw Error("Native API exited before original source boundary");
            }),
          ]);
          const before = itemAt(
              await fixture.db.select().from(schema.adminJob).where(eq(schema.adminJob.id, id)),
              0,
            ),
            candidate = (before.protocol as { candidate: Record<string, unknown> }).candidate,
            path = join(host.candidates, `${candidate.sealedOperationKey}.json`),
            // The native unlink hook publishes these exact bytes only after unlink succeeds.
            bytes =
              point === "candidate unlink"
                ? readFileSync(join(host.root, "coordinator-retirement-unlinked"))
                : readFileSync(path),
            decision = JSON.stringify(candidate.rowVersions),
            inspected = inspectPreparedConfigurationRecord(
              JSON.parse(bytes.toString("utf8")),
            ).record;
          expect(candidate.phase).toBe(
            point === "candidate unlink" ? "generation_applied" : "rows_saved",
          );
          if (point === "candidate unlink") {
            expect(inspected.operationKey).toBe(candidate.sealedOperationKey);
            expect(existsSync(path)).toBe(false);
            expect(posts.get("configurationMaintenance.settle")).toBe(1);
          }
          expect(await fixture.db.select().from(schema.serviceConfig)).toHaveLength(0);
          expect(posts.get("configurationMaintenance.apply") ?? 0).toBe(1);
          first.child.kill("SIGKILL");
          expect((await first.exited).signal).toBe("SIGKILL");
          decisionReplyGate = undefined;
          release();
          const retained = itemAt(
              await fixture.db.select().from(schema.adminJob).where(eq(schema.adminJob.id, id)),
              0,
            ),
            lease = Date.parse(
              (retained.protocol as Record<string, unknown>).observationLeaseUntil as string,
            );
          expect(Number.isFinite(lease)).toBe(true);
          while (Date.now() <= lease + 100) await delay(Math.min(1000, lease + 101 - Date.now()));
          if (point !== "candidate unlink") expect(readFileSync(path).equals(bytes)).toBe(true);
          else expect(existsSync(path)).toBe(false);
          const replacement = start({ action: "reconcile", jobId: id });
          const exit = await replacement.exited;
          const [observed] = await fixture.db
              .select()
              .from(schema.adminJob)
              .where(eq(schema.adminJob.id, id)),
            observation = observed?.result as Record<string, unknown>;
          expect(
            exit.code,
            JSON.stringify({
              status: observed?.status,
              error: observed?.error,
              candidatePhase: (observed?.protocol as { candidate?: { phase?: string } } | undefined)
                ?.candidate?.phase,
              configuration: observation?.configuration,
              operations: Object.values(
                (
                  (observed?.protocol as Record<string, unknown> | undefined)?.operations as
                    | {
                        operations?: Record<
                          string,
                          { kind?: string; phase?: string; receiptDelivery?: object }
                        >;
                      }
                    | undefined
                )?.operations ?? {},
              ).map(({ kind, phase, receiptDelivery }) => ({
                kind,
                phase,
                delivered: receiptDelivery !== undefined,
              })),
            }),
          ).toBe(0);
          const row = await finished(id);
          expect(row.status).toBe("succeeded");
          expect((row.protocol as { execution: { version: number } }).execution.version).toBe(2);
          if (point === "decision")
            expect(
              JSON.stringify(
                (row.protocol as { candidate?: { rowVersions?: unknown } }).candidate?.rowVersions,
              ),
            ).toBe(decision);
          expect(posts.get("configurationMaintenance.prepare")).toBe(1);
          expect(posts.get("configurationMaintenance.apply")).toBe(1);
          expect(posts.get("configurationMaintenance.settle")).toBe(1);
          expect(host.calls.filter((a) => a.includes("--force-recreate"))).toHaveLength(1);
          expect(posts.get("service.pull") ?? 0).toBe(0);
          expect(await fixture.db.select().from(schema.serviceConfig)).toHaveLength(0);
        } finally {
          release();
          decisionReplyGate = undefined;
          for (const child of children)
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      },
      240000,
    );
    // The native producer once queued a guarded release apply here. The API now
    // takes only an update check; applying, finishing and reverting are host
    // operations, so their payloads must end before any write or agent request.
    it("refuses forged release payloads in the native producer before a job, its own agent request or a host effect", async () => {
      const children: ReturnType<typeof spawn>[] = [],
        actorId = randomUUID(),
        digest = "a".repeat(64),
        forged = [
          {
            operation: "apply",
            workflow: "guarded-release",
            createBackup: false,
            releaseId: "forged-release",
            expectedDigest: digest,
          },
          { operation: "finish" },
          { operation: "revert", updateId: randomUUID() },
          // A check that carries release fields is not a check.
          { operation: "check", releaseId: "forged-release", expectedDigest: digest },
        ];
      const candidates = () => (existsSync(host.candidates) ? readdirSync(host.candidates) : []),
        trace = () => (existsSync(nativeTrace) ? readFileSync(nativeTrace, "utf8") : ""),
        before = {
          calls: host.calls.length,
          candidates: candidates(),
          trace: trace(),
          generation: services.currentConfigurationGeneration(host.infraDir),
        };
      const arrivedBefore = Object.fromEntries(arrivals),
        postedBefore = Object.fromEntries(posts);
      try {
        for (const updatePayload of forged) {
          const native = startNativeApi(
            { action: "update-request", actorId, updatePayload },
            children,
          );
          const [result, exit] = await Promise.all([native.result, native.exited]);
          expect(result, JSON.stringify(updatePayload)).toEqual({
            event: "result",
            state: "refused",
            errorClass: "UnsupportedSystemUpdateOperation",
          });
          expect(exit).toEqual({ code: 2, signal: null });
        }
        expect(await fixture.db.select().from(schema.adminJob)).toEqual([]);
        expect(await fixture.db.select().from(schema.adminJobLog)).toEqual([]);
        expect({
          calls: host.calls.length,
          candidates: candidates(),
          trace: trace(),
          generation: services.currentConfigurationGeneration(host.infraDir),
        }).toEqual(before);
        // Each native start reads the community services once while loading its
        // service registry. The refused producer itself asks the agent nothing.
        const startupRead = (counts: Record<string, number>) => ({
          ...counts,
          "communityServices.inspect": (counts["communityServices.inspect"] ?? 0) + forged.length,
        });
        expect(Object.fromEntries(arrivals)).toEqual(startupRead(arrivedBefore));
        expect(Object.fromEntries(posts)).toEqual(startupRead(postedBefore));
      } finally {
        for (const child of children)
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    }, 120000);
    describe("with the coordinator stopped", () => {
      scenario({ coordinatorStopped: true });
      it("starts an initially stopped coordinator for its Apply using only its original old-revision helper", async () => {
        expect(posts.get("configurationMaintenance.prepare") ?? 0).toBe(0);
        await expect(fetch(dm.baseUrl + "/health")).rejects.toThrow();
        const reply = await api.inject({
          method: "POST",
          url: "/api/admin/services/data-manager/action",
          headers: {
            "idempotency-key": randomUUID(),
            cookie: TEST_ADMIN_COOKIE,
          },
          payload: { action: "apply" },
        });
        expect(reply.statusCode).toBe(200);
        const row = await finished(reply.json().jobId);
        expect(row.status, row.error ?? "No public error").toBe("succeeded");
        expect(posts.get("service.start")).toBe(1);
        expect(posts.get("service.pull") ?? 0).toBe(0);
        expect(posts.get("configurationMaintenance.prepare")).toBe(1);
        const start = host.calls.findIndex(
            (args) => args.includes("--no-recreate") && args.at(-1) === "data-manager",
          ),
          recreate = host.calls.findIndex((args) => args.includes("--force-recreate"));
        expect(start).toBeGreaterThanOrEqual(0);
        expect(recreate).toBeGreaterThan(start);
        expect(host.calls.filter((args) => args.includes("--no-recreate"))).toHaveLength(1);
        expect(imagePulls()).toBe(0);
        expect(await dm.fenceStates()).toEqual(["settled"]);
      }, 180000);
    });
    it("refuses a coordinator Apply candidate before any start or maintenance while the host has not selected it", async () => {
      services.writeServiceSelectionFile(host.infraDir, ["motis"]);
      const reply = await api.inject({
        method: "POST",
        url: "/api/admin/services/data-manager/action",
        headers: {
          "idempotency-key": randomUUID(),
          cookie: TEST_ADMIN_COOKIE,
        },
        payload: { action: "apply" },
      });
      expect(reply.statusCode).toBe(200);
      const id = reply.json().jobId,
        until = Date.now() + 45000;
      let row: typeof schema.adminJob.$inferSelect | undefined;
      for (;;) {
        [row] = await fixture.db.select().from(schema.adminJob).where(eq(schema.adminJob.id, id));
        const result = row?.result as { observation?: { state?: string } } | undefined;
        if (
          row &&
          (["failed", "succeeded", "cancelled"].includes(row.status) ||
            result?.observation?.state === "unknown")
        )
          break;
        if (Date.now() > until) throw Error("Actual refused candidate did not become observable");
        await delay(10);
      }
      assert.isDefined(row, "the refused job row is missing");
      expect(row.status).toBe("failed");
      expect(posts.get("service.pull") ?? 0).toBe(0);
      expect(posts.get("service.start") ?? 0).toBe(0);
      expect(posts.get("configurationMaintenance.prepare") ?? 0).toBe(0);
      expect(readdirSync(host.candidates)).toHaveLength(0);
      expect(await fixture.db.select().from(schema.serviceConfig)).toHaveLength(0);
      const original = JSON.stringify(row.result);
      services.writeServiceSelectionFile(host.infraDir, ["data-manager", "motis"]);
      // A new operator request after correcting the selection comes from
      // another client. The first client still has a per-service rate limit.
      const next = await api.inject({
        method: "POST",
        remoteAddress: "198.51.100.12",
        url: "/api/admin/services/data-manager/action",
        headers: {
          "idempotency-key": randomUUID(),
          cookie: TEST_ADMIN_COOKIE,
        },
        payload: { action: "apply" },
      });
      expect(next.statusCode).toBe(200);
      expect((await finished(next.json().jobId)).status).toBe("succeeded");
      const [unchanged] = await fixture.db
        .select()
        .from(schema.adminJob)
        .where(eq(schema.adminJob.id, id));
      assert.isDefined(unchanged, "the first job row disappeared");
      expect(JSON.stringify(unchanged.result)).toBe(original);
      expect(posts.get("service.pull") ?? 0).toBe(0);
    }, 180000);
    describe("with the API's decision write refused", () => {
      scenario({ refuseDecisionWrite: true });
      it("settles the authenticated unused OLD runtime after a real acknowledged API SQL rollback of an Apply", async () => {
        const reply = await api.inject({
          method: "POST",
          url: "/api/admin/services/data-manager/action",
          headers: {
            "idempotency-key": randomUUID(),
            cookie: TEST_ADMIN_COOKIE,
          },
          payload: { action: "apply" },
        });
        expect(reply.statusCode).toBe(200);
        const row = await finished(reply.json().jobId);
        expect(refusedDecisionWrites).toBe(1);
        expect(issuedKnownRollbacks).toBeGreaterThan(0);
        expect(row.status).toBe("failed");
        // Nothing was saved: the job carries no candidate any more.
        expect((row.protocol as { candidate?: unknown }).candidate).toBeUndefined();
        const owner = JSON.parse(
          readFileSync(
            join(
              host.infraDir,
              "state/ops-agent/control/maintenance",
              `${maintenanceIdOf(row)}.json`,
            ),
            "utf8",
          ),
        );
        expect(owner.record.state).toBe("settled");
        expect(owner.record.fenceOutcome).toBe("unused");
        expect(owner.record.generation).toBe("not_started");
        expect(posts.get("service.pull") ?? 0).toBe(0);
        expect(imagePulls()).toBe(0);
        expect(posts.get("stack.render") ?? 0).toBe(0);
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(0);
        expect(posts.get("configurationMaintenance.prepare")).toBe(1);
        expect(posts.get("configurationMaintenance.settle")).toBe(1);
        expect(await dm.fenceStates()).toEqual(["settled"]);
        expect(services.currentConfigurationGeneration(host.infraDir)).toBe(
          host.initial.revisionId,
        );
        // The old coordinator runs the image its generation recorded, so it
        // stays the agent's own.
        expect(
          owner.originalContainers.find(
            (s: { serviceId: string }) => s.serviceId === "data-manager",
          )?.provenance.imageId,
        ).toBe(`sha256:${"b".repeat(64)}`);
        expect(
          services.readGenerationImageIds(host.infraDir, host.initial.revisionId)["data-manager"],
        ).toBe(`sha256:${"b".repeat(64)}`);
        expect(
          (await host.owned.inspectOwnedServices(new AbortController().signal)).find(
            (s) => s.serviceId === "data-manager",
          )?.provenance.imageId,
        ).toBe(`sha256:${"b".repeat(64)}`);
        expect(await fixture.db.select().from(schema.serviceConfig)).toHaveLength(0);
        expect(row.error ?? "").not.toContain('update "admin_job"');
        expect(row.error ?? "").not.toContain(host.root);
      }, 180000);
    });
    it("expires the original Apply candidate TTL before acquiring maintenance or leaving a writer fence", async () => {
      afterPreviewReply = () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 6 * 60000);
      };
      try {
        const reply = await api.inject({
          method: "POST",
          url: "/api/admin/services/data-manager/action",
          headers: {
            "idempotency-key": randomUUID(),
            cookie: TEST_ADMIN_COOKIE,
          },
          payload: { action: "apply" },
        });
        expect(reply.statusCode).toBe(200);
        const id = reply.json().jobId,
          until = performance.now() + 45000;
        let row: typeof schema.adminJob.$inferSelect | undefined;
        for (;;) {
          [row] = await fixture.db.select().from(schema.adminJob).where(eq(schema.adminJob.id, id));
          const observed = row?.result as { observation?: { state?: string } } | undefined;
          if (
            row &&
            (["succeeded", "failed", "cancelled"].includes(row.status) ||
              observed?.observation?.state === "unknown")
          )
            break;
          if (performance.now() > until) throw Error("Expired candidate did not settle");
          await delay(10);
        }
        assert.isDefined(row, "the expired job row is missing");
        expect(posts.get("configuration.hardlinks.preview")).toBeGreaterThan(0);
        expect(posts.get("configurationMaintenance.prepare") ?? 0).toBe(0);
        expect(posts.get("service.start") ?? 0).toBe(0);
        expect(posts.get("service.pull") ?? 0).toBe(0);
        expect(row.status).toBe("failed");
        expect(host.calls.filter((args) => args.includes("--force-recreate"))).toHaveLength(0);
        expect(services.currentConfigurationGeneration(host.infraDir)).toBe(
          host.initial.revisionId,
        );
        expect(readdirSync(host.candidates)).toHaveLength(0);
        expect(await dm.fenceStates()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    }, 120000);
  },
);
