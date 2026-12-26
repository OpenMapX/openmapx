/** Actual durable workers, PostgreSQL, the transitous runner and a real Git
 * catalog. Only MOTIS and the feed proxy are simulated: their wrappers answer
 * Data Manager's request files at once, and a local server answers MOTIS's
 * HTTP probes. Upstream GBFS CSV bytes are pinned fixtures. */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  catalogPinsDirectory,
  createCatalogPinSet,
  initializeCatalogPins,
  readCatalogPins,
  readCatalogValidation,
  retainCatalogProposal,
} from "@openmapx/core/catalog-pins";
import * as sdk from "@openmapx/core/data-manager-sdk";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { applyHardlinkPlan } from "@openmapx/hardlinks";
import { renderFeedProxyNginxConfig } from "@openmapx/motis-feed-proxy-config";
import {
  catalogCompilerSettings,
  catalogReviewInputDigests,
  resolveOperationsProfileFromEnv,
} from "@openmapx/transitous-core";
import Fastify from "fastify";
import { assert, expect, it, vi } from "vitest";
import { createMigratedPostgresFixture } from "../../../../apps/api/src/test/postgres-fixture";
import { buildTransitousRunnerServer } from "../../../../apps/transitous-runner/src/server";
import { heldTargets } from "../../../../packages/core/src/build-artifacts/__fixtures__/held-targets";
import { simulatedWrapper, startSimulatedFeedProxy } from "../helpers/owned-transit-unit";
import { buildTinyGtfsFeeds } from "./fixtures/build-tiny-gtfs";

const state = vi.hoisted(() => ({
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
}));
vi.mock("../../src/db/index", () => ({
  get db() {
    return state.db.db;
  },
  get sql() {
    return state.db.sql;
  },
}));
vi.mock("../../src/jobs/transitous/slot-state.js", async () =>
  (await import("../helpers/owned-transit-unit.js")).simulatedSlotState(
    await vi.importActual("../../src/jobs/transitous/slot-state.js"),
  ),
);
const csv =
  "Country Code,Name,Location,System ID,URL,Auto-Discovery URL,Supported Versions,Authentication Info URL\n";
vi.mock("@openmapx/core/http/safe-download", async (original) => ({
  ...(await original<typeof import("@openmapx/core/http/safe-download")>()),
  safeFetchTextResponse: async (url: string) => ({
    text: csv,
    status: 200,
    headers: new Headers(),
    finalUrl: url,
  }),
}));
const enabled = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1";
const SERVICE_IDS = ["data-manager", "motis", "motis-feed-proxy", "motis-staging"];

