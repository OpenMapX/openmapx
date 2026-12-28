import { randomUUID } from "node:crypto";
import {
  createActivationTransactionScope,
  describeThrown,
  type IntegrationLoadError,
  type LoadedIntegration,
  type Logger,
  orchestratorOf,
} from "@openmapx/integration-framework";
import {
  beginPlaceResolverStaging,
  commitPlaceResolverStaging,
  rollbackPlaceResolverStaging,
  setPlaceResolverRegistrationHook,
} from "@openmapx/place-ids";
import type { FastifyInstance } from "fastify";
import { apiRunsBackgroundWork } from "./background-work";
import {
  type ConfigSource,
  type ConfigValueWithSource,
  resolveConfigWithSources,
  resolveIntegrationConfigWithSourcesStrict,
} from "./integration-config";
import {
  buildIntegrationContext,
  initHostObservabilityIndexes,
  prepareIntegration,
  refreshAttributionFromRegistry,
  revokeIntegrationScope,
  runIntegrationSourcesChangedHook,
  runShutdownHandlers,
  setDisallowedIntegrationResolver,
  setDisallowedSourceResolver,
  setIntegrationSourcesChangedHook,
  setRoadConditionsPolicyResolver,
} from "./integration-host-context";
import {
  type AgentInstalledIntegration,
  discoverManifests,
  type IntegrationDirectoryInput,
  incomingManifests,
  type NormalizedIntegrationDirectory,
  normalizeIntegrationDirs,
  setInstalledIntegrationResolver,
  topologicalSort,
} from "./integration-host-discovery";
import {
  assertSecretsKeyUsable,
  failedIntegrationLoadsFor,
  generationServices,
  heldBackIntegrationLoadsFor,
  holdBack,
  type IntegrationIncompatibility,
  isHeldBackRecord,
  prepareGenerationConfig,
  readInstalledLoadGates,
  setCompatibilityResolver,
  setHeldBackExtensionResolver,
} from "./integration-host-gates";
import {
  errorMessage,
  integrationConfigRefusal,
  loadIntegrationBackend,
  refreshSubjectDataHandlers,
  resetIntegrationCodeCache,
  shutdownLoadedIntegrations,
} from "./integration-host-loader";
import {
  beginIntegrationRouteStaging,
  commitIntegrationRouteStaging,
  registerIntegrationRouteDispatcher,
  resetIntegrationRoutes,
  rollbackIntegrationRouteStaging,
} from "./integration-routes";
import { createIntegrationScheduler, type IntegrationScheduler } from "./integration-scheduler";
import {
  bindPlaceResolverToScope,
  currentIntegrationScope,
  ignoredAfterUnload,
} from "./integration-scope";
import { retainDescribedFileSets } from "./integration-web-files";
import { setSubjectDataIntegrationSource } from "./privacy/extension-handlers";
import { processLogger } from "./process-logger";
import { setSafeModeHost } from "./safe-mode";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
} from "./services/administrative-configuration-context";
import { getAttributionIndex, setAttributionIndex } from "./services/attribution";
import { loadAllBindingsByIntegration } from "./services/capability-bindings";
import { executeAllIntegrationHealthChecks } from "./services/integration-health";
import {
  integrationRuntimeEvidence,
  stageIntegrationRuntimeEvidence,
} from "./services/integration-runtime-evidence";
import { createTaskRunStore } from "./services/integration-task-runs";
import { ownedPlaceResolver } from "./services/place-resolver-owners";
import { getProviderHealth, setProviderHealth } from "./services/provider-health/registry";
import { getServiceRegistry } from "./services/service-registry";

export type {
  AgentInstalledIntegration,
  ConfigSource,
  ConfigValueWithSource,
  IntegrationDirectoryInput,
  IntegrationIncompatibility,
};
export {
  integrationConfigRefusal,
  resolveConfigWithSources,
  setCompatibilityResolver,
  setDisallowedIntegrationResolver,
  setDisallowedSourceResolver,
  setHeldBackExtensionResolver,
  setInstalledIntegrationResolver,
  setIntegrationSourcesChangedHook,
  setRoadConditionsPolicyResolver,
};

