import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";
import { parseOsmQueryEngineSeed } from "@openmapx/core/utils/platform-endpoints";
import { readCommunityServices } from "./community-service-inventory";
import { createApiOpsClient } from "./ops-client";
import {
  loadOsmQuerySettings,
  recomputeOsmQueryEngineState,
  setOsmQueryRegistryReader,
} from "./osm-query-engine-state";

const {
  APPLIED_SERVICES_ENV,
  expandServiceSelection,
  parseServiceIdList,
  readAppliedServiceSelection,
  readDesiredSelection,
  resolveRequirement,
  ServiceRegistry,
} = services;
type IntegrationManifestRequires = NonNullable<services.IntegrationRequirement[] | undefined>;

let registry: ApiServiceRegistry | null = null;
const warnings: string[] = [];

/**
 * The services the applied generation enabled. Its render bakes them into
 * the API container; an API running on the host (development) reads the deployment
 * itself, and before any render, the operator's selection.
 */
function appliedServiceIds(
  rootDir: string,
  loaded: readonly services.LoadedService[],
): ReadonlySet<string> {
  const baked = parseServiceIdList(process.env[APPLIED_SERVICES_ENV]);
  if (baked)
    return new Set([
      ...baked,
      ...parseOsmQueryEngineSeed(process.env).map(({ serviceId }) => serviceId),
    ]);
  const infraDir = join(rootDir, "infra", "docker");
  // A service the generation selected that is no longer installed is left
  // out with a warning, as a baked list naming it would be: a failed
  // extension install's rollback removes the service's repository before it
  // restores the selection, and that restore needs this registry.
  const applied = readAppliedServiceSelection(infraDir, loaded);
  if (applied) {
    if (applied.missingIds.length > 0)
      warnings.push(`Applied service(s) are not installed: ${applied.missingIds.join(", ")}`);
    return applied.enabledIds;
  }
  const desired = readDesiredSelection(infraDir);
  const selection = expandServiceSelection([...loaded], desired.roots, {
    allowMissingSelected: desired.source === "default",
  });
  if (selection.missingIds.length > 0) {
    warnings.push(`Selected service(s) are not installed: ${selection.missingIds.join(", ")}`);
  }
  warnings.push(...selection.warnings);
  return selection.enabledIds;
}

const COMMUNITY_READ_TIMEOUT_MS = 15_000;
const COMMUNITY_RETRY_MS = 60_000;
const SELECTION_UNAVAILABLE =
  "Committed service selection unavailable; retaining the container seed.";
const AGENT_UNREACHABLE = "The operations agent is unreachable";

interface CommunityServices {
  services: services.LoadedService[];
  repositoryByService: Map<string, string>;
}

/** The last community services the operations agent reported. */
let lastCommunityServices: CommunityServices | null = null;
let communityRetry: NodeJS.Timeout | null = null;
// A timer hands off its recovery obligation to any superseding init.
// Only installing a registry discharges it.
let recoveryPending = false;
let registryGeneration = 0;
let retryWarning: string | undefined;
let selectionWarning: string | undefined;
let logWarning: ((message: string) => void) | undefined;

function retryRegistry(message: string): void {
  if (retryWarning !== message) logWarning?.(message);
  retryWarning = message;
  scheduleCommunityRetry();
}

function scheduleCommunityRetry(): void {
  if (communityRetry) return;
  communityRetry = setTimeout(() => {
    communityRetry = null;
    recoveryPending = true;
    const missing = !registry;
    const recovery = missing ? initServiceRegistry() : refreshCommunityServices();
    const generation = registryGeneration;
    recovery.catch(() => {
      if (generation !== registryGeneration) return;
      retryRegistry(
        missing
          ? "Service recovery has no registry. Retrying initialization in 60 seconds."
          : "Service registry refresh failed. Retrying in 60 seconds.",
      );
    });
  }, COMMUNITY_RETRY_MS);
  communityRetry.unref();
}

/**
 * Community services from the operations agent, which owns its community
 * store; the API container has no host checkout. While the
 * agent is unreachable the last reported list stays in use and a retry is
 * scheduled, unless `strict` asks for the failure instead. An API run on the
 * host without an agent configured (development) returns null and reads the
 * agent's repository records from the checkout instead.
 */
async function readAgentCommunityServices(
  strict: boolean,
  generation: number,
): Promise<CommunityServices | null> {
  if (!process.env.OPS_AGENT_URL?.trim()) return null;
  try {
    const snapshot = await readCommunityServices({
      signal: AbortSignal.timeout(COMMUNITY_READ_TIMEOUT_MS),
    });
    if (generation !== registryGeneration) return null;
    for (let index = warnings.length - 1; index >= 0; index -= 1) {
      if (warnings[index]?.startsWith(AGENT_UNREACHABLE)) warnings.splice(index, 1);
    }
    warnings.push(...snapshot.problems);
    lastCommunityServices = {
      services: snapshot.services.map((service) => ({
        // Nothing verifies a repository's own label, so the admin never shows
        // one of its services as verified.
        manifest: { ...service.manifest, quality: "community" },
        directory: service.directory,
        isBuiltIn: false,
        enabled: false,
        ...(service.extensionId === null
          ? {}
          : {
              extension: { id: service.extensionId, approvedGrants: [...service.approvedGrants] },
            }),
      })),
      repositoryByService: new Map(
        snapshot.services.map((service) => [service.manifest.id, service.repository]),
      ),
    };
  } catch (error) {
    if (strict) throw error;
    if (generation !== registryGeneration) return null;
    warnings.push(
      lastCommunityServices
        ? `${AGENT_UNREACHABLE}; community services are shown as last reported.`
        : `${AGENT_UNREACHABLE}; community services are not shown yet.`,
    );
    scheduleCommunityRetry();
  }
  return lastCommunityServices ?? { services: [], repositoryByService: new Map() };
}

