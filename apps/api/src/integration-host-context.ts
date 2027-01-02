import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { USER_AGENT_TRANSIT } from "@openmapx/core";
import {
  type ActivationTransactionScope,
  type CustomHealthCheckFn,
  GEORS_URL,
  type HostIntegrationContext,
  type IntegrationContext,
  type IntegrationDataSource,
  type IntegrationManifest,
  isStadiaValhalla,
  type LoadedIntegration,
  type Logger,
  orchestratorOf,
  providerOrderFingerprintInput,
  validateDataSource,
} from "@openmapx/integration-framework";
import type {
  BackupTargetHost,
  BackupTargetProvider,
  SendingHttpClient,
} from "@openmapx/integration-framework/backup-target";
import { restorePlaceResolvers, snapshotPlaceResolvers } from "@openmapx/place-ids";
import type { FastifyInstance } from "fastify";
import { extensionSql, integrationSql } from "./db";
import { createCacheClient, createHttpClient, createLogger } from "./integration-clients";
import { warnInvalidConfig } from "./integration-config";
import { createIntegrationDb, integrationDbAccess } from "./integration-db";
import { collectManifestDataSources, loadStrings } from "./integration-host-discovery";
import type { GenerationServices } from "./integration-host-gates";
import { createProviderRegistrars, type ProviderRegistrars } from "./integration-registrars";
import { dropIntegrationRoutes, registerIntegrationRoute } from "./integration-routes";
import type { IntegrationScheduler } from "./integration-scheduler";
import {
  bindProviderToScope,
  type IntegrationScope,
  ignoredAfterUnload,
  runInIntegrationScope,
  SHUTDOWN_HANDLER_DEADLINE_MS,
} from "./integration-scope";
import { describeIntegrationFiles } from "./integration-web-files";
import {
  forgetSubjectDataHandler,
  registerSubjectDataHandlerFor,
} from "./privacy/extension-handlers";
import { redis } from "./redis";
import { controlRedis } from "./redis-control";
import {
  AttributionIndex,
  defaultMotisLicenseFile,
  getAttributionIndex,
  setAttributionIndex,
} from "./services/attribution";
import {
  registerBackupTargetProvider,
  unregisterBackupTargetProvider,
} from "./services/backup-targets/registry";
import { captureRemoteOwner } from "./services/installed-remote";
import { getMetricsRecorder } from "./services/metrics/recorder";
import { cursorCodecFromEnvironment } from "./services/opaque-cursor";
import {
  acceptRemoteCatalogue,
  admitRemote,
  allowProviderRequest,
  completeDiscovery,
  hostedSourceAllowed,
  remoteCatalogueIdentity,
  revalidateProviderAccess,
} from "./services/provider-access";
import { admitTransitousRequest } from "./services/provider-daily-budget";
import {
  getProviderHealth,
  ProviderHealth,
  setProviderHealth,
} from "./services/provider-health/registry";
import { authenticatedRemote, retireRemoteSession } from "./services/remote-sessions";
import { getSecret } from "./services/secrets";
import { createRedisUpstreamRuntime, type UpstreamRedisClient } from "./services/upstream-runtime";
import {
  configuredTransitousOrigin,
  endpointKeys,
  isTransitousDestination,
  resolveEngine,
} from "./utils/engine-endpoints";
import { integrationHttpPolicy, isBackupDestination } from "./utils/integration-http-policy";

/** The scope each loaded integration's code runs in, for this generation. */
const integrationScopes = new WeakMap<LoadedIntegration, IntegrationScope>();

export function getIntegrationScope(integration: LoadedIntegration): IntegrationScope | undefined {
  return integrationScopes.get(integration);
}

/**
 * Stop registrations from leaking across generations, including during
 * rollback and shutdown. Existing shutdown callbacks can still release resources.
 */
export function revokeIntegrationScope(integration: LoadedIntegration): void {
  const scope = integrationScopes.get(integration);
  if (scope) scope.revoked = true;
}

/**
 * Resolver for the data-use policy's disallowed source set, injected by the host
 * app (app.ts) to avoid a static import cycle with the policy service. The
 * HostIntegrationContext exposes it to orchestrators via `getDisallowedSourceIds`.
 */
let disallowedSourceResolver: (() => Promise<Set<string>>) | null = null;