const integrations = new Map<string, LoadedIntegration>();
/** The live generation's `providerOrder` of each orchestrator integration, by its id. */
let providerOrders: ReadonlyMap<string, () => readonly string[]> = new Map();

// Stored for reload support
// biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
let _fastify: FastifyInstance<any, any, any, any> | null = null;
let _integrationDirs: NormalizedIntegrationDirectory[] = [];

/** Host warnings whose second argument is a record of structured log fields. */
const hostLog: Logger = (() => {
  const write =
    (level: "info" | "warn" | "error" | "debug") => (message: string, fields?: unknown) =>
      (_fastify?.log ?? processLogger)[level](
        typeof fields === "object" && fields !== null ? fields : {},
        message,
      );
  return { info: write("info"), warn: write("warn"), error: write("error"), debug: write("debug") };
})();

let scheduler: IntegrationScheduler | null = null;

/** The scheduler of every integration's tasks, created on first use. */
function integrationScheduler(): IntegrationScheduler {
  scheduler ??= createIntegrationScheduler({
    runs: createTaskRunStore(),
    log: hostLog,
    runTasks: apiRunsBackgroundWork(),
  });
  return scheduler;
}

/**
 * The scheduled tasks the running integrations declared, by integration id;
 * undefined until the scheduler exists, when nothing is known about them yet.
 */
export function activeIntegrationTasks(): Map<string, Set<string>> | undefined {
  return scheduler?.activeTasks();
}

/**
 * Fails the task runs a previous API process left running. The server calls
 * it once at boot, before the first generation starts its tasks.
 */
export function recoverInterruptedIntegrationTasks(): Promise<number> {
  return integrationScheduler().recoverInterrupted();
}

/** Aborts every scheduled task's run and stops its timers, without waiting for handlers. */
export function stopIntegrationTasks(): void {
  scheduler?.stop();
}

/** The live generation's provider order for `domain`; empty for a domain without an orchestrator. */
export function getProviderOrder(domain: string): readonly string[] {
  const orchestrator = orchestratorOf(domain);
  return orchestrator ? (providerOrders.get(orchestrator)?.() ?? []) : [];
}

/** A read of the current host registry, never a projection of saved bindings. */
export function inspectIntegrationRuntime(integrationId: string) {
  return integrationRuntimeEvidence(integrations.get(integrationId));
}

/**
 * The integrations of the live generation whose code did not load, limited to
 * `ids` when given: those whose load failed, those this release cannot run,
 * and each of `ids` the generation does not hold at all. Install and update
 * jobs use it to fail a change whose integration the reload left out. One an
 * operator's decision holds back (its extension disabled, or safe mode) is
 * not a failure; `heldBackIntegrationLoads` names those.
 */
export function failedIntegrationLoads(
  ids?: readonly string[],
): Array<{ id: string; phase: IntegrationLoadError["phase"]; message: string }> {
  return failedIntegrationLoadsFor(integrations, ids);
}

/**
 * Of `ids`, the integrations the live generation holds back by an operator's
 * decision (their extension is disabled, or the API runs in safe mode), with
 * the line a job reports for each.
 */
export function heldBackIntegrationLoads(
  ids: readonly string[],
): Array<{ id: string; loadState: "disabled" | "safe-mode"; message: string }> {
  return heldBackIntegrationLoadsFor(integrations, ids);
}