it.skipIf(!enabled)(
  "validates a proposal, rolls a failed activation back and then activates its exact pair",
  async () => {
    state.db = await createMigratedPostgresFixture();
    simulatedWrapper.reset();
    const root = mkdtempSync(join(tmpdir(), "omx-catalog-workflow-")),
      infra = join(root, "infra/docker"),
      data = join(infra, "data"),
      catalog = join(data, ".transitous-catalog"),
      atlas = join(catalog, "transitland-atlas");
    const motis = Fastify();
    let runner: ReturnType<typeof buildTransitousRunnerServer> | undefined,
      dm: ReturnType<typeof Fastify> | undefined,
      installation: control.ControlInstallation | undefined,
      proxy: ReturnType<typeof startSimulatedFeedProxy> | undefined,
      runtime:
        | ReturnType<
            typeof import("../../src/jobs/execution/runtime")["createDataExecutionRuntime"]
          >
        | undefined;
    try {
      // Both MOTIS instances answer the typed probes the stages run.
      motis.all("/*", async (request) =>
        request.url.includes("/health")
          ? { rt: true, gbfs: true }
          : request.url.includes("/map/initial")
            ? { lat: 52.525, lon: 13.369, zoom: 10, serverConfig: {} }
            : request.url.includes("/map/stops")
              ? []
              : request.url.includes("/stoptimes")
                ? {
                    stopTimes: [
                      {
                        place: { stopId: "a", lat: 52.525, lon: 13.369 },
                        nextStops: [{ stopId: "b", lat: 52.521, lon: 13.413 }],
                      },
                    ],
                  }
                : {
                    itineraries: [{ legs: [{ mode: "BUS", tripId: "trip" }] }],
                    direct: [],
                    requestParameters: {},
                    debugOutput: {},
                  },
      );
      const fetchOriginal = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
          /^https:\/\/raw\.githubusercontent\.com\/MobilityData\/gbfs\/[bc]{40}\/systems\.csv$/.test(
            String(input),
          )
            ? new Response(csv, { headers: { "content-type": "text/csv" } })
            : fetchOriginal(input, init),
      );
      const motisUrl = await motis.listen({ host: "127.0.0.1", port: 0 });
      const environment = {
        MOTIS_GBFS_CATALOG_ENABLED: "true",
        MOTIS_OPERATIONS_PROFILE: "regional-assisted",
        TRANSITOUS_COUNTRIES: "de,ca",
        TRANSIT_SOURCE: "build",
      };
      for (const [key, value] of Object.entries({
        ...environment,
        MOTIS_URL: `${motisUrl}/primary`,
        MOTIS_STAGING_URL: `${motisUrl}/staging`,
        MOTIS_IMPORT_TIMEOUT_MS: "60000",
        GIT_ALLOW_PROTOCOL: "file",
        CATALOG_PINS_DIR: catalogPinsDirectory(infra),
        TRANSITOUS_API_KEYS_PATH: "",
        TRANSITOUS_FEEDS_OVERLAY_PATH: "",
      }))
        vi.stubEnv(key, value);

      // A real catalog with one German feed and an Atlas feed outside the
      // validated country that would need a credential.
      mkdirSync(data, { recursive: true, mode: 0o700 });
      await control.provisionControlDirectories(infra);
      const feeds = await buildTinyGtfsFeeds(join(root, "tiny-feeds"));
      mkdirSync(join(catalog, "feeds"), { recursive: true });
      mkdirSync(join(atlas, "feeds"), { recursive: true });
      cpSync(
        resolve("services/data-manager/__tests__/transitous/fixtures/stub-catalog-scripts"),
        join(catalog, "src"),
        { recursive: true },
      );
      const git = (cwd: string, args: string[]) =>
        execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.test",
            GIT_COMMITTER_NAME: "fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.test",
          },
        }).trim();
      git(atlas, ["init", "--initial-branch=main"]);
      writeFileSync(
        join(atlas, "feeds/feed.dmfr.json"),
        '{"feeds":[{"id":"f-outside","authorization":{"type":"query_param","param_name":"key"}}]}',
      );
      git(atlas, ["add", "."]);
      git(atlas, ["commit", "-m", "Atlas"]);
      const atlasSha = git(atlas, ["rev-parse", "HEAD"]),
        feed = feeds.entries.find((entry) => entry.region === "de");
      assert.isDefined(feed);
      git(catalog, ["init", "--initial-branch=main"]);
      writeFileSync(
        join(catalog, "feeds/de.json"),
        JSON.stringify({
          sources: [
            {
              name: "demo",
              type: "url",
              url: `file://${feed.zipPath}`,
              license: { name: "Synthetic test terms" },
            },
          ],
        }),
      );
      writeFileSync(
        join(catalog, "feeds/ca.json"),
        JSON.stringify({ sources: [{ name: "outside", "transitland-atlas-id": "f-outside" }] }),
      );
      writeFileSync(
        join(catalog, ".gitmodules"),
        `[submodule "transitland-atlas"]\npath = transitland-atlas\nurl = ${atlas}\n`,
      );
      git(catalog, ["add", "feeds", "src", ".gitmodules"]);
      git(catalog, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${atlasSha},transitland-atlas`,
      ]);
      git(catalog, ["commit", "-m", "Catalog"]);
      const sha = git(catalog, ["rev-parse", "HEAD"]),
        remote = join(root, "upstream.git");
      git(root, ["clone", "--bare", catalog, remote]);
      git(catalog, ["remote", "add", "origin", remote]);
      git(catalog, ["fetch", "origin"]);
      git(catalog, ["branch", "--set-upstream-to=origin/main", "main"]);
      vi.stubEnv("TRANSITOUS_REPO_URL", remote);

      // The selected pair, and a proposal that changes only the GBFS registry.
      const lockedAt = new Date().toISOString(),
        oldGbfs = "b".repeat(40),
        nextGbfs = "c".repeat(40);
      const transitous = {
          ref: `main@${sha}`,
          submodules: { "transitland-atlas": atlasSha },
          lockedAt,
          lockedBy: "fixture",
        },
        gbfs = {
          schemaVersion: 1 as const,
          source: "mobilitydata-gbfs" as const,
          commit: oldGbfs,
          url: `https://raw.githubusercontent.com/MobilityData/gbfs/${oldGbfs}/systems.csv`,
          sha256: createHash("sha256").update(csv).digest("hex"),
          lockedAt,
          lockedBy: "fixture",
        };
      const pinsDir = catalogPinsDirectory(infra),
        active = await initializeCatalogPins(pinsDir, createCatalogPinSet(transitous, gbfs)),
        pins = createCatalogPinSet(transitous, {
          ...gbfs,
          commit: nextGbfs,
          url: `https://raw.githubusercontent.com/MobilityData/gbfs/${nextGbfs}/systems.csv`,
        });
      const policy = resolveOperationsProfileFromEnv(environment),
        source = catalogReviewInputDigests(policy, null, catalogCompilerSettings(process.env)),
        proposalId = randomUUID(),
        diffDigest = "d".repeat(64);
      retainCatalogProposal({
        pinsDir,
        proposal: {
          proposalId,
          baseGenerationId: active.generationId,
          pins,
          diffDigest,
          sourcePolicyRevision: source.sourcePolicyRevision,
        },
      });
      mkdirSync(join(data, "motis/proposals", proposalId), { recursive: true, mode: 0o700 });

      // The feed proxy's active configuration, hardlinked into the copy it
      // mounts, and its simulated entrypoint.
      mkdirSync(join(data, "motis-feed-proxy/conf"), { recursive: true });
      writeFileSync(
        join(data, "motis-feed-proxy/conf/default.conf"),
        renderFeedProxyNginxConfig({}),
      );
      writeFileSync(join(data, "motis-feed-proxy/feed-proxy-vars.json"), "{}\n");
      applyHardlinkPlan(
        [
          {
            source: "motis-feed-proxy/conf",
            target: "motis-feed-proxy/motis-feed-proxy-config",
            consumerService: "motis-feed-proxy",
            dataType: "motis-feed-proxy-config",
          },
        ],
        { rootDir: data },
      );
      proxy = startSimulatedFeedProxy(data);

      const keyText = randomBytes(32).toString("hex"),
        keyFile = join(root, "runner-key");
      writeFileSync(keyFile, keyText, { mode: 0o600 });
      runner = buildTransitousRunnerServer({
        catalogDir: catalog,
        stagingDir: join(data, "gtfs"),
        capabilityKey: Buffer.from(keyText),
      });
      vi.stubEnv("TRANSITOUS_RUNNER_URL", await runner.listen({ host: "127.0.0.1", port: 0 }));
      vi.stubEnv("TRANSITOUS_RUNNER_CAPABILITY_KEY_FILE", keyFile);

      // Imported after the environment: the stages read their MOTIS URLs at load.
      const { createDataConfigurationMaintenance } = await import(
          "../../src/jobs/execution/configuration-maintenance"
        ),
        { createPostgresDataExecutionStore } = await import("../../src/jobs/execution/store"),
        { createDataExecutionRuntime } = await import("../../src/jobs/execution/runtime"),
        { createDataExecutionReceiver } = await import("../../src/jobs/execution/receiver"),
        { createDataExecutionDispatcher } = await import("../../src/jobs/execution/dispatch"),
        { createSingleFlightController } = await import("../../src/jobs/transitous/single-flight"),
        { ensureMotisSlotLayout, readMotisSlotState, aliasSlot } = await import(
          "../../src/jobs/transitous/slot-state"
        ),
        { StateStore } = await import("../../src/state"),
        { registerAuth } = await import("../../src/auth"),
        { registerApi } = await import("../../src/api");
      installation = control.openControlInstallation({
        infraDir: infra,
        role: "data-manager",
        serviceIds: SERVICE_IDS,
      });
      const journal = control.createDataExecutionControlJournal(installation, state.db.sql);
      const fence = createDataConfigurationMaintenance(state.db.sql, installation);
      await fence.startup();
      const store = createPostgresDataExecutionStore(state.db.sql, {
          controlJournal: journal,
          configurationFence: fence,
        }),
        dispatcher = createDataExecutionDispatcher({
          dataDir: data,
          state: new StateStore(data),
          sql: state.db.sql,
          singleFlight: createSingleFlightController(),
          operationsPolicy: policy,
        });
      runtime = createDataExecutionRuntime({
        store,
        dispatch: dispatcher.dispatch,
        openSql: () => ({ sql: state.db.sql, close: async () => {} }),
      });
      const receiver = createDataExecutionReceiver({
        runtime,
        installation,
        configurationFence: fence,
        dispatcher,
        operationsPolicy: policy,
      });
      const token = Buffer.alloc(32, 23).toString("base64url");
      dm = Fastify();
      registerAuth(dm, { api: token, "host-cli": `${token}-cli` });
      registerApi(dm, { dataDir: data, operationsPolicy: policy, executionReceiver: receiver });
      const transport = sdk.createDataManagerTransport({
        baseUrl: await dm.listen({ host: "127.0.0.1", port: 0 }),
        authToken: token,
      });
      const deadline = Date.now() + 3600000;
      const start = async (input: Parameters<typeof sdk.startDataExecution>[0]["input"]) =>
        sdk.unwrapDataManagerResponse(
          await sdk.startDataExecution(
            {
              input,
              operationKey: createControlRootOperationKey({
                notAfter: deadline,
                nonce: randomBytes(16),
              }),
              requestedDeadlineAt: deadline,
            },
            { transport },
          ),
        );
      /** The execution once it finished and released every target it held. */
      const settled = async (id: string) => {
        let status = sdk.unwrapDataManagerResponse(await sdk.getDataExecution(id, { transport }));
        await vi.waitFor(
          async () => {
            status = sdk.unwrapDataManagerResponse(await sdk.getDataExecution(id, { transport }));
            expect(["queued", "running", "cancel_pending"]).not.toContain(status.status);
            expect(heldTargets(dirname(data)).includes("motis")).toBe(false);
          },
          { timeout: 120000, interval: 100 },
        );
        return status;
      };
      const stages = (id: string) =>
        state.db
          .sql`SELECT stage,status,message FROM data_manager.job_stage WHERE job_id=${id} ORDER BY stage`;

      ensureMotisSlotLayout(data);
      const missing = await start({ kind: "catalog.validate", proposalId, countries: ["ca"] });
      const refused = await settled(missing.id);
      expect(refused.status).toBe("failed");
      expect(refused.diagnostics.tail[0]?.message).toContain(
        `openmapx data generate-api-keys --proposal ${proposalId}`,
      );
      expect(refused.diagnostics.tail[0]?.message).toContain(
        "infra/docker/secrets/transitous-api-keys/api-keys.json",
      );

      const validation = await start({ kind: "catalog.validate", proposalId, countries: ["de"] });
      const validated = await settled(validation.id);
      expect(validated, JSON.stringify(await stages(validation.id))).toMatchObject({
        status: "succeeded",
        result: { kind: "catalog.validate", status: "passed" },
      });
      const proof = readCatalogValidation(installation, proposalId, validation.id);
      expect(proof.validation).toMatchObject({ status: "passed", slot: "B" });
      // The credential the outside Atlas feed needs is out of the validated scope.
      expect(proof.runtimeInputs.requiredKeys).toEqual([]);
      expect(readCatalogPins(pinsDir)).toEqual(active);
      expect(readMotisSlotState(data)?.activeSlot).toBe("A");
      // Validation started staging on the candidate, then stopped it again,
      // and restored the proxy routes it had staged.
      expect(simulatedWrapper.requests).toEqual([
        { role: "staging", slot: null },
        { role: "staging", slot: "B" },
        { role: "staging", slot: null },
      ]);
      expect(proxy.handled.map((entry) => entry.outcome)).toEqual(["reloaded", "reloaded"]);
      expect(readFileSync(join(data, "motis-feed-proxy/conf/default.conf"), "utf8")).toBe(
        renderFeedProxyNginxConfig({}),
      );
      const validationBytes = readFileSync(
        join(data, "motis/proposals", proposalId, `validation-${validation.id}.json`),
      );
      const activate = {
        kind: "catalog.activate" as const,
        proposalId,
        validationId: validation.id,
        expectedGenerationId: active.generationId,
        diffDigest,
        acknowledgeLicenseChanges: true,
      };

      // The primary does not serve the candidate: the previous slot serves
      // again, and neither the slot record nor the pins change.
      simulatedWrapper.requests.length = 0;
      simulatedWrapper.failing.add("live:B");
      const pointer = readFileSync(join(pinsDir, "current.json"));
      const failed = await settled((await start(activate)).id);
      expect(failed).toMatchObject({
        status: "failed",
        result: { kind: "catalog.activate", outcome: "not_activated" },
      });
      expect(simulatedWrapper.requests).toEqual([
        { role: "staging", slot: "B" },
        { role: "staging", slot: null },
        { role: "live", slot: "B" },
        { role: "live", slot: "A" },
        { role: "staging", slot: null },
      ]);
      expect(readFileSync(join(pinsDir, "current.json"))).toEqual(pointer);
      expect(readMotisSlotState(data)).toMatchObject({ activeSlot: "A" });
      expect(aliasSlot(ensureMotisSlotLayout(data), "live")).toBe("A");
      expect(readFileSync(join(data, "motis-feed-proxy/conf/default.conf"), "utf8")).toBe(
        renderFeedProxyNginxConfig({}),
      );

      // The same validated candidate activates once the primary serves it.
      simulatedWrapper.failing.clear();
      simulatedWrapper.requests.length = 0;
      const activation = await start(activate);
      const activated = await settled(activation.id);
      expect(activated, JSON.stringify(await stages(activation.id))).toMatchObject({
        status: "succeeded",
        result: { outcome: "activated", generationId: pins.generationId },
      });
      expect(simulatedWrapper.requests).toEqual([
        { role: "staging", slot: "B" },
        { role: "staging", slot: null },
        { role: "live", slot: "B" },
      ]);
      expect(readCatalogPins(pinsDir)).toEqual(pins);
      expect(readMotisSlotState(data)).toMatchObject({
        activeSlot: "B",
        previousHealthySlot: "A",
        datasetEpoch: validation.id,
      });
      expect(
        readFileSync(join(data, "motis/proposals", proposalId, `validation-${validation.id}.json`)),
      ).toEqual(validationBytes);
      expect(proxy.handled.every((entry) => entry.outcome === "reloaded")).toBe(true);
    } finally {
      proxy?.stop();
      await runtime?.close();
      if (dm) {
        dm.server.closeAllConnections();
        await dm.close();
      }
      await runner?.close();
      await motis.close();
      if (installation) control.closeControlInstallation(installation);
      rmSync(root, { recursive: true, force: true });
      await state.db.stop();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  },
  240000,
);
