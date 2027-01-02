import { installScopedRequestGuard } from "@openmapx/core/http/fetchJson";
import { providerHostname } from "@openmapx/core/utils/platform-endpoints";
import { currentIntegrationScope } from "./integration-scope";
import "@openmapx/core/undici-fetch";
import { existsSync } from "node:fs";
import { join } from "node:path";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import { installPhotoProjection } from "@integrations/photos/media";
import { installMangrovePreview } from "@integrations/reviews-mangrove/media";
import { assertNoPendingRestoreReplay, RestoreReplayPendingError } from "@openmapx/core/jobs";
import { envInt, envString } from "@openmapx/core/server-env";
import { integrationIncompatibility } from "@openmapx/extension-contracts/platform";
import { registerBuiltinIdSchemeViews } from "@openmapx/place-ids";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { startAccountMailWorker } from "./account/account-mail-outbox";
import { resolveClearedDeletionBlocks } from "./account/extension-deletion-block";
import { auth } from "./auth";
import { apiRunsBackgroundWork } from "./background-work";
import { db, openMigrationSession, sql } from "./db/index";
import { type MigrationRun, startMigrations } from "./db/migration-runner";
import {
  type EventLoopWatchdog,
  eventLoopWatchdogThresholdMs,
  startEventLoopWatchdog,
  startupEventLoopWatchdogThresholdMs,
} from "./event-loop-watchdog";
import { cancelRunningExtensionMigrations } from "./extension-migrations";
import {
  getAllIntegrations,
  initIntegrations,
  recoverInterruptedIntegrationTasks,
  reloadIntegrations,
  setCompatibilityResolver,
  setDisallowedIntegrationResolver,
  setDisallowedSourceResolver,
  setHeldBackExtensionResolver,
  setInstalledIntegrationResolver,
  setIntegrationSourcesChangedHook,
  setRoadConditionsPolicyResolver,
  shutdownIntegrations,
  startAttributionLicenseWatch,
  startIntegrationHealthRefresh,
  stopIntegrationHealthRefresh,
  stopIntegrationTasks,
} from "./integration-host";
import { setIntegrationRouteRateLimits } from "./integration-routes";
import { runPrivacyDatabaseCleanup } from "./privacy/cleanup.js";
import { schedulePrivacyDeadlineReminders } from "./privacy/deadline-reminders.js";
import { janitorEncryptedSourceSpools } from "./privacy/encrypted-source-spool.js";
import { syncAndRunPendingErasures } from "./privacy/extension-subject-data.js";
import { createPrivacyNotificationWorker } from "./privacy/notifications.js";
import { createPrivacyOperationsMonitor } from "./privacy/operations-monitor.js";
import { processLogger } from "./process-logger";
import { openRedisClient, redis } from "./redis";
import { controlRedis } from "./redis-control";
import {
  cameraMediaSourcesOf,
  mangrovePreview,
  projectPhoto,
  setCameraMediaSources,
  setGatedImageSourceResolver,
} from "./routes/image-hosts";
import { registerCoreRoutes } from "./routes/index";
import {
  apiRuntimeDirectory,
  beginBoot,
  bootMarkerDirectory,
  initSafeMode,
  markCleanStop,
  onInstalledCodeStart,
  syncSafeModeAttention,
} from "./safe-mode";
import {
  controlledRequestLoggingOptions,
  corsOptions,
  makeMobileProtocolHook,
  makeRateLimitTierHook,
  makeSecurityResponseHeaderHook,
  makeStatusAwareRateLimit,
  makeTimelineAwareRateLimit,
  registerBodyReadDeadline,
  registerControlledRequestLogging,
  shutdownServer,
  trustProxyConfig,
  uniformErrorHandler,
} from "./server-wiring";
import {
  DATA_MANAGER_JOB_RETENTION_DAYS,
  pruneAppLogs,
  pruneAuditLog,
  pruneCompletedJobs,
  pruneDataManagerJobs,
  pruneExpiredVerifications,
} from "./services/activity-retention";
import { handleDataOperationJob } from "./services/admin-job-handlers";
import { validateAdminOperationCatalog } from "./services/admin-operation-catalog";
import { installedIntegrationTrust, readLoadableIntegrations } from "./services/agent-integrations";
import { registerAttentionNotifications } from "./services/attention-notifications";
import { pruneAttentionState } from "./services/attention-observations";
import { observeBackupSchedule } from "./services/backup-schedule-observation";
import { readBackupSettings } from "./services/backup-status";
import { handleBackupCopyJob } from "./services/backup-targets/copy";
import { registerBackupsTargetRetention } from "./services/backup-targets/retention";
import { registerBackupsTick } from "./services/backups-tick";
import { cacheInvalidation } from "./services/cache-invalidation";
import { watchWithdrawals } from "./services/conditions-administration/withdrawals";
import {
  startMigrationStagePruning,
  stopMigrationStagePruning,
} from "./services/configuration-migration/staging";
import {
  bindProviderAccess,
  filterGatedSources,
  getGatedIntegrationIds,
  getGatedSourceIdsSync,
  getProviderSourceExclusions,
  getRoadConditionsPolicySnapshot,
  invalidateDataUsePolicy,
  refreshDataUsePolicy,
  startDataUsePolicyRefresh,
  stopDataUsePolicyRefresh,
} from "./services/data-use-policy";
import { pruneDeclaredRetention } from "./services/declared-retention";
import { compactErasureJournalToBackupRetention } from "./services/erasure-journal-retention";
import {
  heldBackIncompatibility,
  startExtensionReconciliation,
  stopExtensionReconciliation,
} from "./services/extension-compatibility";
import {
  canLoadHostExtension,
  hostDecision,
  reportMissingExtensionParents,
} from "./services/extension-host-decision";
import {
  enforceRevocations,
  registerExtensionRevocationCheck,
} from "./services/extension-revocation-check";
import { heldBackIntegrations } from "./services/extension-state";
import { pruneOldRecords } from "./services/health-history";
import { setRemoteOwnerResolver } from "./services/installed-remote";
import { pruneIntegrationTaskRuns } from "./services/integration-task-runs";
import {
  startAdminJobReconciliation,
  stopAdminJobReconciliation,
} from "./services/job-reconciliation";
import { jobRunner } from "./services/job-runner";
import { MobileAuthHandoffService } from "./services/mobileAuthHandoff";
import { registerOperationsSweep } from "./services/operations-sweep";
import {
  COVERAGE_REFRESH_MS,
  loadOsmQuerySettings,
  refreshOsmQueryEngineCoverage,
} from "./services/osm-query-engine-state";
import { installOsmQueryFallbackReporter } from "./services/osm-query-fallback";
import { enterProviderRequest, inProviderRequest, policyChanged } from "./services/provider-access";
import { retentionDays } from "./services/retention-settings";
import { startPeriodicTasks, stopPeriodicTasks } from "./services/scheduler";
import { refreshSearchReadiness } from "./services/search-readiness";
import { initServiceRegistryAtBoot } from "./services/service-registry";
import { assertSettingsEnvironment, invalidStoredSettings } from "./services/settings";
import { handleSystemDiagnosticsJob } from "./services/system-maintenance";
import { registerUpdateCheck } from "./services/update-check";
import { readJournalKey } from "./services/user-erasure.js";
import { applyRequiredMigrations } from "./startup-migrations";
import { configuredTrustedWebOrigins, makeCsrfGuardHook } from "./utils/csrf";
import { invalidateMapSettings } from "./utils/map-settings";
import {
  authLimit,
  contributionApiLimit,
  enrollmentApiLimit,
  expensivePublicApiLimit,
  integrationIngressApiLimit,
  publicApiLimit,
  routingApiLimit,
  statusPublicApiLimit,
  stopRateLimiterSweeps,
  tilePublicApiLimit,
  typeaheadApiLimit,
  unmatchedRouteLimit,
} from "./utils/rate-limit";
import { registerResponseCompression } from "./utils/response-compression";