export async function initIntegrations(
  // biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
  fastify: FastifyInstance<any, any, any, any>,
  integrationDirs: IntegrationDirectoryInput[],
): Promise<void> {
  const generationId = randomUUID();
  _fastify = fastify;
  _integrationDirs = normalizeIntegrationDirs(integrationDirs);
  resetIntegrationRoutes();
  resetIntegrationCodeCache();
  setSubjectDataIntegrationSource(getAllIntegrations, processLogger);
  setPlaceResolverRegistrationHook((_scheme, resolver) => {
    const scope = currentIntegrationScope();
    if (!scope) return resolver;
    if (ignoredAfterUnload(scope, "registerPlaceResolver", hostLog)) return null;
    return ownedPlaceResolver(
      scope.integrationId,
      scope.isBuiltIn ? resolver : bindPlaceResolverToScope(resolver, scope, hostLog),
    );
  });

  const discovered = await discoverManifests(_integrationDirs, fastify.log);
  const sorted = topologicalSort(discovered);
  const gates = await readInstalledLoadGates(sorted, { retry: true, log: hostLog });

  assertSecretsKeyUsable(sorted, gates, fastify.log);

  // Load all capability bindings once for requires: resolution.
  // Falls back gracefully if DB is unavailable (e.g. no PostgreSQL in dev).
  let allBindings = new Map<string, Map<string, string>>();
  try {
    allBindings = await loadAllBindingsByIntegration();
  } catch {
    fastify.log.debug(
      "Capability bindings unavailable — requires: resolution uses auto-select only",
    );
  }

  let loadedServices: ReturnType<ReturnType<typeof getServiceRegistry>["list"]> = [];
  try {
    loadedServices = structuredClone(getServiceRegistry().list());
  } catch {
    fastify.log.debug("Service registry unavailable — requires: resolution skipped");
  }

  await initHostObservabilityIndexes(sorted, fastify.log);

  const { configOf, orders, hostedTransitousAllowed } = await prepareGenerationConfig(
    sorted,
    resolveConfigWithSources,
    gates,
  );
  providerOrders = orders;

  const services = generationServices(loadedServices, allBindings, fastify);
  const incoming = incomingManifests(sorted, fastify.log);
  for (const [id, { manifest, directory, isBuiltIn, extensionId }] of incoming) {
    const config = await configOf(manifest, directory);
    const { integration, log } = prepareIntegration(
      id,
      manifest,
      config,
      directory,
      isBuiltIn,
      fastify,
      hostedTransitousAllowed,
    );

    const gate = isBuiltIn ? undefined : gates.get(directory);
    if (gate) {
      holdBack(integration, gate, log);
      integrations.set(id, integration);
      continue;
    }

    if (!integration.enabled) {
      integrations.set(id, integration);
      log.info(`Integration ${id} is disabled`);
      continue;
    }

    const activationScope = createActivationTransactionScope({ activateOnRegister: true });
    const setupContext = buildIntegrationContext({
      integration,
      log,
      extensionId,
      services,
      integrationsByDomain: getIntegrationsByDomain,
      incoming,
      providerOrders: orders,
      activationScope,
      liveIntegrations: integrations,
      scheduler: integrationScheduler,
      hostLog,
      fastifyLog: fastify.log,
    });

    try {
      if (
        (await loadIntegrationBackend(setupContext, { hostLog, fastifyLog: fastify.log })) ===
        "left-out"
      ) {
        for (const rollbackError of activationScope.rollback()) {
          fastify.log.warn(rollbackError, `Failed to roll back activation for integration ${id}`);
        }
        integrations.set(id, integration);
        continue;
      }

      stageIntegrationRuntimeEvidence(integration, generationId);
      activationScope.complete();
      integrations.set(id, integration);
      log.info(`Integration ${id} v${manifest.version ?? "unknown"} loaded successfully`);
    } catch (err) {
      for (const rollbackError of activationScope.rollback()) {
        fastify.log.warn(rollbackError, `Failed to roll back activation for integration ${id}`);
      }
      fastify.log.error(err, `Failed to load integration ${id}`);
      await setupContext.discardSetup();
      integration.enabled = false;
      if (integration.loadState !== "failed") {
        integration.loadState = "failed";
        integration.loadError = { phase: "setup", message: errorMessage(err) };
      }
      integrations.set(id, integration);
    }
  }

  incoming.clear();
  retainDescribedFileSets(integrations.values());
  // The integrations that loaded go live now, and their tasks with them.
  integrationScheduler().activate([...integrations.keys()]);

  // The index above was seeded from the manifests on disk; runtime integrations
  // supplied their sources during setup, so re-index from the live registry.
  await refreshAttributionFromRegistry(integrations, fastify.log);
  await refreshSubjectDataHandlers(hostLog);

  registerIntegrationRouteDispatcher(fastify, integrations);

  // Reload endpoint — re-discovers and re-initializes integrations (dev only)
  if (process.env.NODE_ENV !== "production") {
    fastify.post("/api/integrations/reload", async (_request, reply) => {
      try {
        const result = await reloadIntegrations();
        return result;
      } catch (err) {
        return reply.status(500).send({
          error: "Reload failed",
          message: describeThrown(err),
        });
      }
    });
  }

  fastify.log.info(
    `Loaded ${integrations.size} integrations (${Array.from(integrations.values()).filter((i) => i.enabled).length} enabled)`,
  );
}

