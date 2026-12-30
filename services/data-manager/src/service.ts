import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { setTimeout as waitForDataStatus } from "node:timers/promises";
import {
  createDataExecutionControlJournal,
  loadControlStartup,
} from "@openmapx/core/build-artifacts";
import { createCatalogPinSet, initializeCatalogPins } from "@openmapx/core/catalog-pins";
import { isDataExecutionTerminal } from "@openmapx/core/data-manager-contracts";
import { assertNoPendingRestoreReplay } from "@openmapx/core/jobs";
import { createFatalProcessHandler } from "@openmapx/core/server";
import { releaseGbfsCatalogPin, releaseTransitousPin } from "@openmapx/transitous-core/pins";
import Fastify from "fastify";
import { registerApi } from "./api.js";
import { registerAuth, resolveCallerTokens } from "./auth.js";
import { consumedEndpoint } from "./capability-endpoints.js";
import { DATA_MANAGER_CONTROL_SERVICE_IDS } from "./control-targets.js";
import { awaitInflightSync, type CronHandles, setupCron } from "./cron.js";
import { API_SCHEMA_WAIT_TIMEOUT_MS, waitForApiSchema } from "./db/api-schema.js";
import { connectDatabase, sql } from "./db/index.js";
import { installDataMutationAdmission, ScheduledJobDeferred } from "./jobs/execution/admission.js";
import type { DataExecutionReceiver } from "./jobs/execution/api.js";
import { createDataConfigurationMaintenance } from "./jobs/execution/configuration-maintenance.js";
import { createDataExecutionDispatcher } from "./jobs/execution/dispatch.js";
import { installLocalDataExecutions } from "./jobs/execution/local.js";
import { createProcessLock } from "./jobs/execution/process-lock.js";
import { createDataExecutionReceiver } from "./jobs/execution/receiver.js";
import { createDataExecutionRuntime } from "./jobs/execution/runtime.js";
import { createPostgresDataExecutionStore } from "./jobs/execution/store.js";
import { endWorkerSessions, openCancellableSql } from "./jobs/execution/worker-scope.js";
import {
  type NotablePlacesSchedule,
  scheduleNotablePlaces,
} from "./jobs/notable-places/schedule.js";
import { createNotablePlacesRuntimeState } from "./jobs/notable-places/state.js";
import { createNotablePlacesOperationLock } from "./jobs/search-index/operation-lock.js";
import { outdatedSearchIndexRegion } from "./jobs/search-index/state.js";
import { bakePredicted } from "./jobs/traffic/bake-predicted.js";
import { fetchCoveredWayIds } from "./jobs/traffic/covered-ways.js";
import { createCatalogReviewService } from "./jobs/transitous/catalog-review.js";
import { catalogPinsDir } from "./jobs/transitous/internal.js";
import { transitAllowedCountries } from "./jobs/transitous/operations-profile.js";
import { getSingleFlightController } from "./jobs/transitous/runtime.js";
import { rootLogger } from "./logger.js";
import { OfflinePackageGenerator } from "./offline-packages/generator.js";
import { PostgresOfflinePackageAccountingStore } from "./offline-packages/postgres-accounting.js";
import { createOpenMapxPackageSourceFactory } from "./offline-packages/source-catalog.js";
import { OfflinePackageStorage } from "./offline-packages/storage.js";
import { DataManagerReadiness } from "./readiness.js";
import {
  initializeRequiredSubsystems,
  operationsPolicy,
  reconcileBeforeAdmission,
} from "./startup.js";
import { StateStore } from "./state.js";

const app = Fastify({ loggerInstance: rootLogger });
let executionReceiver: DataExecutionReceiver | undefined;
let stopControlPrune: (() => Promise<void>) | undefined;
let shuttingDown = false;
app.addHook("onClose", async () => {
  await stopControlPrune?.();
});
registerAuth(app, resolveCallerTokens(app));
const readiness = new DataManagerReadiness();
const controlStartup = loadControlStartup({
  infraDir: "/data",
  role: "data-manager",
  container: true,
  serviceIds: DATA_MANAGER_CONTROL_SERVICE_IDS,
});
if (controlStartup.reason) app.log.warn(controlStartup.reason);