export function setDisallowedSourceResolver(fn: () => Promise<Set<string>>): void {
  disallowedSourceResolver = fn;
}

/** Policy authority is injected alongside source filtering to avoid a host/service cycle. */
let roadConditionsPolicyResolver: NonNullable<
  HostIntegrationContext["getRoadConditionsPolicySnapshot"]
> | null = null;

export function setRoadConditionsPolicyResolver(
  fn: NonNullable<HostIntegrationContext["getRoadConditionsPolicySnapshot"]>,
): void {
  roadConditionsPolicyResolver = fn;
}

/**
 * Resolver for the data-use policy's disallowed *integration* set (every data
 * source fully gated), injected by app.ts alongside the source resolver. The
 * HostIntegrationContext exposes it via `getDisallowedIntegrationIds` for transit /
 * knowledge orchestrators that key on the integration rather than a `source` field.
 */
let disallowedIntegrationResolver: (() => Promise<Set<string>>) | null = null;

export function setDisallowedIntegrationResolver(fn: () => Promise<Set<string>>): void {
  disallowedIntegrationResolver = fn;
}

/**
 * Hook run whenever the live registry's data sources change, after
 * `reloadIntegrations` rebuilds the registry and after a live integration's
 * `ctx.setDataSources()`. Injected by app.ts to drop caches derived from
 * the source set: chiefly the data-use policy's memoized gated
 * source/integration sets, which are computed from `getAllIntegrations()` and
 * would otherwise stay stale until their own TTL. Injected (not imported) to
 * avoid a static cycle with the policy service.
 */
let integrationSourcesChangedHook: (() => void) | null = null;

export function setIntegrationSourcesChangedHook(fn: () => void): void {
  integrationSourcesChangedHook = fn;
}

export function runIntegrationSourcesChangedHook(log?: FastifyInstance["log"]): void {
  try {
    integrationSourcesChangedHook?.();
  } catch (err) {
    log?.warn(err, "Integration sources-changed hook failed");
  }
}

let attributionRefresh: Promise<void> = Promise.resolve();

/**
 * Re-index attribution from the data sources of the live registry, which
 * includes the lists runtime integrations supplied through
 * `ctx.setDataSources()`. Serialized, and each run reads the registry when it
 * starts, so a slow earlier refresh never overwrites a later one.
 */
export function refreshAttributionFromRegistry(
  liveIntegrations: ReadonlyMap<string, LoadedIntegration>,
  log?: FastifyInstance["log"],
): Promise<void> {
  attributionRefresh = attributionRefresh.then(async () => {
    const index = getAttributionIndex();
    if (!index) return;
    index.setIntegrationManifests(
      collectManifestDataSources(
        Array.from(liveIntegrations.values(), (integration) => ({
          manifest: integration.manifest as unknown as Record<string, unknown>,
        })),
      ),
    );
    try {
      await index.reload();
    } catch (err) {
      log?.warn(err, "AttributionIndex reload failed");
    }
  });
  return attributionRefresh;
}

/**
 * Initialises the persistent ProviderHealth tracker and AttributionIndex once
 * per host boot. Both degrade gracefully when Redis or source files are
 * unavailable.
 */
export async function initHostObservabilityIndexes(
  sorted: Array<{ manifest: Record<string, unknown> }>,
  log: FastifyInstance["log"],
): Promise<void> {
  if (controlRedis && !getProviderHealth()) {
    try {
      const providerHealthLog = {
        info: (m: string) => log.info(m),
        warn: (m: string) => log.warn(m),
        error: (m: string) => log.error(m),
        debug: (m: string) => log.debug(m),
      };
      const ph = await ProviderHealth.init({ redis: controlRedis, log: providerHealthLog });
      setProviderHealth(ph);
    } catch (err) {
      log.warn(err, "ProviderHealth initialization failed (continuing without it)");
    }
  }

  try {
    const manifestDataSources = collectManifestDataSources(sorted);
    const attributionLog = {
      info: (m: string) => log.info(m),
      warn: (m: string) => log.warn(m),
      error: (m: string) => log.error(m),
      debug: (m: string) => log.debug(m),
    };
    const idx = await AttributionIndex.init({
      redis,
      log: attributionLog,
      motisLicenseFile: defaultMotisLicenseFile(),
      integrationManifests: manifestDataSources,
      enableMtimePoller: false,
    });
    setAttributionIndex(idx);
  } catch (err) {
    log.warn(err, "AttributionIndex initialization failed (continuing without it)");
  }
}