/** The enabled set last applied to the registry, including ids it has not loaded yet. */
let appliedIds: ReadonlySet<string> = new Set();
/** A committed snapshot or in-process apply supersedes the container environment. */
let engineSeed: ReturnType<typeof parseOsmQueryEngineSeed> | undefined;
let selectionSource: "seed" | "host" | "committed" = "seed";

function hasCommittedSelection(): boolean {
  return selectionSource === "committed";
}

/** The protected API container survives selection applies. Its env may be
 * older than the active generation even after a process restart. */
async function restoreAppliedSelection(generation: number): Promise<void> {
  if (hasCommittedSelection() || !parseServiceIdList(process.env[APPLIED_SERVICES_ENV])) {
    selectionWarning = undefined;
    return;
  }
  if (!process.env.OPS_AGENT_URL?.trim()) {
    selectionWarning =
      "Container selection unverified because OPS_AGENT_URL is unset. Configure the operations agent and restart the API.";
    logWarning?.(selectionWarning);
    return;
  }
  try {
    const result = await createApiOpsClient().execute(
      { kind: "configuration.inspect", includeServiceSelection: true },
      { signal: AbortSignal.timeout(COMMUNITY_READ_TIMEOUT_MS) },
    );
    if (result.execution !== "sync" || !result.value.revisionId || !result.value.serviceSelection)
      throw new Error("Missing committed selection");
    // A concurrent apply while we waited is newer than this observation.
    if (generation !== registryGeneration || hasCommittedSelection()) return;
    appliedIds = new Set(result.value.serviceSelection.enabledServiceIds);
    engineSeed = result.value.serviceSelection.osmQueryEngines;
    selectionSource = "committed";
    selectionWarning = undefined;
  } catch {
    if (generation !== registryGeneration || hasCommittedSelection()) return;
    if (selectionWarning !== SELECTION_UNAVAILABLE) logWarning?.(SELECTION_UNAVAILABLE);
    selectionWarning = SELECTION_UNAVAILABLE;
    scheduleCommunityRetry();
  }
}

class ApiServiceRegistry extends ServiceRegistry {
  override applyEnabledIds(enabledIds: Set<string>): void {
    appliedIds = new Set(enabledIds);
    selectionSource = "committed";
    selectionWarning = undefined;
    super.applyEnabledIds(enabledIds);
    recomputeOsmQueryEngineState();
  }

  applyInitialEnabledIds(enabledIds: Set<string>): void {
    appliedIds = new Set(enabledIds);
    super.applyEnabledIds(enabledIds);
    recomputeOsmQueryEngineState();
  }
}

async function loadRegistry(community: CommunityServices | null): Promise<ApiServiceRegistry> {
  const next = new ApiServiceRegistry({
    rootDir: findRepoRoot(),
    warnings,
    ...(community ? { communityServices: community.services } : {}),
  });
  await next.load();
  return next;
}

/**
 * Load the registry and the services the applied generation enabled. With
 * `strict`, an unreachable operations agent fails the call instead of falling
 * back to the last reported community services; an extension change must see
 * what the agent holds now.
 */
export async function initServiceRegistry(options: { strict?: boolean } = {}): Promise<void> {
  // Reset warnings on each init so a hot-reload path doesn't accumulate stale entries.
  warnings.length = 0;
  const generation = ++registryGeneration;
  try {
    await initializeRegistry(generation, options.strict === true);
  } catch (error) {
    if (generation === registryGeneration && recoveryPending) scheduleCommunityRetry();
    throw error;
  }
}

async function initializeRegistry(generation: number, strict: boolean): Promise<void> {
  const next = await loadRegistry(await readAgentCommunityServices(strict, generation));
  if (generation !== registryGeneration) return;
  await restoreAppliedSelection(generation);
  if (generation !== registryGeneration) return;
  const baked = parseServiceIdList(process.env[APPLIED_SERVICES_ENV]);
  // Compute the applied set before installing `next`, so a failure here keeps
  // the previous registry. The apply recomputes the OSM query engine state,
  // which reads the installed registry.
  const enabledIds =
    hasCommittedSelection() && baked !== null
      ? new Set(appliedIds)
      : new Set(appliedServiceIds(findRepoRoot(), next.list()));
  // On the host the selection was read from disk above. In a container
  // only inspection or a committed apply can supersede the baked seed.
  if (baked === null) selectionSource = "host";
  else if (!hasCommittedSelection()) selectionSource = "seed";
  registry = next;
  next.applyInitialEnabledIds(enabledIds);
  recoveryPending = false;
  retryWarning = undefined;
}