let healthRefreshSeed: ReturnType<typeof setTimeout> | undefined;
let healthRefreshInterval: ReturnType<typeof setInterval> | undefined;

/** Starts watching the MOTIS licence file; `shutdownIntegrations` stops it. */
export function startAttributionLicenseWatch(): void {
  getAttributionIndex()?.startMtimePoller();
}

/** Seeds the integration health cache shortly after startup, then keeps it fresh. */
export function startIntegrationHealthRefresh(): void {
  if (healthRefreshInterval) return;
  const runHealthRefresh = () => {
    const enabled = Array.from(integrations.values()).filter((i) => i.enabled);
    executeAllIntegrationHealthChecks(enabled, { scheduled: true }).catch((err) =>
      _fastify?.log.warn(err, "Health cache refresh failed"),
    );
  };
  // Seed asynchronously (don't block startup)
  healthRefreshSeed = setTimeout(runHealthRefresh, 5_000);
  // Refresh every 60 seconds
  healthRefreshInterval = setInterval(runHealthRefresh, 60_000);
  healthRefreshInterval.unref();
}

export function stopIntegrationHealthRefresh(): void {
  clearTimeout(healthRefreshSeed);
  clearInterval(healthRefreshInterval);
  healthRefreshSeed = undefined;
  healthRefreshInterval = undefined;
}

/** Whether `initIntegrations` has run, so `reloadIntegrations` can. */
export function isIntegrationHostInitialized(): boolean {
  return _fastify !== null;
}

/**
 * The live generation's entry for `id`, whatever its load state. An installed
 * integration that was not loaded (disabled, incompatible, in safe mode or
 * failed) keeps its manifest here and has `enabled: false`.
 */
export function getIntegration(id: string): LoadedIntegration | undefined {
  return integrations.get(id);
}

export function getAllIntegrations(): LoadedIntegration[] {
  return Array.from(integrations.values());
}

/**
 * True when `scheme` matches the id of an installed integration manifest —
 * regardless of whether its `setup()` succeeded. The places route uses this
 * to decide whether an unregistered resolver should 404 (the integration
 * owns the scheme but didn't boot) or fall through to the freeform name+
 * coord lookup (the scheme is a UI-side convention like `saved`/`style-poi`,
 * not an integration). Manifest discovery runs before `setup()`, so this
 * stays accurate even when an integration crashes during boot — which is
 * the failure mode this gate exists to catch.
 */
export function isIntegrationScheme(scheme: string): boolean {
  return integrations.has(scheme);
}