function otherDeclarer(
  id: string,
  sourceId: string,
  owners: Iterable<{ manifest: IntegrationManifest }>,
): string | undefined {
  for (const { manifest: other } of owners) {
    if (other.id === id) continue;
    if (other.dataSources?.some((ds) => ds.sourceId === sourceId)) return other.id;
  }
  return undefined;
}

/**
 * Validate and install a runtime integration's data sources and return the
 * ones accepted. A source that fails the manifest rules, repeats a sourceId,
 * or carries a sourceId another live integration already declares is dropped
 * with a warning naming it. Only a live integration triggers the refreshes:
 * one still being set up is covered by the refresh that follows its
 * generation's activation.
 */
function setRuntimeDataSources(
  integration: LoadedIntegration,
  log: Logger,
  list: IntegrationDataSource[],
  previousIdentity: string | undefined,
  liveIntegrations: ReadonlyMap<string, LoadedIntegration>,
  fastifyLog?: FastifyInstance["log"],
  incoming?: ReadonlyMap<string, { manifest: IntegrationManifest }>,
): IntegrationDataSource[] {
  const { manifest } = integration;
  if (manifest.runtimeDataSources !== true) {
    throw new Error(
      `Integration ${integration.id} cannot call setDataSources: its manifest does not set runtimeDataSources`,
    );
  }
  if (!Array.isArray(list)) {
    throw new Error(`Integration ${integration.id}: setDataSources expects an array`);
  }
  const accepted: IntegrationDataSource[] = [];
  const seen = new Set<string>();
  for (const candidate of list) {
    const label =
      candidate && typeof candidate.sourceId === "string" && candidate.sourceId
        ? candidate.sourceId
        : "(no sourceId)";
    const result = validateDataSource(candidate, manifest.domains);
    if (!result.valid) {
      log.warn(`Dropping runtime data source ${label}: ${result.errors.join("; ")}`);
      continue;
    }
    if (seen.has(result.dataSource.sourceId)) {
      log.warn(`Dropping runtime data source ${label}: duplicate sourceId`);
      continue;
    }
    const owners = incoming?.size ? incoming : liveIntegrations;
    const declarer = otherDeclarer(integration.id, result.dataSource.sourceId, owners.values());
    if (declarer !== undefined) {
      log.warn(
        `Dropping runtime data source ${label} of ${integration.id}: integration ${declarer} already declares it`,
      );
      continue;
    }
    seen.add(result.dataSource.sourceId);
    accepted.push(result.dataSource);
  }
  // A repeated publication shouldn't invalidate grants or abort unrelated
  // readers. A new endpoint or credential must still establish its catalogue.
  const remote = authenticatedRemote(integration);
  remote?.report(accepted.length === list.length ? undefined : "response");
  if (
    previousIdentity !== undefined &&
    previousIdentity === remoteCatalogueIdentity(integration) &&
    isDeepStrictEqual(manifest.dataSources, accepted)
  )
    return [...accepted];
  manifest.dataSources = accepted;
  if (liveIntegrations.get(integration.id) === integration) {
    void refreshAttributionFromRegistry(liveIntegrations, fastifyLog);
    runIntegrationSourcesChangedHook(fastifyLog);
  }
  return [...accepted];
}

/**
 * `ctx.db` when the manifest requires PostGIS or ships migrations;
 * `undefined` otherwise. Its calls do nothing once `scope` is revoked.
 */
function buildIntegrationDb(
  manifest: IntegrationManifest,
  scope: IntegrationScope,
  hostLog: Logger,
): IntegrationContext["db"] {
  const access = integrationDbAccess(manifest);
  return access
    ? createIntegrationDb(
        { requests: integrationSql, transactions: extensionSql },
        { ...access, integrationId: manifest.id, revocation: { scope, log: hostLog } },
      )
    : undefined;
}

function omitStadiaProbe(integration: LoadedIntegration): void {
  if (!integration.isBuiltIn || integration.id !== "routing-valhalla") return;
  const endpoint = resolveEngine(integration, "valhalla");
  if (endpoint && isStadiaValhalla(endpoint.url))
    integration.manifest = { ...integration.manifest, healthCheck: undefined };
}