/**
 * Boot: read the OSM query settings first, so the first apply already orders
 * the engines, then load the registry. An unreadable setting (a stored value
 * that no longer validates, a database error) blocks public dispatch and never
 * keeps the registry from starting; a registry failure is logged too.
 */
export async function initServiceRegistryAtBoot(log: {
  info(message: string): void;
  warn(error: unknown, message: string): void;
}): Promise<void> {
  logWarning = (message) => log.warn({}, message);
  try {
    await loadOsmQuerySettings();
  } catch (error) {
    log.warn(error, "OSM query settings could not be read. Public Overpass is disabled.");
  }
  try {
    await initServiceRegistry();
    log.info("Service registry initialized");
  } catch (error) {
    retryWarning = "Service registry initialization failed. Retrying in 60 seconds.";
    log.warn(error, retryWarning);
    scheduleCommunityRetry();
  }
}

/**
 * Pick up the agent's community services after it was unreachable, keeping the
 * enabled set last applied rather than re-reading the selection baked in at
 * startup. That set can name community services the registry only now loads.
 */
async function refreshCommunityServices(): Promise<void> {
  // An explicit reload supersedes this retry, including its repository map.
  const generation = registryGeneration;
  const community = await readAgentCommunityServices(false, generation);
  if (generation !== registryGeneration) return;
  const next = await loadRegistry(community);
  if (generation !== registryGeneration) return;
  await restoreAppliedSelection(generation);
  if (generation !== registryGeneration) return;
  registry = next;
  next.applyInitialEnabledIds(new Set(appliedIds));
  recoveryPending = false;
  retryWarning = undefined;
}

/** The repository a community service was installed from, as the operations agent reports it. */
export function communityServiceRepository(serviceId: string): string | undefined {
  return lastCommunityServices?.repositoryByService.get(serviceId);
}

/** Restore job-local IDs without losing unloaded services or changing the reload policy. */
export function restoreEnabledServiceIds(ids: readonly string[]): void {
  if (!registry) throw new Error("Service registry not initialized");
  registry.applyInitialEnabledIds(new Set([...appliedIds, ...ids]));
}

export function getServiceRegistry(): InstanceType<typeof ServiceRegistry> {
  if (!registry) throw new Error("Service registry not initialized");
  return registry;
}

export function getServiceRegistryWarnings(): string[] {
  return [
    ...warnings,
    ...[selectionWarning, retryWarning].filter((message): message is string => !!message),
  ];
}

/**
 * Resolve a reachable URL for a service by its id, using internal Docker networking.
 * Services only expose `expose:` ports (no host binding by default), reachable by
 * their project-unique name (`openmapx-<id>`) on the stack's internal networks.
 */
export function serviceUrl(serviceId: string): string | null {
  if (!registry) return null;
  const svc = registry.get(serviceId);
  if (!svc?.enabled) return null;
  const port = svc.manifest.container.expose?.[0];
  if (!port) return null;
  return `http://${services.serviceNetworkAlias(serviceId)}:${port}`;
}

export interface ResolvedRequiredService {
  serviceId: string;
  url: string;
  enabled: boolean;
}

export interface ResolveRequiresOptions {
  manifestId: string;
  requires: IntegrationManifestRequires | undefined;
  loadedServices: ReturnType<InstanceType<typeof ServiceRegistry>["list"]>;
  bindings: Map<string, string>;
  /** Called for each unsatisfied non-optional requirement so the caller can warn. */
  onUnsatisfied?: (req: services.IntegrationRequirement, reason: string) => void;
}

/**
 * Resolve every `requires:` entry on an integration manifest into a map keyed by
 * service slug or capability name. Used by both `initIntegrations` and the
 * dev-mode reload path so behaviour stays consistent across cold start + reload.
 */
export function resolveRequiresForIntegration(
  opts: ResolveRequiresOptions,
): Map<string, ResolvedRequiredService> {
  const out = new Map<string, ResolvedRequiredService>();
  if (!registry) return out;

  for (const req of opts.requires ?? []) {
    const result = resolveRequirement(opts.loadedServices, req, { bindings: opts.bindings });
    if (!result.satisfied || !result.match) {
      if (!req.optional) {
        opts.onUnsatisfied?.(req, result.reason ?? "unknown");
      }
      continue;
    }

    // requireEntrySchema's refine guarantees exactly one of service/capability is set.
    const key = req.service ?? req.capability;
    if (!key) continue;

    const url = serviceUrl(result.match.serviceId);
    if (!url) continue;

    const svc = registry.get(result.match.serviceId);
    out.set(key, {
      serviceId: result.match.serviceId,
      url,
      enabled: svc?.enabled ?? false,
    });
  }

  return out;
}

// Before the registry exists or after a failed init, settings still apply to the render-time seed.
setOsmQueryRegistryReader(() =>
  registry
    ? {
        services: registry.list(),
        appliedIds,
        engineSeed,
        selectionVerified: selectionSource !== "seed",
      }
    : undefined,
);