/**
 * True when `scheme` matches an installed integration that is **not**
 * config-disabled (`config.enabled !== false`). The places route uses this
 * to decide whether a missing resolver should 404 (the integration owns the
 * scheme and is enabled, so the missing resolver is a boot failure) or fall
 * through to coord-fallback (the integration is config-disabled, so a stale
 * deep-link should degrade gracefully rather than hard-404).
 *
 * Keyed on `config.enabled`, not the runtime `enabled` flag: both a
 * config-disabled integration and an enabled-but-`setup()`-threw integration
 * have `enabled === false` at runtime, but only `config.enabled === false`
 * uniquely marks config-disabled. Using the runtime flag would let a broken
 * enabled integration fall through to coord-fallback, re-opening the
 * tag-substitution leak the 404 trap closes.
 *
 * An installed integration held back because the operator disabled its
 * extension counts as switched off, a long-lived choice like a setting. The
 * other holds (safe mode, an incompatible release, extension state that could
 * not be read) are transient: the links keep answering "not found", because a
 * substitute place would be cached under the extension's id and outlive the
 * hold once the extension loads again.
 */
export function isEnabledIntegrationScheme(scheme: string): boolean {
  const i = integrations.get(scheme);
  if (i === undefined || i.config?.enabled === false) return false;
  return !(isHeldBackRecord(i) && i.loadState === "disabled");
}

export function getIntegrationsByDomain(domain: string): LoadedIntegration[] {
  return Array.from(integrations.values()).filter(
    (i) => i.enabled && i.manifest.domains.includes(domain),
  );
}

export function getIntegrationProviders<T>(id: string, domain: string): T[] {
  return (integrations.get(id)?.providers.get(domain) ?? []) as T[];
}

// A `type` (not `interface`) so it keeps an implicit index signature and stays
// assignable to Record<string, unknown> — the integration.reload job handler
// casts the result, and an interface would break that at the call site.
type ReloadResult = {
  message: string;
  reloaded: number;
  enabled: number;
};

let activeReload: Promise<ReloadResult> | null = null;
let pendingReload: Promise<ReloadResult> | null = null;

/** A generation whose setup succeeded and that no request can see yet. */
export interface StagedIntegrationGeneration {
  readonly generationId: string;
  readonly integrations: ReadonlyMap<string, LoadedIntegration>;
}

/**
 * Serialized reload. If a reload is in flight, callers share ONE trailing full
 * pass that starts after it finishes — a caller that just wrote new integration
 * files is guaranteed a discover+setup pass starting at or after its call,
 * while N concurrent callers cause at most one queued rebuild.
 *
 * `prepareActivation` runs after the staged generation's setup and before any
 * request can see it; a refusal discards the generation and the current one
 * keeps serving. A failure after
 * `prepareActivation` resolved also leaves the current generation serving.
 */
export async function reloadIntegrations(
  context?: AdministrativeConfigurationReadContext,
  prepareActivation?: (staged: StagedIntegrationGeneration) => Promise<void>,
): Promise<ReloadResult> {
  if (context || prepareActivation) {
    if (context) assertAdministrativeConfigurationRead(context);
    // Give each candidate a pass with its own configuration snapshot.
    while (activeReload) await activeReload.catch(() => undefined);
    activeReload = doReloadIntegrations(context, prepareActivation).finally(() => {
      activeReload = null;
    });
    return activeReload;
  }
  if (!activeReload) {
    activeReload = doReloadIntegrations().finally(() => {
      activeReload = null;
    });
    return activeReload;
  }
  if (!pendingReload) {
    pendingReload = activeReload
      .catch(() => undefined)
      .then(() => {
        pendingReload = null;
        return reloadIntegrations();
      });
  }
  return pendingReload;
}

/**
 * Build a complete integration generation off to the side, synchronously swap
 * every request-visible registry after setup succeeds, and only then retire the
 * previous generation. A failed rebuild is discarded without disturbing the
 * integrations that are currently serving requests.
 */