export function prepareIntegration(
  id: string,
  manifest: IntegrationManifest,
  config: Record<string, unknown>,
  directory: string,
  isBuiltIn: boolean,
  fastify: FastifyInstance,
  hostedTransitousAllowed: boolean,
) {
  warnInvalidConfig(manifest, config, id, (msg) => fastify.log.warn(msg));
  const integration: LoadedIntegration & { hostedTransitousAllowed: boolean } = {
    id,
    hostedTransitousAllowed,
    manifest,
    declaredManifestJson: JSON.stringify(manifest),
    config,
    directory,
    isBuiltIn,
    enabled: config.enabled !== false,
    providers: new Map(),
    strings: loadStrings(directory),
    files: describeIntegrationFiles(directory, manifest),
    customHealthCheck: undefined,
    loadState: "loaded",
    shutdownHandlers: [],
  };
  // Disabled integrations skip setup but Admin can still request a manual check.
  if (!integration.enabled) omitStadiaProbe(integration);
  return { integration, log: createLogger(id, fastify) };
}

/**
 * Runs an integration's shutdown handlers one after another and passes each
 * failure to `onError`. Each handler is awaited for
 * at most `SHUTDOWN_HANDLER_DEADLINE_MS` and then left running, so none can
 * hold up start-up or the reload queue.
 */
export async function runShutdownHandlers(
  integration: Pick<LoadedIntegration, "id" | "isBuiltIn">,
  handlers: ReadonlyArray<() => Promise<void>>,
  onError: (error: unknown) => void,
  hostLog: Logger,
): Promise<void> {
  for (const handler of handlers) {
    try {
      await withinShutdownDeadline(integration.id, handler, hostLog);
    } catch (error) {
      onError(error);
    }
  }
}

function withinShutdownDeadline(
  id: string,
  handler: () => Promise<void>,
  hostLog: Logger,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      hostLog.warn(
        `A shutdown handler of integration ${id} did not finish within ${SHUTDOWN_HANDLER_DEADLINE_MS / 1000} seconds; going on without it`,
        { integrationId: id },
      );
      resolve();
    }, SHUTDOWN_HANDLER_DEADLINE_MS);
    timer.unref?.();
    // A handler that throws at once rejects like one whose promise rejects.
    new Promise<void>((run) => run(handler())).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Hands a built-in integration the backup target registrar: its own HTTP
 * client, which can `send`, and `register`, whose provider is removed again
 * when this generation of the integration shuts down. Installed integrations
 * never get it.
 */
function attachBackupTargetHost(
  ctx: HostIntegrationContext,
  integration: LoadedIntegration,
  http: SendingHttpClient,
  shutdownHandlers: Array<() => Promise<void>>,
  live: <A extends unknown[], R>(
    method: string,
    fn: (...args: A) => R,
    inert: () => R,
  ) => (...args: A) => R,
): void {
  const backupTargets: BackupTargetHost = Object.freeze({
    http,
    register: live(
      "backupTargets.register",
      (provider: BackupTargetProvider) =>
        registerBackupTargetProvider(ctx.id, provider, integration),
      () => undefined,
    ),
  });
  Object.defineProperty(ctx, "backupTargets", { value: backupTargets, enumerable: true });
  shutdownHandlers.push(async () => unregisterBackupTargetProvider(ctx.id, integration));
}

/**
 * Assembles the `IntegrationContext` passed to an integration's `setup()`.
 * The register* methods and shutdown handling are identical
 * for cold start (`initIntegrations`) and reload (`reloadIntegrations`); only
 * the resolved `requiresMap`, per-integration clients, and target `integration`
 * record differ, so the caller supplies those.
 */