const dataDir = process.env.DATA_DIR ?? "/data";
const offlinePackageStorage = new OfflinePackageStorage(join(dataDir, "offline-packages"));
const offlinePackageSource = createOpenMapxPackageSourceFactory(dataDir);
const offlinePackages = new OfflinePackageGenerator({
  source: offlinePackageSource,
  storage: offlinePackageStorage,
  accounting: new PostgresOfflinePackageAccountingStore(sql),
  logger: {
    info: (message, fields) => app.log.info(fields, message),
    warn: (message, fields) => app.log.warn(fields, message),
  },
});
const singleFlight = getSingleFlightController();

// Read here rather than inside the post-listen startup block: registerApi must
// run before app.listen(), and the bake route needs to know whether a
// road-conditions feed is installed at registration time. The platform renders
// the endpoint of whichever service provides it; its token, when the
// provider's extension has one for data-manager, is sent as a bearer token
// with every read.
const roadConditionsFeed = consumedEndpoint("road-conditions-feed", {
  warn: (message) => app.log.warn(message),
});
const roadConditionsFeedUrl = roadConditionsFeed?.url ?? "";
const roadConditionsFeedToken = roadConditionsFeed?.token ?? "";

// Shared by the build route and the scheduled refresh so the two never overlap.
const notablePlaces = {
  runtimeState: createNotablePlacesRuntimeState(),
  operationLock: createNotablePlacesOperationLock(sql),
};

const dataState = new StateStore(dataDir);
const executionJournal = controlStartup.installation
  ? createDataExecutionControlJournal(controlStartup.installation, sql)
  : undefined;
const configurationFence = controlStartup.installation
  ? createDataConfigurationMaintenance(sql, controlStartup.installation)
  : undefined;
if (configurationFence) installDataMutationAdmission(configurationFence);
const executionStore = createPostgresDataExecutionStore(sql, {
  controlJournal: executionJournal,
  configurationFence,
});
const catalogReview = controlStartup.installation
  ? createCatalogReviewService({
      dataDir,
      installation: controlStartup.installation,
      executions: executionStore,
      operationsPolicy,
    })
  : undefined;
const dispatcher = createDataExecutionDispatcher({
  dataDir,
  state: dataState,
  sql,
  singleFlight,
  operationsPolicy,
  notablePlaces,
});
const processLock = createProcessLock(connectDatabase, () => {
  app.log.error(
    "Another Data Manager took over the data jobs while the database connection was lost; exiting for a restart",
  );
  process.exit(1);
});
const executionRuntime = createDataExecutionRuntime({
  store: executionStore,
  dispatch: dispatcher.dispatch,
  openSql: (signal, executionId) => openCancellableSql(connectDatabase, sql, signal, executionId),
  endSessions: (executionId) => endWorkerSessions(sql, executionId),
  claim: processLock.acquire,
});
if (controlStartup.installation && configurationFence) {
  executionReceiver = createDataExecutionReceiver({
    runtime: executionRuntime,
    installation: controlStartup.installation,
    configurationFence,
    dispatcher,
    operationsPolicy,
  });
  installLocalDataExecutions(executionReceiver);
}

registerApi(app, {
  state: dataState,
  catalogReview,
  executionReceiver,
  searchIndexRuntimeState: dispatcher.searchIndexRuntimeState,
  dataDir,
  offlinePackages,
  operationsPolicy,
  notablePlaces,
  readiness: () => readiness.snapshot(),
  ...(roadConditionsFeedUrl && {
    bakePredicted: () =>
      bakePredicted({
        roadConditionsFeedUrl,
        roadConditionsFeedToken,
        // bakePredicted's logger takes (msg, extra); app.log is Pino and takes
        // (obj, msg). Same adapter shape as asCronLogger in cron.ts.
        logger: {
          info: (msg, extra) => (extra ? app.log.info(extra, msg) : app.log.info(msg)),
          warn: (msg, extra) => (extra ? app.log.warn(extra, msg) : app.log.warn(msg)),
        },
      }),
    // Routes are registered before the cron handles exist, so read them
    // lazily. Until the first successful live cycle the handles are absent
    // and the empty set is the truthful answer: nothing is baked in yet.
    getPlannedClosures: (bbox, travelAt, travelThrough) =>
      cronHandles?.trafficLive.plannedClosures(bbox, travelAt, travelThrough) ?? null,
    getTrafficConditionsApplied: () =>
      cronHandles?.trafficLive.conditionsApplied() ?? {
        schemaVersion: 1,
        mode: "shadow",
        providerId: "routing-valhalla",
        writeId: null,
        engineBootId: null,
        graphGeneration: null,
        policyRevision: null,
        validUntil: null,
        receipts: [],
        writtenAt: null,
        observationIds: [],
        resolverVersion: null,
      },
  }),
});

