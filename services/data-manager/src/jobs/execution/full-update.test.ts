/// <reference lib="es2024" />
// The real API job handler uses the API workspace’s ES2024 standard library.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { inspectDataInventory, unwrapDataManagerResponse } from "@openmapx/core/data-manager-sdk";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import Fastify from "fastify";
import postgres from "postgres";
import { expect, it } from "vitest";
import { handleDataOperationJob } from "../../../../../apps/api/src/services/admin-job-handlers";
import { resolveUpdatePlan } from "../../../../../apps/api/src/services/admin-update-plan";
import { dataManagerOptions } from "../../../../../apps/api/src/services/data-manager-options";
import { heldTargets } from "../../../../../packages/core/src/build-artifacts/__fixtures__/held-targets";
import { ownedServiceHost } from "../../../../../packages/core/src/build-artifacts/__fixtures__/owned-service-host";
import { dataJobsSince } from "../../../__tests__/helpers/job-rows";
import { registerApi } from "../../api";
import { registerAuth } from "../../auth";
import { DATA_MANAGER_CONTROL_SERVICE_IDS } from "../../control-targets";
import { acquiredIdentity } from "../../data-operations";
import { StateStore } from "../../state";
import { resolveOperationsProfile } from "../transitous/operations-profile";
import { getSingleFlightController } from "../transitous/runtime";
import { createDataConfigurationMaintenance } from "./configuration-maintenance";
import { createDataExecutionDispatcher } from "./dispatch";
import { createDataExecutionReceiver } from "./receiver";
import { createDataExecutionRuntime } from "./runtime";
import { createPostgresDataExecutionStore, DATA_ADMISSION_LOCK } from "./store";
import { publishDataChange, retainDataPublication } from "./worker-scope";