async function doReloadIntegrations(
  context?: AdministrativeConfigurationReadContext,
  prepareActivation?: (staged: StagedIntegrationGeneration) => Promise<void>,
): Promise<ReloadResult> {
  const generationId = randomUUID();
  if (!_fastify) throw new Error("Integration host not initialized");
  if (context) assertAdministrativeConfigurationRead(context);

  const previousCount = integrations.size;
  const previousIntegrations = Array.from(integrations.values());
  const next = new Map<string, LoadedIntegration>();
  const activationScope = createActivationTransactionScope();
  /** Integrations whose setup ran for this generation and may have staged tasks. */
  const staged = new Set<string>();

  try {
    beginIntegrationRouteStaging();
    beginPlaceResolverStaging();

    // Re-discover and re-setup (topological sort by dependencies, same as cold start).
    const discovered = await discoverManifests(_integrationDirs, _fastify.log);
    const sorted = topologicalSort(discovered);
    if (
      context &&
      (sorted.length !== context.integrations.length ||
        sorted.some((item) => {
          const captured = context.integrations.find((i) => i.id === item.manifest.id);
          return (
            !captured ||
            captured.directory !== item.directory ||
            (captured.declaredManifestJson ?? JSON.stringify(captured.manifest)) !==
              JSON.stringify(item.manifest)
          );
        }))
    )
      throw Error("Captured integration registry changed");

    // Reload capability bindings and service registry for requires: resolution.
    let reloadBindings = new Map<string, Map<string, string>>();
    try {
      reloadBindings = await loadAllBindingsByIntegration(context);
    } catch {
      throw Error("Captured integration bindings unavailable");
    }

    let reloadServices: ReturnType<ReturnType<typeof getServiceRegistry>["list"]> = [];
    try {
      const registry = getServiceRegistry();
      reloadServices = structuredClone(context ? [...context.services] : registry.list());
    } catch {
      if (context) throw Error("Captured service registry unavailable");
      _fastify.log.debug("Service registry unavailable during reload");
    }

    const gates = await readInstalledLoadGates(sorted, { retry: false, log: hostLog });
    const {
      configOf,
      orders: stagedProviderOrders,
      hostedTransitousAllowed,
    } = await prepareGenerationConfig(
      sorted,
      context
        ? (manifest, directory) =>
            resolveIntegrationConfigWithSourcesStrict(manifest, directory, context)
        : resolveConfigWithSources,
      gates,
      context?.env,
    );

    const services = generationServices(reloadServices, reloadBindings, _fastify);
    const incoming = incomingManifests(sorted, _fastify.log, previousIntegrations);
    for (const [id, { manifest, directory, isBuiltIn, extensionId }] of incoming) {
      const config = await configOf(manifest, directory);
      const { integration, log } = prepareIntegration(
        id,
        manifest,
        config,
        directory,
        isBuiltIn,
        _fastify,
        hostedTransitousAllowed,
      );

      const gate = isBuiltIn ? undefined : gates.get(directory);
      if (gate) {
        holdBack(integration, gate, log);
        next.set(id, integration);
        continue;
      }

      if (!integration.enabled) {
        next.set(id, integration);
        continue;
      }

      const setupContext = buildIntegrationContext({
        integration,
        log,
        extensionId,
        services,
        integrationsByDomain: (domain) =>
          Array.from(next.values()).filter(
            (candidate) => candidate.enabled && candidate.manifest.domains.includes(domain),
          ),
        incoming,
        providerOrders: stagedProviderOrders,
        activationScope,
        liveIntegrations: integrations,
        scheduler: integrationScheduler,
        hostLog,
        fastifyLog: _fastify.log,
      });

      staged.add(id);
      try {
        if (
          (await loadIntegrationBackend(setupContext, { hostLog, fastifyLog: _fastify.log })) ===
          "left-out"
        ) {
          next.set(id, integration);
          continue;
        }

        stageIntegrationRuntimeEvidence(integration, generationId);
        next.set(id, integration);
        log.info(`Integration ${id} v${manifest.version ?? "unknown"} reloaded successfully`);
      } catch (err) {
        _fastify.log.error(err, `Failed to stage integration ${id}; keeping current generation`);
        next.delete(id);
        await setupContext.discardSetup();
        throw err;
      }
    }

    if (prepareActivation) {
      for (const integration of next.values()) {
        if (integration.enabled) services.assertCurrent(integration);
      }
      await prepareActivation({ generationId, integrations: next });
    }

    // No awaits in this block: request handlers see the entire old graph or the
    // entire new graph, never a mixture of registry/routes/resolver generations.
    for (const integration of next.values()) {
      if (integration.enabled) services.assertCurrent(integration);
    }
    activationScope.activate();
    integrations.clear();
    for (const [id, integration] of next) integrations.set(id, integration);
    incoming.clear();
    retainDescribedFileSets(integrations.values());
    providerOrders = stagedProviderOrders;
    commitIntegrationRouteStaging();
    commitPlaceResolverStaging();
    activationScope.complete();
    // The previous generation stops serving here. Revoking it before the next
    // await keeps its late work out of the registries just committed.
    for (const integration of previousIntegrations) revokeIntegrationScope(integration);
    // Its tasks stop ticking and their runs are aborted; the new generation's
    // tasks wait for a run that is still going.
    for (const integration of previousIntegrations) integrationScheduler().retire(integration.id);
    integrationScheduler().activate([...next.keys()]);
  } catch (err) {
    // Revoke the whole abandoned graph synchronously before restoring the
    // live registries or awaiting the first shutdown handler.
    for (const integration of next.values()) revokeIntegrationScope(integration);
    for (const rollbackError of activationScope.rollback()) {
      _fastify.log.warn(rollbackError, "Failed to roll back staged integration activation");
    }
    for (const id of staged) integrationScheduler().discard(id);
    rollbackIntegrationRouteStaging();
    rollbackPlaceResolverStaging();
    // The staged generation's sets go; the committed one keeps serving.
    retainDescribedFileSets(integrations.values());
    for (const integration of next.values()) {
      // Best effort cleanup for resources created by the failed generation.
      await runShutdownHandlers(integration, integration.shutdownHandlers, () => {}, hostLog);
    }
    throw err;
  }

  runIntegrationSourcesChangedHook(_fastify.log);

  // Request-visible state is now committed. Refresh dependent indexes and
  // invalidate derived caches before retiring the previous generation. The
  // index reads the live registry, so it carries the lists runtime
  // integrations supplied while staging and nothing of the retired generation.
  await refreshAttributionFromRegistry(integrations, _fastify.log);
  await refreshSubjectDataHandlers(hostLog);

  const enabledCount = Array.from(integrations.values()).filter((i) => i.enabled).length;
  _fastify.log.info(
    `Reloaded integrations: ${integrations.size} total (${enabledCount} enabled), was ${previousCount}`,
  );

  for (const integration of previousIntegrations) {
    // Best effort retirement of the previous generation.
    await runShutdownHandlers(integration, integration.shutdownHandlers, () => {}, hostLog);
  }

  return {
    message: "Integrations reloaded",
    reloaded: integrations.size,
    enabled: enabledCount,
  };
}

/**
 * Runs the shutdown handlers of every integration as the process stops. Each
 * installed integration runs its handlers in order, side by side with the
 * other installed integrations, and all of them share
 * `PROCESS_SHUTDOWN_BUDGET_MS`: once it is spent, the integrations still
 * running are named in a warning and shutdown goes on without them. A
 * built-in's handlers run sequentially with the usual per-handler deadline.
 */
export async function shutdownIntegrations(): Promise<void> {
  // Before the shutdown handlers: no task starts or keeps running beside them.
  stopIntegrationTasks();
  await shutdownLoadedIntegrations(integrations.values(), hostLog);
  integrations.clear();
  providerOrders = new Map();
  resetIntegrationRoutes();

  const idx = getAttributionIndex();
  if (idx) {
    idx.close();
    setAttributionIndex(null);
  }

  const ph = getProviderHealth();
  if (ph) {
    ph.close();
    setProviderHealth(null);
  }
}

// The attention item can name the integration that was loading during the crashes.
setSafeModeHost({
  integrationName: (integrationId) => integrations.get(integrationId)?.manifest.name,
});