// E6.1c: Validate the age private-key file early so operators get a clear
// error at startup rather than a confusing "encrypted feed skipped" log
// halfway through a multi-hour GTFS run. Unset is fine: Transitous's
// fetch.py just skips encrypted entries when the env-var is absent.
const transitousFeedProxyKeyFile = process.env.TRANSITOUS_FEED_PROXY_KEY_FILE;
if (
  transitousFeedProxyKeyFile &&
  (operationsPolicy.profile === "planet" ||
    operationsPolicy.countries.length ||
    operationsPolicy.feedAllowList.length)
) {
  try {
    accessSync(transitousFeedProxyKeyFile, constants.R_OK);
  } catch (err) {
    app.log.error(
      { path: transitousFeedProxyKeyFile, err },
      "TRANSITOUS_FEED_PROXY_KEY_FILE points at an unreadable path; encrypted Transitous feeds will be skipped",
    );
  }
}

const port = Number(process.env.PORT ?? 4000);
// Bind to loopback by default. Docker-compose overrides this to 0.0.0.0 so
// the API can reach us over the service network; exposing on 0.0.0.0 without
// the token guard would be an unauthenticated-mutation risk on multi-tenant
// hosts.
const host = process.env.HOST ?? "127.0.0.1";

// Track cron handles so the SIGTERM hook can stop them cleanly.
let cronHandles: CronHandles | null = null;

/** Selects the release's catalog pins while the pin store is empty. */
async function selectInitialPins(): Promise<void> {
  try {
    await initializeCatalogPins(
      catalogPinsDir(),
      createCatalogPinSet(releaseTransitousPin(), releaseGbfsCatalogPin()),
    );
  } catch (err) {
    app.log.warn({ err }, "The release's catalog pins could not be selected");
  }
}
let notablePlacesSchedule: NotablePlacesSchedule | null = null;

async function start(): Promise<void> {
  const store = dataState;
  const countries = transitAllowedCountries(operationsPolicy);
  const initialized = await initializeRequiredSubsystems({
    readiness,
    assertNoPendingRestoreReplay: () => assertNoPendingRestoreReplay(sql),
    waitForDatabaseSchema: () =>
      waitForApiSchema(sql, {
        timeoutMs: API_SCHEMA_WAIT_TIMEOUT_MS,
        onWait: (found, expected) =>
          app.log.info(
            { found, expected: expected.tag },
            "waiting for the API to migrate the database",
          ),
      }),
    controlInstallation: controlStartup.installation ?? undefined,
    onControlPruneError: (err) => app.log.warn({ err }, "Control record prune failed"),
    onControlPruneStarted: (stop) => {
      stopControlPrune = stop;
      if (shuttingDown) void stop();
    },
    initializeOfflineStorage: async () => {
      await offlinePackages.initialize();
      app.log.info("offline package storage reconciled");
    },
    reconcileJobs: async () => {
      await selectInitialPins();
      // Without an installation no data job can run, as logged above.
      if (configurationFence)
        await reconcileBeforeAdmission({
          reconcile: executionRuntime.reconcile,
          openAdmission: configurationFence.startup,
          onError: (err) =>
            app.log.error(
              { err },
              "Data jobs stay refused until those of the previous process can be settled; trying again about every 10 seconds",
            ),
        });
    },
    setupCronSchedulers: () =>
      setupCron({
        catalogReview,
        dataDir,
        executionReceiver,
        countries,
        operationsPolicy,
        store,
        singleFlight,
        logger: app.log,
        roadConditionsFeedUrl,
        roadConditionsFeedToken,
        onTrafficWriterFailure: (err) => {
          app.log.error(
            { err },
            "traffic writer stopped; exiting for independent supervisor recovery",
          );
          // The thread has exited. Leave any uncertain journal/lock for the
          // supervisor, which also owns expiry while this process restarts.
          process.exit(1);
        },
        getCoveredWayIds: roadConditionsFeedUrl
          ? () =>
              fetchCoveredWayIds(roadConditionsFeedUrl, roadConditionsFeedToken, (message) =>
                app.log.warn(message),
              )
          : undefined,
      }),
  });
  cronHandles = initialized.cronHandles;
  stopControlPrune = initialized.stopControlPrune;

  const addr = await app.listen({ port, host });
  readiness.markReady();
  app.log.info(`data-manager listening on ${addr}`);

  // These maintenance operations already contain/log their own failures and
  // do not affect whether the registered HTTP and scheduled work is safe.
  const { admitInTurn } = cronHandles;
  void cronHandles.runTrafficExtractStartupNow();
  notablePlacesSchedule = scheduleNotablePlaces({
    sql,
    logger: app.log,
    ...notablePlaces,
    runOwned: async (trigger) => {
      const receiver = executionReceiver;
      if (!receiver) throw Error("Durable data receiver is unavailable");
      const admitted = await admitInTurn("notable-places-build", () =>
        receiver.admitLocal({ kind: "notable-places-build" }, { trigger }),
      );
      for (;;) {
        const status = await receiver.inspect(admitted.id);
        if (!status) throw Error("Notable build observation remains unknown");
        if (isDataExecutionTerminal(status)) {
          if (status.status !== "succeeded") throw Error("Notable build did not complete");
          return;
        }
        if (Date.now() >= admitted.deadlineAt)
          throw Error("Notable build observation remains pending");
        await waitForDataStatus(250);
      }
    },
  });
  void notablePlacesSchedule.buildIfMissingOrOutdated();
  void rebuildOutdatedSearchIndex(admitInTurn);
  if ((process.env.OVERTURE_ENABLED || "").trim().toLowerCase() === "true") {
    void cronHandles.runOvertureStartupNow();
  }
}