it.skipIf(
  !process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)(
  "runs Admin Full Update, inventory, link and clean without an agent after losing the transit admission response",
  async () => {
    const url = process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL;
    if (!url) throw Error("Owned PostgreSQL required");
    const host = await ownedServiceHost({ withHardlinks: true, region: "europe/germany" }),
      data = join(host.infraDir, "data"),
      sql = postgres(url, { max: 4 });
    const keys = [
      "DATA_MANAGER_URL",
      "DATA_MANAGER_TOKEN_FILE",
      "OPENMAPX_ALLOWED_REGIONS",
      "OPENMAPX_ALLOWED_COUNTRIES",
    ] as const;
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const agentToken = "t".repeat(43);
    process.env.DATA_MANAGER_TOKEN_FILE = join(host.root, "api-token");
    writeFileSync(process.env.DATA_MANAGER_TOKEN_FILE, `${agentToken}-api`, { mode: 0o600 });
    process.env.OPENMAPX_ALLOWED_REGIONS = "europe/germany";
    process.env.OPENMAPX_ALLOWED_COUNTRIES = "DE";
    const dm = control.openControlInstallation({
        infraDir: host.infraDir,
        role: "data-manager",
        serviceIds: DATA_MANAGER_CONTROL_SERVICE_IDS,
      }),
      journal = control.createDataExecutionControlJournal(dm, sql),
      fence = createDataConfigurationMaintenance(sql, dm);
    await fence.startup();
    // Job rows are shared by every fixture; this test's are those admitted since it began.
    const startedAt = Date.now(),
      store = createPostgresDataExecutionStore(sql, {
        controlJournal: journal,
        configurationFence: fence,
      }),
      ownRows = () => dataJobsSince(sql, store, startedAt),
      singleFlight = getSingleFlightController(),
      operationsPolicy = resolveOperationsProfile({ countries: ["de"] });
    let releaseTransit!: () => void, transitStarted!: () => void;
    const held = new Promise<void>((resolve) => {
        releaseTransit = resolve;
      }),
      started = new Promise<void>((resolve) => {
        transitStarted = resolve;
      });
    const effects: string[] = [];
    const dispatcher = createDataExecutionDispatcher({
      dataDir: data,
      configurationInfraDir: host.infraDir,
      state: new StateStore(data),
      sql,
      singleFlight,
      operationsPolicy,
    });
    const runtime = createDataExecutionRuntime({
        store,
        dispatch: async (input, context) => {
          effects.push(input.kind);
          if (input.kind === "download-osm") {
            await publishDataChange(() => {
              mkdirSync(join(data, "osm"), { recursive: true });
              writeFileSync(join(data, "osm/europe-germany.osm.pbf"), "synthetic-public-osm");
              mkdirSync(join(data, "source-osm"), { recursive: true });
              writeFileSync(join(data, "source-osm/input.pbf"), "synthetic-public-osm");
            });
            return {
              kind: input.kind,
              region: input.region,
              sizeBytes: 20,
              sourceIdentity: acquiredIdentity(data, "osm"),
            };
          }
          if (input.kind === "transit-sync") {
            transitStarted();
            await held;
            await context.assertForward();
            await retainDataPublication();
            return {
              kind: input.kind,
              countries: input.countries,
              sourceRevision: "synthetic-catalog",
              finalStatus: "succeeded",
            };
          }
          if (input.kind === "download-fonts") {
            await retainDataPublication();
            return { kind: input.kind, completed: true };
          }
          return dispatcher.dispatch(input, context);
        },
      }),
      receiver = createDataExecutionReceiver({
        runtime,
        installation: dm,
        configurationFence: fence,
        dispatcher,
        operationsPolicy,
      }),
      app = Fastify();
    let admissions = 0;
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.method === "POST" && request.url === "/executions") {
        admissions++;
        if (admissions === 2) reply.raw.destroy();
      }
      return payload;
    });
    registerAuth(app, {
      api: `${agentToken}-api`,
      "host-cli": `${agentToken}-cli`,
    });
    registerApi(app, {
      dataDir: data,
      configurationInfraDir: host.infraDir,
      operationsPolicy,
      executionReceiver: receiver,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw Error("DM address missing");
    process.env.DATA_MANAGER_URL = `http://127.0.0.1:${address.port}`;
    const run = async (operation: string, input: Record<string, unknown> = {}) => {
      const preview =
        operation === "update"
          ? await resolveUpdatePlan({
              kind: "update",
              region: "europe/germany",
              countries: [String(input.countries ?? "de").toUpperCase()],
            })
          : undefined;
      const context = {
        jobId: randomUUID(),
        payload: {
          operation,
          version: preview ? 2 : 1,
          input,
          ...(preview ? { previewDigest: preview.update.digest } : {}),
        },
        signal: AbortSignal.timeout(25000),
        checkpointResult: {} as Record<string, unknown>,
        log: async () => {},
        setProgress: async () => {},
        checkpoint: async (value: Record<string, unknown>) => {
          context.checkpointResult = structuredClone(value);
        },
      };
      return handleDataOperationJob(context);
    };
    try {
      const planet = createDataExecutionReceiver({
        runtime,
        installation: dm,
        configurationFence: fence,
        dispatcher,
        operationsPolicy: resolveOperationsProfile({ profile: "planet", confirmPlanet: true }),
      });
      await expect(
        planet.admit(
          { kind: "transit-sync", countries: [] },
          { operationKey: "opk1_abcdefghijklmnop", transportPrincipal: "api" },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      const absent = await app.inject({
        method: "GET",
        url: "/executions/by-key/opk1_abcdefghijklmnop",
        headers: { authorization: `Bearer ${agentToken}-api` },
      });
      expect(absent.statusCode).toBe(404);
      expect(absent.json()).toMatchObject({ code: "DATA_EXECUTION_NOT_FOUND" });
      await expect(run("clean", { target: "unsupported" })).rejects.toThrow("Invalid input");
      await expect(run("update", { region: "europe/germany", countries: "fr" })).rejects.toThrow(
        "does not allow FR",
      );
      expect(admissions).toBe(0);
      const update = run("update", { region: "europe/germany", countries: "DE" });
      await Promise.race([started, update]);
      expect(effects).toEqual(["download-osm", "transit-sync"]);
      releaseTransit();
      await update;
      expect(admissions).toBe(3);
      expect(effects).toEqual(["download-osm", "transit-sync", "link-current"]);
      const inventory = unwrapDataManagerResponse(
        await inspectDataInventory({}, dataManagerOptions()),
      );
      expect(inventory.osm.total).toBe(1);
      const source = join(data, "source-osm/input.pbf"),
        target = join(data, "motis/osm-pbf/input.pbf");
      expect(statSync(target).ino).toBe(statSync(source).ino);
      await run("link");
      expect(services.currentConfigurationGeneration(host.infraDir)).toBe(host.initial.revisionId);
      await run("clean", { target: "osm" });
      expect(existsSync(join(data, "osm"))).toBe(false);
      expect(existsSync(source)).toBe(true);
      const rows = await ownRows();
      expect(rows).toHaveLength(5);
      const osm = rows.find((row) => row.input.kind === "download-osm");
      expect(rows.find((row) => row.input.kind === "transit-sync")?.input).toMatchObject({
        refresh: {
          revisionId: host.initial.revisionId,
          osmOperationKey: osm?.execution.operationKey,
        },
      });
      expect(
        rows.every((r) => r.trigger === "api" && r.status.status === "succeeded" && !r.parent),
      ).toBe(true);
      await expect.poll(() => heldTargets(host.infraDir)).toEqual([]);
      await expect(run("download-osm", { region: "europe/france" })).rejects.toThrow("HTTP 403");
      expect(await ownRows()).toHaveLength(5);
      // A lost submission may still hold the admission lock past its deadline.
      const headers = { authorization: `Bearer ${agentToken}-api` };
      const requestedDeadlineAt = Date.now() + 60_000;
      const operationKey = createControlRootOperationKey({
        notAfter: requestedDeadlineAt,
        nonce: randomBytes(16),
      });
      const expiredKey = createControlRootOperationKey({
        notAfter: Date.now() - 1,
        nonce: randomBytes(16),
      });
      const lookup = () =>
        app.inject({ method: "GET", url: `/executions/by-key/${expiredKey}`, headers });
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${DATA_ADMISSION_LOCK[0]},${DATA_ADMISSION_LOCK[1]})`;
        const competing = await app.inject({
          method: "POST",
          url: "/executions",
          headers,
          payload: { operationKey, requestedDeadlineAt, input: { kind: "download-fonts" } },
        });
        expect(competing.statusCode).toBe(409);
        expect(competing.json()).toMatchObject({ code: "DATA_ADMISSION_IN_PROGRESS" });
        expect((await lookup()).statusCode).toBe(503);
      });
      const expired = await lookup();
      expect(expired.statusCode).toBe(404);
      expect(expired.json()).toMatchObject({ code: "DATA_EXECUTION_EXPIRED" });
      // A host switch between defaults and dispatch refuses the stale revision
      // before marking any possible publication.
      const path = join(host.infraDir, "state/data-manager/applied/plan.json");
      const applied = JSON.parse(readFileSync(path, "utf8"));
      const previous = dispatcher.dispatch;
      dispatcher.dispatch = async (input, context) => {
        writeFileSync(path, JSON.stringify({ ...applied, revisionId: `cfg1_${"A".repeat(43)}` }));
        return previous(input, context);
      };
      await expect(run("link")).rejects.toThrow("Data operation failed");
      expect((await ownRows()).map((row) => row.status)).toContainEqual(
        expect.objectContaining({
          kind: "link-current",
          status: "failed",
          publication: "not_started",
        }),
      );
      await expect.poll(() => heldTargets(host.infraDir)).toEqual([]);
    } finally {
      releaseTransit();
      await runtime.close();
      app.server.closeAllConnections();
      await app.close();
      for (const row of await ownRows())
        await sql`DELETE FROM data_manager.job WHERE id=${row.status.id}`;
      control.closeControlInstallation(dm);
      await sql.end();
      for (const key of keys) {
        if (prior[key] === undefined) delete process.env[key];
        else process.env[key] = prior[key];
      }
      rmSync(host.cleanupRoot, { recursive: true, force: true });
    }
  },
  180000,
);