/** How the process entry point reaches a migration that is still running. */
export interface AppStartupControl {
  migrationStarted(run: MigrationRun): void;
  stopRequested(): boolean;
}

/**
 * Open event streams never end on their own, so shutdown cuts the connections
 * still open after this long. With the cancelled migration before them (at
 * most 5 seconds), the installed integrations' shutdown budget after them
 * (5 seconds) and the end of the database pools (2 seconds), a stop takes at
 * most 19 seconds plus whatever built-in shutdown handlers take, inside the
 * 20-second stop grace period of `services/api/service.json`.
 */
const SHUTDOWN_GRACE_MS = 5_000;
const SHUTDOWN_FORCE_MS = 2_000;

export interface CreateAppOptions {
  /** Shared with the entry point's fatal handlers, which must exist before startup begins. */
  logger?: FastifyBaseLogger;
  startup?: AppStartupControl;
}

export interface App {
  server: FastifyInstance;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Builds the complete application: schema, security hooks, routes, integrations
 * and job handlers. Listening, workers and timers belong to `start()`, with these
 * exceptions. Cache invalidation starts here because integrations need it before
 * they load; with Redis configured it holds a subscriber and a heartbeat until
 * `stop()`. Importing this module builds the auth singleton, whose OAuth plugin
 * requests OpenStreetMap's discovery document straight away. And integrations
 * run their `setup()` here, so any requests or timers they begin at setup start
 * too; `stop()` releases those timers through their shutdown handlers.
 */
export async function createApp(options: CreateAppOptions = {}): Promise<App> {
  // An invalid setting in the environment refuses the start, naming the variables.
  assertSettingsEnvironment();
  // Read once: a serve-only process never claims queued jobs, so the process
  // that runs the background work picks up what its requests enqueue.
  const background = apiRunsBackgroundWork();
  if (!background) jobRunner.stopPumping();
  const loggerInstance = options.logger ?? processLogger;
  const server = Fastify({
    ...controlledRequestLoggingOptions(loggerInstance),
    trustProxy: trustProxyConfig(),
    routerOptions: {
      // DB HAFAS trip IDs can be ~300 chars when URL-encoded (default is 100)
      maxParamLength: 500,
    },
    // Anything larger declares its own limit on the route (the saved import and
    // the review image upload do), so a route that never asked cannot be handed
    // a large body.
    bodyLimit: 1024 * 1024,
  });

  registerControlledRequestLogging(server);
  // Registered before every other request hook so a request that is rejected
  // early is still held to the deadline.
  registerBodyReadDeadline(server, { ms: 60_000 });

  server.setErrorHandler(uniformErrorHandler);

  // Run database migrations on startup (idempotent: skips already-applied migrations).
  // A restored database whose erasures were not replayed would serve deleted
  // accounts. Until `backup replay-erasures` ran, the API refuses before it
  // migrates or binds a socket, and the one-off migration in `migrate.ts`
  // refuses with the same message.
  const migrationsDir = join(import.meta.dirname ?? ".", "db", "migrations");
  try {
    const migrationStartedAt = Date.now();
    let applied: string[] = [];
    await applyRequiredMigrations({
      migrationsDirectory: migrationsDir,
      directoryExists: existsSync,
      assertNoPendingRestoreReplay: () => assertNoPendingRestoreReplay(sql),
      migrate: async () => {
        const migrationRun = startMigrations({
          session: openMigrationSession(),
          control: sql,
          migrationsFolder: migrationsDir,
          log: server.log,
        });
        options.startup?.migrationStarted(migrationRun);
        applied = await migrationRun.done;
      },
    });
    server.log.info(
      { migrations: applied, durationMs: Date.now() - migrationStartedAt },
      "Database migrations applied",
    );
  } catch (err) {
    if (options.startup?.stopRequested()) {
      server.log.warn(
        "Database migration stopped before it finished; it rolled back and runs again on the next start",
      );
      // The stop handler exits the process once the migration has rolled back.
      await new Promise<never>(() => {});
    }
    // Never bind a socket against an unknown schema. A failed deployment must be
    // visible to the orchestrator as a stopped container, not as a healthy API
    // that turns schema mismatches into request-time errors or partial writes.
    server.log.fatal(
      err,
      err instanceof RestoreReplayPendingError
        ? "Refusing to start"
        : "Required database migration failed; refusing to start",
    );
    throw err;
  }

  // Before anything reads the cache or counts against a shared limit: the first
  // command of an unopened store would fail, and with it somebody's request.
  await Promise.all(
    Object.entries({ cache: redis, coordination: controlRedis }).map(
      ([store, client]) =>
        client &&
        openRedisClient(client, (err) =>
          server.log.warn(
            { err, store },
            "Valkey store unavailable at startup; reconnecting in the background",
          ),
        ),
    ),
  );

  if (!background)
    server.log.info(
      "OPENMAPX_API_SERVE_ONLY=1: this process serves requests only; another API process runs the background work",
    );

  // Diagnostics must not prevent startup. Discovery verifies each owner
  // independently, even if an unsafe store prevented a complete inventory.
  await reportMissingExtensionParents().catch((err) =>
    server.log.warn(err, "Could not check installed extensions for missing host records"),
  );

  const trustedWebOrigins = configuredTrustedWebOrigins();

  await server.register(helmet);
  await server.register(cors, corsOptions(trustedWebOrigins));
  // JSON responses only; registered before any route so every core and
  // integration route is covered.
  await registerResponseCompression(server);

  server.addHook("onRequest", makeSecurityResponseHeaderHook());
  server.addHook("onRequest", makeMobileProtocolHook());
  server.addHook("onRequest", makeCsrfGuardHook(trustedWebOrigins));
  const rateLimitTiers = {
    auth: authLimit.preHandler(),
    tile: tilePublicApiLimit.preHandler(),
    expensive: makeTimelineAwareRateLimit(expensivePublicApiLimit),
    routing: routingApiLimit.preHandler(),
    typeahead: typeaheadApiLimit.preHandler(),
    contribution: contributionApiLimit.preHandler(),
    enrollment: enrollmentApiLimit.preHandler(),
    integrationIngress: integrationIngressApiLimit.preHandler(),
    status: makeStatusAwareRateLimit(statusPublicApiLimit),
    public: makeTimelineAwareRateLimit(publicApiLimit),
    unmatched: unmatchedRouteLimit.preHandler(),
  };
  setIntegrationRouteRateLimits(rateLimitTiers);
  server.addHook("onRequest", makeRateLimitTierHook(rateLimitTiers));

  // Data-use policy: strip results sourced solely from policy-gated sources
  // (non-commercial / grey-area) out of API responses. Admin + the integration
  // registry/metadata endpoints are excluded so they keep listing every source
  // for management and legal disclosure.
  // Callback style (4 params incl. `done`) on purpose: with `done` invoked
  // synchronously, Fastify never yields to the event loop mid-serialization, so a
  // handler that sends then returns undefined can't race a second send. (An async
  // hook (or even a 3-arg hook that returns the payload, which Fastify still
  // awaits by arity) reopens that window and crashes the process.) Reading the
  // gated set from the eagerly-warmed cache keeps every branch synchronous; the
  // set is kept fresh by startDataUsePolicyRefresh() + invalidation.
  server.addHook("preSerialization", (request, _reply, payload, done) => {
    const path = request.url.replace(/\?.*/s, "");
    if (
      path.startsWith("/api/admin") ||
      path.startsWith("/admin") ||
      path === "/api/integrations" ||
      path === "/api/integrations/health"
    ) {
      return done(null, payload);
    }
    if (!payload || typeof payload !== "object") return done(null, payload);
    if (policyChanged() && _reply.statusCode < 400) {
      _reply.code(503).header("Cache-Control", "no-store");
      return done(null, { error: "Provider settings changed. Retry the request." });
    }
    const gated = getGatedSourceIdsSync();
    if (gated.size === 0) return done(null, payload);
    done(null, filterGatedSources(payload, gated));
  });

  // Let orchestrators (e.g. the weather chain) see the policy-gated source set so
  // they can skip a gated provider and fall back to the next instead of returning
  // data the response filter would only have to strip. The integration-keyed
  // variant serves transit / knowledge, whose items aren't tagged with a `source`.
  installPhotoProjection(projectPhoto);
  installMangrovePreview(mangrovePreview);
  // A serve-only replica can miss a notification, or run without Redis.
  // Compare committed row identities, without reading any credential values.
  // A save during reload is observed again on the next policy read.
  const registryVersion = async () => {
    const rows = await sql`
      select integration_id, 'config' as kind, '' as key, xmin::text as version from integration_config
      union all select integration_id, 'secret', key, xmin::text from integration_secret
      union all select integration_id, 'binding', '', version::text from integration_binding_revision
      order by 1, 2, 3`;
    return JSON.stringify(rows);
  };
  let loadedVersion: string | undefined;
  let replicaReload: Promise<void> | undefined;
  const unbindProviderAccess = bindProviderAccess(
    background
      ? undefined
      : async () => {
          if (loadedVersion === undefined || replicaReload) return false;
          const version = await registryVersion();
          if (version === loadedVersion) return true;
          // Do not await setup inside its own policy check. Admission stays closed
          // until a complete generation has replaced the old one.
          replicaReload = reloadIntegrations()
            .then(() => {
              loadedVersion = version;
            })
            .catch(() => {
              server.log.warn("Could not reload changed integration settings on this replica");
            })
            .finally(() => {
              replicaReload = undefined;
            });
          return false;
        },
  );
  const unbindGuard = installScopedRequestGuard((url, method, purpose) => {
    const scope = currentIntegrationScope();
    if (!scope) return undefined;
    const hostname = providerHostname(url);
    // Metered products may only travel via the host HTTP client.
    return (
      !scope.revoked &&
      !["transitous.org", "overpass.ch", "maptiler.com"].some(
        (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
      ) &&
      scope.allowRequest?.(url, method, purpose) === true
    );
  }, refreshDataUsePolicy);
  server.addHook("onClose", async () => unbindGuard());
  let firstSubscription = true;
  const unsubscribePolicy = cacheInvalidation.subscribe("provider-policy:", () => {
    if (firstSubscription) {
      firstSubscription = false;
      return;
    }
    invalidateDataUsePolicy();
    invalidateMapSettings();
    void Promise.all([refreshDataUsePolicy(), loadOsmQuerySettings()]).catch(() =>
      server.log.warn("Provider settings refresh failed"),
    );
  });
  server.addHook("onClose", async () => unsubscribePolicy());
  server.addHook("onClose", async () => unbindProviderAccess());
  server.addHook("onRequest", (request, _reply, done) => {
    if (
      !/^\/api\/(integrations\/|places|traffic|image-proxy|street-level-imagery|elevation|isochrone|winter-sports|neighborhoods|capabilities)/.test(
        request.routeOptions.url ?? request.url,
      )
    )
      return done();
    const search =
      /^\/api\/(?:capabilities|integrations\/(?:geocoding|search-suggestions)(?:\/|\?|$))/.test(
        request.url,
      );
    void Promise.all([refreshDataUsePolicy(), search && refreshSearchReadiness()]).then(
      () => enterProviderRequest(done),
      done,
    );
  });
  // A missed notification during an upstream wait must not release an old
  // answer. Check before the first byte, including streams and cache hits.
  server.addHook("onSend", (_request, reply, payload, done) => {
    if (!inProviderRequest() || reply.statusCode >= 400) return done(null, payload);
    void refreshDataUsePolicy().then(() => {
      if (!policyChanged()) return done(null, payload);
      if (
        payload &&
        typeof payload === "object" &&
        "destroy" in payload &&
        typeof payload.destroy === "function"
      )
        payload.destroy();
      for (const header of [
        "content-length",
        "content-encoding",
        "content-range",
        "etag",
        "last-modified",
        "location",
      ])
        reply.removeHeader(header);
      reply.code(503).type("application/json").header("Cache-Control", "no-store");
      done(null, JSON.stringify({ error: "Provider settings changed. Retry the request." }));
    }, done);
  });
  setDisallowedSourceResolver(getProviderSourceExclusions);
  setRoadConditionsPolicyResolver(() => getRoadConditionsPolicySnapshot(true));
  setDisallowedIntegrationResolver(getGatedIntegrationIds);
  // The image proxy refuses a camera host whose only declaring sources the
  // policy disallows. It reads the last refreshed set on every request, so a
  // policy change reaches it with the same refresh as the response filter.
  setGatedImageSourceResolver(getGatedSourceIdsSync);
  // Apply the current policy synchronously at publication, then reread settings.
  setIntegrationSourcesChangedHook(() => {
    // The image proxy admits a camera host only while a live source declares it.
    setCameraMediaSources(cameraMediaSourcesOf(getAllIntegrations()));
    invalidateDataUsePolicy();
    void refreshDataUsePolicy().catch((err) => {
      server.log.warn(err, "Data-use policy refresh after an integration source change failed");
    });
  });

  // Every route that isn't contributed by an integration, in one place. See
  // `routes/index.ts`. The OpenAPI generator mounts this same function on a bare
  // Fastify instance, so a core route registered anywhere else would be missing
  // from the committed `openapi.json`.
  let privacyCleanupProbe = { healthy: false, checkedAt: new Date(0).toISOString() };
  const privacyNotificationWorker = createPrivacyNotificationWorker({ database: db });
  const privacyOperationsMonitor = createPrivacyOperationsMonitor({
    database: db,
    cleanupHealthy: () => privacyCleanupProbe,
    notificationHealthy: () => {
      const notification = privacyNotificationWorker.health();
      if (!notification.lastRunAt) return { healthy: false, checkedAt: new Date(0).toISOString() };
      return { healthy: notification.healthy, checkedAt: notification.lastRunAt };
    },
    intervalMs: envInt("PRIVACY_MONITOR_INTERVAL_MS", 60_000),
  });

  await registerCoreRoutes(server, {
    authHandler: auth.handler,
    authUiOrigin: trustedWebOrigins[0],
  });

  const handoffs = new MobileAuthHandoffService();
  const runPrivacyRetention = () => {
    void Promise.all([
      runPrivacyDatabaseCleanup({ database: db }),
      janitorEncryptedSourceSpools(),
      handoffs.scrubExpired(Date.now()),
    ])
      .then(() => {
        privacyCleanupProbe = { healthy: true, checkedAt: new Date().toISOString() };
      })
      .catch(() => {
        privacyCleanupProbe = { healthy: false, checkedAt: new Date().toISOString() };
        server.log.warn("Privacy retention cleanup failed");
      });
  };

  const privacyReminderIntervalMs = envInt("PRIVACY_DEADLINE_REMINDER_INTERVAL_MS", 5 * 60_000);
  if (privacyReminderIntervalMs < 60_000 || privacyReminderIntervalMs > 3_600_000)
    throw new Error("invalid privacy deadline reminder interval");
  const runPrivacyDeadlineReminders = () => {
    void schedulePrivacyDeadlineReminders({ database: db }).catch((err) =>
      server.log.warn(err, "Privacy deadline reminder scheduling failed"),
    );
  };

  // Service registry: load service manifests from services/ directory
  // Must run before initIntegrations so requires: blocks can be resolved
  installOsmQueryFallbackReporter(server.log);
  await initServiceRegistryAtBoot(server.log);

  // Integration framework
  // Built-ins load from the immutable API image. The API reads installed
  // integrations and their digests from separate read-only mounts. Changing
  // the integration path cannot change which files the host recorded.
  const runtimeRootDir = join(import.meta.dirname ?? ".", "..", "..", "..");
  const integrationsDir = join(runtimeRootDir, "integrations");
  // The container always names its mount; an API run from the host checkout
  // reads the host's integration store there directly.
  const customIntegrationsDir =
    process.env.OPENMAPX_CUSTOM_INTEGRATIONS_DIR?.trim() ||
    join(runtimeRootDir, "infra", "docker", "state", "host", "custom-integrations");
  // Which installed integrations this release leaves out: those of a disabled
  // extension, those whose declared protocols it cannot run, and those of an
  // enabled extension the compatibility check found it cannot run.
  setHeldBackExtensionResolver(heldBackIntegrations);
  setCompatibilityResolver(
    (manifest) => integrationIncompatibility(manifest) ?? heldBackIncompatibility(manifest.id),
  );
  const installedTrust = installedIntegrationTrust(
    process.env,
    join(runtimeRootDir, "infra", "docker"),
  );
  if (installedTrust.kind === "checkout")
    server.log.warn(
      "Installed integrations are loaded from the checkout as they are, without the operations agent's records",
    );
  setRemoteOwnerResolver((extensionId, integrationId) => {
    try {
      const { next } = hostDecision(extensionId);
      if (next.state !== "enabled" || !Object.hasOwn(next.integrations, integrationId)) return null;
      return { version: next.manifest.version, revision: next.transactionId };
    } catch {
      return null;
    }
  });
  setInstalledIntegrationResolver(
    () => readLoadableIntegrations(installedTrust),
    canLoadHostExtension,
  );
  // Register core-owned id-scheme views (OSM, Wikidata, social platforms,
  // internal handles). Integrations can re-register their own schemes in
  // their setup functions: registration is idempotent.
  registerBuiltinIdSchemeViews();

  await cacheInvalidation.start();
  // Runs a previous process left behind block their tasks until they are
  // closed, so this happens before the first generation starts its tasks. A
  // serve-only process runs no tasks, and the runs it would close may belong
  // to the process that does.
  if (background) {
    try {
      const interrupted = await recoverInterruptedIntegrationTasks();
      if (interrupted > 0)
        server.log.warn(
          { interrupted },
          "Marked scheduled task runs of the previous process failed",
        );
    } catch (err) {
      server.log.error(err, "Could not close the scheduled task runs of the previous process");
    }
  }
  // Decides from how the previous processes ended whether this one starts in
  // automatic safe mode, so it comes before safe mode is read.
  const runtimeDir = apiRuntimeDirectory();
  const boot = beginBoot(runtimeDir, new Date());
  if (boot.enterSafeMode)
    server.log.error(
      { integrationId: boot.integrationId },
      "The API stopped three times within ten minutes while installed code ran; starting in automatic safe mode",
    );
  // Read safe mode before any integration loads. It holds for this API process.
  const safeMode = initSafeMode(process.env, runtimeDir);
  if (safeMode.active)
    server.log.warn(
      { reason: safeMode.reason, integrationId: safeMode.integrationId },
      "Safe mode is on: no installed extension is loaded",
    );
  // From just before the first installed import until the API listens, an
  // installed integration that freezes the start is killed, recorded and
  // counted, with the longer start-up threshold. A start without installed
  // code, or in safe mode, is not watched before it listens.
  const watchdogThresholdMs = eventLoopWatchdogThresholdMs();
  let eventLoopWatchdog: EventLoopWatchdog | null = null;
  onInstalledCodeStart(() => {
    const startupMs = startupEventLoopWatchdogThresholdMs(watchdogThresholdMs);
    if (startupMs !== null)
      eventLoopWatchdog ??= startEventLoopWatchdog({
        thresholdMs: startupMs,
        runtimeDir: bootMarkerDirectory(),
        log: server.log,
      });
  });
  const startingVersion = background ? undefined : await registryVersion();
  await initIntegrations(server, [
    { directory: integrationsDir, isBuiltIn: true },
    { directory: customIntegrationsDir, isBuiltIn: false },
  ]);
  loadedVersion = startingVersion;
  // After the load, so the item can name the integration automatic safe mode blames.
  await syncSafeModeAttention();
  // Runtime integrations supplied their first sources during setup, before
  // they were live, so the sources-changed hook has not run for them yet.
  setCameraMediaSources(cameraMediaSourcesOf(getAllIntegrations()));

  // Prune old health history records daily
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  // The environment was checked above. An invalid stored value does not stop
  // the API, so the administration stays reachable to replace it; its readers
  // refuse it until then.
  const invalidSettings = await invalidStoredSettings();
  if (invalidSettings.size > 0)
    server.log.warn(
      { settings: [...invalidSettings] },
      "Stored settings hold values they do not accept; save valid values in the administration",
    );
  // Retention periods are settings an administrator can change at runtime, so
  // each run reads them.
  const runRetention = () => {
    void retentionDays("auditLog")
      .then(pruneAuditLog)
      .catch((err) => server.log.warn(err, "Audit log prune failed"));
    void retentionDays("adminJob")
      .then(pruneCompletedJobs)
      .catch((err) => server.log.warn(err, "Admin job prune failed"));
    void pruneDataManagerJobs(DATA_MANAGER_JOB_RETENTION_DAYS).catch((err) =>
      server.log.warn(err, "Data-manager job prune failed"),
    );
    void pruneIntegrationTaskRuns().catch((err) =>
      server.log.warn(err, "Scheduled task run prune failed"),
    );
    void pruneOldRecords(30).catch((err) => server.log.warn(err, "Health history prune failed"));
    // Picks up deletions whose own run left work behind, and those made
    // without the API's delete hook. The sync first makes up for one that
    // failed when the integrations went live.
    void syncAndRunPendingErasures().catch((err) =>
      server.log.warn(err, "Processing pending erasures failed"),
    );
    void resolveClearedDeletionBlocks().catch((err) =>
      server.log.warn(err, "Checking blocked account deletions failed"),
    );
    void retentionDays("serverLog")
      .then(pruneAppLogs)
      .catch((err) => server.log.warn(err, "Application log prune failed"));
    void pruneExpiredVerifications().catch((err) =>
      server.log.warn(err, "Expired verification prune failed"),
    );
    void pruneDeclaredRetention().catch((err) =>
      server.log.warn(err, "Declared retention prune failed"),
    );
    void pruneAttentionState(new Date()).catch((err) =>
      server.log.warn(err, "Attention state prune failed"),
    );
    const erasureJournalPath = process.env.ERASURE_JOURNAL_PATH?.trim();
    if (erasureJournalPath)
      void compactErasureJournalToBackupRetention({
        path: erasureJournalPath,
        readKey: () => readJournalKey(),
      }).catch((err) => server.log.warn(err, "Erasure journal compaction failed"));
  };

  // Register job handlers
  validateAdminOperationCatalog();
  jobRunner.register("data.operation.run", handleDataOperationJob);
  jobRunner.register("backup.copy.run", handleBackupCopyJob);

  jobRunner.register("system.diagnostics.collect", handleSystemDiagnosticsJob);

  jobRunner.register("integration.reload", async (ctx) => {
    if (ctx.payload.hostTransactionId !== undefined) {
      const { reloadHostExtension } = await import("./services/extension-host-reconcile");
      return reloadHostExtension(ctx);
    }
    await ctx.log("Reloading all integrations...");
    const result = await reloadIntegrations();
    await ctx.log(`Reload complete. Reloaded: ${result.reloaded}, Enabled: ${result.enabled}`);
    return result as Record<string, unknown>;
  });

  // Sanity check: ensure integrations were discovered
  const loadedCount = getAllIntegrations().length;
  if (loadedCount === 0) {
    server.log.error(
      `No integrations loaded! Expected integrations at ${integrationsDir}. ` +
        "Check that the integrations/ directory exists and contains valid manifests.",
    );
    if (process.env.NODE_ENV === "production") {
      throw new Error("No integrations loaded");
    }
  }
  server.log.info(`Loaded ${loadedCount} integrations`);

  let stopAccountMailWorker: (() => Promise<void>) | undefined;
  server.addHook("onClose", stopAdminJobReconciliation);
  server.addHook("onClose", async () => jobRunner.stopPumping());
  server.addHook("onClose", async () => stopRateLimiterSweeps());
  server.addHook("onClose", async () => {
    await stopAccountMailWorker?.();
  });

  const intervals: ReturnType<typeof setInterval>[] = [];
  let stopWatchingWithdrawals: (() => void) | undefined;

  /** Cleanup, privacy and mail loops; only the process that runs the background work starts them. */
  async function startBackgroundLoops(): Promise<void> {
    // A crashed collector loses its ephemeral key; remove its owned ciphertext
    // spools as well. Active or ambiguous directories are never removed.
    await janitorEncryptedSourceSpools();

    startMigrationStagePruning();
    runPrivacyRetention();
    privacyNotificationWorker.start();
    privacyOperationsMonitor.start();

    runPrivacyDeadlineReminders();
    const privacyReminderTimer = setInterval(
      runPrivacyDeadlineReminders,
      privacyReminderIntervalMs,
    );
    privacyReminderTimer.unref?.();
    intervals.push(privacyReminderTimer);

    // Record a host change before the first status request, even with the agent offline.
    // The backup tick retries if the observation could not be written at startup.
    await readBackupSettings()
      .then(({ scheduleEnabled }) => observeBackupSchedule(scheduleEnabled, new Date()))
      .catch((err) => server.log.warn(err, "Could not record backup schedule state"));

    runRetention();
    intervals.push(setInterval(runRetention, ONE_DAY_MS));
    // The handoff retention window is two hours, even when nobody signs in.
    intervals.push(setInterval(runPrivacyRetention, 60 * 60_000).unref());
    stopAccountMailWorker = startAccountMailWorker();
    stopWatchingWithdrawals = watchWithdrawals((err) =>
      server.log.warn(err, "Could not read whether conditions data was withdrawn"),
    );
  }

  async function start(): Promise<void> {
    if (background) await startBackgroundLoops();

    // Serving reads what these keep in memory, so every process runs them.
    startAttributionLicenseWatch();
    startIntegrationHealthRefresh();

    // Which areas the self-hosted OSM query engines' extract covers. A
    // relinked extract is picked up at the next read.
    const refreshOsmCoverage = () =>
      void refreshOsmQueryEngineCoverage(server.log).catch((err) =>
        server.log.warn(err, "OSM extract coverage refresh failed"),
      );
    refreshOsmCoverage();
    intervals.push(setInterval(refreshOsmCoverage, COVERAGE_REFRESH_MS).unref());

    // Warm the data-use-policy cache now that integrations are loaded, so the
    // synchronous preSerialization hook has the gated set ready before the first
    // request, and start the background refresh.
    await startDataUsePolicyRefresh();

    const port = envInt("PORT", 3000);
    const host = envString("HOST", "0.0.0.0");

    try {
      await server.listen({ port, host });
    } catch (err) {
      server.log.error(err);
      throw err;
    }
    // The API serves: from here the run-time threshold applies.
    if (watchdogThresholdMs !== null) {
      if (eventLoopWatchdog) eventLoopWatchdog.setThreshold(watchdogThresholdMs);
      else
        eventLoopWatchdog = startEventLoopWatchdog({
          thresholdMs: watchdogThresholdMs,
          runtimeDir: bootMarkerDirectory(),
          log: server.log,
        });
    }

    if (!background) {
      // It loads integrations too, so it holds back the code of extensions
      // this release cannot run; the normal process writes the attention items.
      startExtensionReconciliation({ attention: false });
      return;
    }
    // Only complete a checkpointed self-update after the replacement API is
    // genuinely listening, migrations succeeded, and Docker confirms that this
    // process is running the exact image pulled by the update job.
    await jobRunner.initialize();
    startAdminJobReconciliation();
    if (stopping) return;
    registerExtensionRevocationCheck();
    registerUpdateCheck();
    registerBackupsTick();
    registerBackupsTargetRetention();
    registerOperationsSweep();
    registerAttentionNotifications();
    startPeriodicTasks();
    // The code of extensions this release cannot run is left out once no
    // system update is active. An update completes through the job observation
    // pass started above, so right after an upgrade that is the run five
    // minutes later.
    startExtensionReconciliation();
    // The stored copy of the revocation feed, applied once at start: a restart
    // makes no request.
    void enforceRevocations({ maxAgeMs: Number.POSITIVE_INFINITY }).catch((err) =>
      server.log.warn(err, "The stored revocation feed could not be applied"),
    );
  }

  let stopping: Promise<void> | undefined;

  function stop(): Promise<void> {
    // Before anything else: a stop that Docker cuts short with a kill still
    // counts as clean, not as a crash of installed code.
    markCleanStop();
    // A shutdown that blocks the loop must not end in a kill counted as a crash.
    onInstalledCodeStart(null);
    eventLoopWatchdog?.stop();
    eventLoopWatchdog = null;
    stopping ??= (async () => {
      stopPeriodicTasks();
      privacyOperationsMonitor.stop();
      privacyNotificationWorker.stop();
      for (const interval of intervals) clearInterval(interval);
      stopWatchingWithdrawals?.();
      stopExtensionReconciliation();
      stopMigrationStagePruning();
      stopIntegrationHealthRefresh();
      stopDataUsePolicyRefresh();
      // Returns at once; a handler still running ends with the process.
      stopIntegrationTasks();
      // A reload may be migrating an integration while the API serves; left
      // running, its statement would outlive the process and hold the lock
      // the next start waits for.
      await cancelRunningExtensionMigrations().catch((err) =>
        server.log.warn(err, "Could not stop the running database migration"),
      );
      await shutdownServer(server, {
        graceMs: SHUTDOWN_GRACE_MS,
        forceMs: SHUTDOWN_FORCE_MS,
        log: server.log,
        afterClose: async () => {
          await shutdownIntegrations();
          await cacheInvalidation.stop();
        },
      });
    })();
    return stopping;
  }

  return { server, start, stop };
}