export function buildIntegrationContext(args: {
  log: Logger;
  integration: LoadedIntegration;
  extensionId?: string | null;
  services: GenerationServices;
  integrationsByDomain: (domain: string) => LoadedIntegration[];
  /** The generation's provider order of each orchestrator integration, by its id. */
  providerOrders: ReadonlyMap<string, () => readonly string[]>;
  incoming?: ReadonlyMap<string, { manifest: IntegrationManifest }>;
  activationScope: ActivationTransactionScope;
  liveIntegrations: ReadonlyMap<string, LoadedIntegration>;
  scheduler: () => IntegrationScheduler;
  hostLog: Logger;
  fastifyLog?: FastifyInstance["log"];
}) {
  const {
    integration,
    log,
    providerOrders: generationProviderOrders,
    integrationsByDomain,
    activationScope,
    liveIntegrations,
    scheduler,
    hostLog,
    fastifyLog,
  } = args;
  const { id, manifest, providers, shutdownHandlers, config } = integration;
  const resolvers = snapshotPlaceResolvers();
  const declaredDataSources = manifest.dataSources;
  const requiresMap = args.services.resolve(integration);
  let readsRevocable = false;
  const cache = createCacheClient(id, () => readsRevocable);
  const scope: IntegrationScope = {
    integrationId: id,
    isBuiltIn: integration.isBuiltIn,
    revoked: false,
  };
  const policy = integrationHttpPolicy(integration, requiresMap, process.env, {
    extensionId: args.extensionId,
    serviceExtensionId: (serviceId) => args.services.serviceExtensionIds.get(serviceId),
  });
  if (integration.isBuiltIn && endpointKeys(integration).has("motis")) {
    const hosted = resolveEngine(integration, "transitous");
    const hostedOrigin = configuredTransitousOrigin(integration);
    // A local operation started before a reload can fail after the switch.
    // Recheck on dispatch, including every redirect of a local request.
    policy.allowDestination = (url) =>
      !scope.revoked && (!!hosted || !isTransitousDestination(url, hostedOrigin));
  }
  captureRemoteOwner(integration, args.extensionId);
  policy.rejectAmbiguousUrls = !integration.isBuiltIn;
  if (!integration.isBuiltIn && manifest.runtimeDataSources) {
    policy.completed = (url) => completeDiscovery(integration, url);
    policy.authenticated = () => authenticatedRemote(integration);
    shutdownHandlers.push(async () => retireRemoteSession(integration));
  }
  const endpointAllowed = policy.allowDestination;
  policy.allowDestination = (url, request) => {
    if (scope.revoked || endpointAllowed?.(url, request) === false) return false;
    const managed =
      isBackupDestination(integration, url) ||
      [...requiresMap.values()].some(
        (service) => service.enabled && URL.parse(service.url)?.origin === url.origin,
      ) ||
      (integration.isBuiltIn &&
        policy.engineOrigins?.includes(url.origin) &&
        ((integration.config.controlledEndpoint &&
          URL.parse(String(integration.config.controlledEndpoint))?.origin === url.origin) ||
          url.origin === GEORS_URL));
    if (!integration.isBuiltIn && (manifest.runtimeDataSources || !managed)) {
      const remote = admitRemote(integration, url, request);
      if (remote !== undefined)
        return remote && !managed && !policy.allowPrivateHosts?.includes(url.hostname);
      // Neither a static credit nor a runtime catalogue can borrow a built-in grant.
      if (!managed) return false;
    }
    return allowProviderRequest(id, url, declaredDataSources ?? [], !!managed, request);
  };
  policy.admit = async (url, headers, signal) => {
    if (url.origin === "https://api.transitous.org") {
      if (!integration.isBuiltIn || !endpointKeys(integration).has("motis"))
        throw new Error("Hosted transit is not available");
      headers.set("user-agent", USER_AGENT_TRANSIT);
      await admitTransitousRequest(signal);
    }
    await revalidateProviderAccess();
  };
  policy.revalidate = revalidateProviderAccess;
  scope.allowRequest = (url, method, purpose) =>
    policy.allowDestination?.(url, { method, scoped: true, purpose }) === true;
  const http = createHttpClient(log, policy);
  shutdownHandlers.push(() => http.dispose());
  integration.resolvedServices = Object.freeze(
    Object.fromEntries(
      [...requiresMap].map(([key, service]) => [key, Object.freeze({ ...service })]),
    ),
  );
  // The only check on these providers is the optional local MOTIS. A hosted-only
  // generation has no active probe. An unconfigured local check would incorrectly
  // mark a working hosted provider unavailable in /capabilities.
  if (
    integration.isBuiltIn &&
    Array.isArray(manifest.healthCheck) &&
    manifest.healthCheck.length === 1 &&
    manifest.endpointConfigKeys?.motis &&
    manifest.endpointConfigKeys.transitous &&
    !resolveEngine(integration, "motis") &&
    resolveEngine(integration, "transitous")
  ) {
    integration.manifest = { ...manifest, healthCheck: undefined };
  }
  // An installed integration that fails is left out of a generation that goes
  // on, so nothing it registers may activate before its setup has returned.
  let pendingActivations: Array<{ activate: () => void; rollback?: () => void }> | null =
    integration.isBuiltIn ? null : [];
  integrationScopes.set(integration, scope);
  const inScope =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R =>
      runInIntegrationScope(scope, () => fn(...args));
  // Work an unloaded integration scheduled may still run; it must not reach
  // the generation that left the integration out, and gets `inert()` back.
  const live =
    <A extends unknown[], R>(method: string, fn: (...args: A) => R, inert: () => R) =>
    (...args: A): R =>
      ignoredAfterUnload(scope, method, hostLog) ? inert() : fn(...args);
  const nothing = () => undefined;
  // Tasks are staged while setup runs and start with the generation; a task
  // scheduled later would belong to no generation.
  let acceptsTasks = true;
  let warnedLateTask = false;
  let warnedLateSubjectDataHandler = false;
  const registrars = createProviderRegistrars({
    integrationId: id,
    manifest,
    providers,
    bind: (domain, provider) => bindProviderToScope(provider, scope, { domain, log: hostLog }),
  });
  const ctx: HostIntegrationContext = {
    id,
    manifest,
    config,
    http,
    cache,
    db: buildIntegrationDb(manifest, scope, hostLog),
    log,
    secrets: { get: (key: string) => getSecret(id, key) },
    attributionIndex: getAttributionIndex() ?? undefined,
    providerHealth: getProviderHealth() ?? undefined,
    metricsRecorder: getMetricsRecorder(),
    cursorCodec: cursorCodecFromEnvironment(),
    upstreamRuntime:
      redis && controlRedis
        ? createRedisUpstreamRuntime(controlRedis as unknown as UpstreamRedisClient, {
            cache: redis as unknown as UpstreamRedisClient,
            namespace: process.env.OPENMAPX_UPSTREAM_NAMESPACE?.trim() || "default",
            integrationId: id,
          })
        : undefined,
    getRequiredService(key: string) {
      return requiresMap.get(key) ?? null;
    },
    resolvePlatformEndpoint(endpointId) {
      return resolveEngine(integration, endpointId);
    },
    ...(Object.fromEntries(
      Object.entries(registrars as unknown as Record<string, (provider: object) => void>).map(
        ([name, register]) => [name, live(name, register, nothing)],
      ),
    ) as unknown as ProviderRegistrars),
    registerRoute: live(
      "registerRoute",
      (method, path, handler, options) => {
        registerIntegrationRoute(id, method, path, inScope(handler), options);
      },
      nothing,
    ),
    registerHealthCheck: live(
      "registerHealthCheck",
      (fn: CustomHealthCheckFn) => {
        integration.customHealthCheck = inScope(fn);
      },
      nothing,
    ),
    registerDisclosure: live(
      "registerDisclosure",
      (disclosure) => {
        if (!integration.disclosures) integration.disclosures = [];
        integration.disclosures.push(disclosure);
      },
      nothing,
    ),
    setDataSources: live(
      "setDataSources",
      (list) => {
        const previousIdentity = remoteCatalogueIdentity(integration);
        if (
          !integration.isBuiltIn &&
          manifest.runtimeDataSources &&
          !acceptRemoteCatalogue(integration)
        )
          return [];
        return setRuntimeDataSources(
          integration,
          log,
          list,
          previousIdentity,
          liveIntegrations,
          fastifyLog,
          args.incoming,
        );
      },
      () => [],
    ),
    onActivate: live(
      "onActivate",
      (activate: () => void, rollback?: () => void) => {
        const scoped = { activate: inScope(activate), rollback: rollback && inScope(rollback) };
        if (pendingActivations) pendingActivations.push(scoped);
        else activationScope.register(scoped.activate, scoped.rollback);
      },
      nothing,
    ),
    onShutdown: live(
      "onShutdown",
      (cleanup: () => Promise<void>) => {
        shutdownHandlers.push(inScope(cleanup));
      },
      nothing,
    ),
    schedule: live(
      "schedule",
      (name, options, handler) => {
        if (!acceptsTasks) {
          if (!warnedLateTask) {
            warnedLateTask = true;
            hostLog.warn(`Integration ${id} scheduled task ${name} after setup; ignoring it`, {
              integrationId: id,
              task: name,
            });
          }
          return;
        }
        scheduler().stage(id, scope, name, options, handler);
      },
      nothing,
    ),
    registerSubjectDataHandler: live(
      "registerSubjectDataHandler",
      (handler) => {
        // The handler table is written as the generation goes live; a later
        // registration would not be listed, so deletions would go unrecorded.
        if (!acceptsTasks) {
          if (!warnedLateSubjectDataHandler) {
            warnedLateSubjectDataHandler = true;
            hostLog.warn(
              `Integration ${id} registered a subject-data handler after setup; ignoring it`,
              { integrationId: id },
            );
          }
          return;
        }
        registerSubjectDataHandlerFor(integration, scope, handler);
      },
      nothing,
    ),
    getIntegrationsByDomain(domain: string) {
      const serving = integrationsByDomain(domain);
      // Every read of a provider starts here, so nobody has to remember to say it.
      readsRevocable ||= serving.some(({ manifest }) => manifest.runtimeDataSources);
      return serving;
    },
    getProviderOrder(domain: string) {
      const orchestrator = orchestratorOf(domain);
      return orchestrator ? (generationProviderOrders.get(orchestrator)?.() ?? []) : [];
    },
    getProviderOrderFingerprint(domain: string) {
      return createHash("sha256")
        .update(providerOrderFingerprintInput(ctx, domain))
        .digest("hex")
        .slice(0, 16);
    },
    async getDisallowedSourceIds() {
      if (id === "search-nlp") await revalidateProviderAccess();
      const denied = (await disallowedSourceResolver?.()) ?? new Set<string>();
      // SDK-based cloud inference bypasses ctx.http. Keep local models and
      // deterministic parsing usable when this particular operation is refused.
      if (id === "search-nlp" && (scope.revoked || !hostedSourceAllowed("search-nlp-cloud", true)))
        return new Set([...denied, "search-nlp-cloud"]);
      return denied;
    },
    async getRoadConditionsPolicySnapshot() {
      return roadConditionsPolicyResolver
        ? roadConditionsPolicyResolver()
        : {
            authoritative: false,
            revision: "",
            validUntil: null,
            disallowedSourceIds: [],
            allowGreyArea: false,
            allowNonCommercial: false,
          };
    },
    getDisallowedIntegrationIds() {
      return disallowedIntegrationResolver
        ? disallowedIntegrationResolver()
        : Promise.resolve(new Set<string>());
    },
  };
  // The enabled generation now has its managed service bindings.
  omitStadiaProbe(integration);
  if (integration.isBuiltIn) attachBackupTargetHost(ctx, integration, http, shutdownHandlers, live);
  // The host alone receives these lifecycle transitions. A setup result
  // cannot be published without closing registration first.
  return {
    integration,
    ctx,
    scope,
    extensionId: args.extensionId,
    configurationError: policy.configurationError,
    completeSetup() {
      acceptsTasks = false;
      args.services.assertCurrent(integration);
      const released = pendingActivations ?? [];
      pendingActivations = null;
      for (const { activate, rollback } of released) activationScope.register(activate, rollback);
    },
    async discardSetup() {
      scope.revoked = true;
      acceptsTasks = false;
      pendingActivations = null;
      scheduler().discard(integration.id);
      forgetSubjectDataHandler(integration);
      dropIntegrationRoutes(integration.id);
      restorePlaceResolvers(resolvers);
      integration.providers.clear();
      integration.customHealthCheck = undefined;
      integration.disclosures = undefined;
      integration.manifest.dataSources = declaredDataSources;
      await runShutdownHandlers(
        integration,
        integration.shutdownHandlers.splice(0),
        (shutdownError) => {
          fastifyLog?.warn(
            { err: shutdownError, integrationId: integration.id },
            `A shutdown handler of the left-out integration ${integration.id} failed`,
          );
        },
        hostLog,
      );
    },
  };
}

export type IntegrationSetupContext = ReturnType<typeof buildIntegrationContext>;