/**
 * Readers ignore an OSM search index that another builder version wrote, so
 * rebuild it for its region; the previous snapshot stays until the new one
 * is published.
 */
async function rebuildOutdatedSearchIndex(admitInTurn: CronHandles["admitInTurn"]): Promise<void> {
  try {
    // Checked on every attempt: the job this run waited for may have rebuilt it.
    const rebuild = await admitInTurn("search-index-build", async () => {
      const region = await outdatedSearchIndexRegion(sql);
      if (!region) return null;
      if (!executionReceiver) throw Error("Durable data receiver is unavailable");
      const admitted = await executionReceiver.admitLocal(
        { kind: "search-index-build", region },
        { trigger: "bootstrap" },
      );
      return { region, jobId: admitted.id };
    });
    if (rebuild) app.log.info(rebuild, "search-index: rebuilding an outdated layout");
  } catch (err) {
    if (err instanceof ScheduledJobDeferred) return app.log.info(err.message);
    app.log.warn({ err: (err as Error).message }, "search-index: outdated layout rebuild failed");
  }
}

void start().catch(async (err) => {
  if (shuttingDown) return;
  readiness.markFailed();
  app.log.error({ err, readiness: readiness.snapshot() }, "data-manager startup failed");
  cronHandles?.stop();
  await app.close().catch(() => {});
  process.exit(1);
});

// Graceful shutdown: stop new cron fires, wait for any in-flight sync
// (bounded), then exit. Production-side this gives operators a clean SIGTERM
// path during `docker compose restart data-manager`; without it, a bounce
// during a multi-hour sync would truncate the catalog write.
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // Synchronous stderr write first: pino may not flush if the process is killed
  // mid-shutdown, and we want the signal recorded no matter what.
  process.stderr.write(`data-manager: shutdown signal=${signal}\n`);
  app.log.info({ signal }, "data-manager: shutdown requested");
  cronHandles?.stop();
  notablePlacesSchedule?.stop();
  await stopControlPrune?.();
  await offlinePackages.close();
  await executionRuntime.close();
  await cronHandles?.trafficLive.closeWriter();
  const result = await awaitInflightSync(singleFlight, 30_000);
  if (result === "timeout") {
    app.log.warn("data-manager: in-flight Transitous sync did not finish within 30s; forcing exit");
  }
  try {
    await app.close();
  } catch (err) {
    app.log.warn({ err }, "data-manager: fastify close threw");
  }
  await processLock.close();
  process.exit(0);
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    void shutdown(sig);
  });
}

const onFatal = createFatalProcessHandler({
  fatal: (fields, message) => {
    process.stderr.write("data-manager: fatal uncaught error, exiting\n");
    rootLogger.fatal(fields, message);
  },
  exit: (code) => process.exit(code),
});
process.on("uncaughtException", onFatal);
process.on("unhandledRejection", onFatal);
