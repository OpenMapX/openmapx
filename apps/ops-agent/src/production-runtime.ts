import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type ControlInstallation,
  type LeaseStore,
  leasedUntilByService,
} from "@openmapx/core/build-artifacts";
import { type OpsOperation, SERVICE_ACTIONS, type ServiceActionDecision } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  type AdministrativeReleaseEffects,
  type AdministrativeReleaseRuntimeOptions,
  createAdministrativeRuntime,
  createDefaultFixedCli,
  createDefaultReleaseEffects,
  type FixedCliRunner,
} from "./administrative-runtime";
import { BackupClaims } from "./backup-claims";
import { installBackupPruneRuntime } from "./backup-prune-runtime";
import { BackupStreams } from "./backup-streams/store";
import { installCatalogApprovalRuntime } from "./catalog-approval-runtime";
import { installCatalogValidationInputsRuntime } from "./catalog-validation-inputs";
import {
  type CommunityRepositoryStore,
  installCommunityRepositoryRuntime,
} from "./community-repositories";
import type { ConfigurationCandidateSource } from "./configuration-candidate-source";
import { inspectConfigurationHandoffPrerequisite } from "./configuration-handoff";
import { installConfigurationHardlinksRuntime } from "./configuration-hardlinks-runtime";
import { installConfigurationReleaseImagesRuntime } from "./configuration-release-images-pull";
import { installCoreServiceRuntime } from "./core-service-runtime";
import {
  createDockerRuntime,
  type DockerRuntimeOptions,
  runContainedProcess,
} from "./docker-runtime";
import { installExtensionDatabaseRuntime } from "./extension-database-runtime";
import { installExtensionResourcesRuntime } from "./extension-resources-runtime";
import { installHostStorageRuntime } from "./host-storage-runtime";
import { installImageStageRuntime } from "./image-stage-runtime";
import { type IntegrationStore, installIntegrationRuntime } from "./integration-store";
import { releaseMaintenanceUnsettled } from "./maintenance";
import {
  assertOwnedMaintenanceRecreateRuntime,
  registerConfigurationMaintenanceSource,
} from "./maintenance-source";
import {
  createOwnedServiceResolver,
  type OwnedServiceResolver,
  ownedServiceRevisionId,
} from "./owned-services";
import { serviceActionForOperation } from "./policy";
import { installReleaseStatusRuntime } from "./release-status-runtime";
import { type OpsExecutionContext, OpsExecutionFailure, type OpsRuntime } from "./runtime";
import {
  decideRetiredServiceOperation,
  decideServiceAction,
  type ServiceAuthority,
} from "./service-action-policy";
import { installServiceLifecycleRuntime } from "./service-lifecycle-runtime";
import { installServicePullRuntime } from "./service-pull-runtime";
import { installServicesStatsRuntime } from "./services-stats";
import { resolveBootstrapEnabledServiceIds } from "./startup-authority";
import { installTransitCredentialsRuntime } from "./transit-credentials-runtime";
import { createTransitousLockRuntime } from "./transitous-lock-runtime";
import {
  guardedGenerationServices,
  installTrustedConfigurationRuntime,
  readTrustedEnabledServiceIds,
  retiredServiceIds,
  type TrustedConfigurationAuthoritySnapshot,
} from "./trusted-config-runtime";

export interface ProductionOpsRuntimeOptions {
  rootDir: string;
  stack: services.StackPaths;
  loadAuthority(): Promise<TrustedConfigurationAuthoritySnapshot>;
  communityRepositories: CommunityRepositoryStore;
  integrationStore?: IntegrationStore;
  releaseRuntimeOptions?: AdministrativeReleaseRuntimeOptions;
  docker?: Pick<DockerRuntimeOptions, "execFile" | "followLogs" | "fileExists">;
  runFixedCli?: FixedCliRunner;
  candidateSource?: ConfigurationCandidateSource;
  /** The API's token, which keys the backup prune proof and the transit credentials revision. */
  apiToken?: string;
  leases?: Pick<LeaseStore, "list">;
  /** The agent's control installation, whose maintenance records `release.status` reads. */
  controlInstallation?: ControlInstallation;
}
const registeredServiceSources = new WeakMap<
  OpsRuntime,
  ProductionOpsRuntimeOptions["loadAuthority"]
>();
/**
 * Literal factory-owned registry source; requests cannot supply this list.
 * Retired services stay registered targets, so the steps an earlier release
 * froze for them and their removal are still admitted.
 */
export async function productionRegisteredServiceIds(runtime: OpsRuntime): Promise<string[]> {
  const load = registeredServiceSources.get(runtime);
  if (!load) throw Error("Production service registry unavailable");
  const authority = await load();
  return [
    ...authority.services.map((service) => service.manifest.id),
    ...retiredServiceIds(authority),
  ].sort();
}
const resolvers = new WeakMap<OpsRuntime, OwnedServiceResolver>();
const releaseAdapters = new WeakMap<OpsRuntime, AdministrativeReleaseEffects>();
const backupReads = new WeakMap<
  OpsRuntime,
  { claims: BackupClaims; streams: BackupStreams | undefined }
>();

/**
 * The production runtime's one set of read claims on backups and its backup
 * streams; no streams without the API's token, which keys their capabilities.
 */
export function productionBackupReads(runtime: OpsRuntime): {
  claims: BackupClaims;
  streams: BackupStreams | undefined;
} {
  const reads = backupReads.get(runtime);
  if (!reads) throw Error("Production backup reads unavailable");
  return reads;
}

/** Release resolution and the pin clear run under the configuration
 * generation writer, after the staged-coordinator release-write check. */
function installReleaseCapabilityBoundary(
  runtime: OpsRuntime,
  rootDir: string,
  infraDir: string,
  base: AdministrativeReleaseEffects,
  owned: OwnedServiceResolver,
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>,
  loadAuthority: ProductionOpsRuntimeOptions["loadAuthority"],
): AdministrativeReleaseEffects {
  const withSource = async <T>(
    signal: AbortSignal,
    action: (writer: services.ConfigurationGenerationWriter) => Promise<T>,
  ): Promise<T> => {
    try {
      return await services.withConfigurationGenerationWriter(infraDir, action, signal);
    } catch (error) {
      if (
        error instanceof services.ConfigurationGenerationError &&
        (error.cause instanceof OpsExecutionFailure ||
          error.cause instanceof services.ReleaseChannelDisabledError)
      )
        throw error.cause;
      throw error;
    }
  };
  // Clearing the pin renders the applied generation again without it; running
  // containers keep their images until they are next recreated.
  runtime["release.clear"] = async (operation, context) =>
    withSource(context.signal, async (writer) => {
      context.signal.throwIfAborted();
      const current = services.currentConfigurationGeneration(infraDir);
      if (
        !current ||
        services.readGenerationRelease(infraDir, current)?.manifest.release !== operation.releaseId
      )
        throw Error("Release selection changed");
      const { release: _pinned, ...input } = services.readGenerationConfiguration(
        infraDir,
        current,
      );
      const authority = await loadAuthority();
      const configuration = {
        infraDir,
        services: authority.services,
        integrationSchemas: authority.integrationSchemas,
        input,
        allowMissingSelected: true,
        release: null,
      };
      const engines = await guardedGenerationServices(configuration, execFile, context.signal);
      await writer.commit({
        ...configuration,
        services: engines.services,
        engineHolds: engines.holds,
        expectedCurrentRevisionId: current,
        imageIds: (references) =>
          services.inspectLocalImageIds(
            references,
            async (args) =>
              (
                await execFile("docker", args, {
                  signal: context.signal,
                  timeout: 15000,
                  maxBuffer: 4096,
                })
              ).stdout,
          ),
        signal: context.signal,
      });
      return { releaseId: operation.releaseId, cleared: true as const };
    });
  return {
    ...base,
    resolve: (context) => withSource(context.signal, () => base.resolve(context)),
    inspectSystem: async (context) => {
      const inspection = await base.inspectSystem(context);
      let maintenanceReady = false;
      if (inspection.dockerReachable && inspection.composeReady)
        try {
          const containers = await owned.inspectOwnedServices(context.signal),
            agent = containers.find((row) => row.serviceId === "ops-agent"),
            coordinator = containers.find((row) => row.serviceId === "data-manager");
          if (agent?.state === "running" && coordinator?.state === "running") {
            await inspectConfigurationHandoffPrerequisite({
              rootDir,
              containerId: agent.containerId,
              imageId: agent.provenance.imageId,
              signal: context.signal,
              runDocker: async (args, io) =>
                (
                  await execFile("docker", args, {
                    signal: io.signal,
                    timeout: 15_000,
                    maxBuffer: 1024 * 1024,
                  })
                ).stdout,
            });
            maintenanceReady = true;
          }
        } catch {
          // Availability is a read-only observation. The actual candidate
          // repeats every prerequisite before acquiring or applying ownership.
        }
      return { ...inspection, maintenanceReady };
    },
  };
}
export function productionReleaseEffects(runtime: OpsRuntime): AdministrativeReleaseEffects {
  const effects = releaseAdapters.get(runtime);
  if (!effects) throw new Error("Production release adapter missing");
  return effects;
}
export function productionOwnedServices(runtime: OpsRuntime): OwnedServiceResolver {
  const resolver = resolvers.get(runtime);
  if (!resolver) throw new Error("Production ownership resolver missing");
  return resolver;
}

export function serviceActionAuthority(
  authority: TrustedConfigurationAuthoritySnapshot,
  infraDir: string,
): ServiceAuthority {
  const retired = retiredServiceIds(authority);
  return {
    revisionId: authority.revisionId,
    enabledServiceIds:
      readTrustedEnabledServiceIds(infraDir, authority.services, retired) ??
      resolveBootstrapEnabledServiceIds(
        authority.services,
        services.readDesiredSelection(infraDir),
        retired,
      ),
    retiredServiceIds: retired,
    services: authority.services.map((service) => ({
      serviceId: service.manifest.id,
      isBuiltIn: service.isBuiltIn,
      buildable: !!service.manifest.buildCommand,
      creationDependencies: services.serviceCreationDependencyIds(authority.services, [
        service.manifest.id,
      ]),
    })),
  };
}

const DRIFT_HASH_TIMEOUT_MS = 5_000;

/**
 * `docker compose config --hash` of a generation with the project directory
 * of the generation that created the containers, kept per base while the
 * revision, its compose file's modification time and `.env` (which Compose
 * interpolates) are unchanged, so the synchronous `services.inspect` reruns
 * Compose only after a change.
 */
function cachedConfigHashReader(execFile: NonNullable<DockerRuntimeOptions["execFile"]>) {
  let cached: { key: string; byBase: Map<string, Record<string, string>> } | undefined;
  const stamp = (path: string): string => {
    try {
      const stat = statSync(path, { bigint: true });
      return `${stat.mtimeNs}:${stat.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  };
  return async (
    infraDir: string,
    revisionId: string,
    baseRevisionId: string,
    serviceIds: readonly string[],
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, string>>> => {
    const composeFile = services.configurationGenerationComposeFile(infraDir, revisionId);
    const key = JSON.stringify([revisionId, stamp(composeFile), stamp(join(infraDir, ".env"))]);
    if (cached?.key !== key) cached = { key, byBase: new Map() };
    let hashes = cached.byBase.get(baseRevisionId);
    if (!hashes) {
      hashes = {};
      cached.byBase.set(baseRevisionId, hashes);
    }
    const known = hashes;
    const wanted = serviceIds.filter((id) => !Object.hasOwn(known, id));
    if (wanted.length > 0) {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(DRIFT_HASH_TIMEOUT_MS)]);
      const read = await services.readComposeConfigHashes(
        services.generationComposeArgs(infraDir, revisionId, baseRevisionId),
        wanted,
        async (args) =>
          (
            await execFile("docker", [...args], {
              signal: bounded,
              timeout: DRIFT_HASH_TIMEOUT_MS,
              maxBuffer: 1024 * 1024,
              env: services.composeEnvironment(),
            })
          ).stdout,
      );
      Object.assign(known, read);
    }
    return Object.fromEntries(serviceIds.map((id) => [id, known[id] ?? ""]));
  };
}

/** The production installer order; test seams are external I/O, never lifecycle handlers. */
export async function createProductionOpsRuntime(
  options: ProductionOpsRuntimeOptions,
): Promise<OpsRuntime> {
  const initial = await options.loadAuthority();
  const owned = createOwnedServiceResolver({
    stack: options.stack,
    execFile: options.docker?.execFile ?? runContainedProcess,
    loadAuthority: options.loadAuthority,
  });
  const runtime = createDockerRuntime({
    stack: options.stack,
    fileExists: options.docker?.fileExists ?? existsSync,
    execFile: options.docker?.execFile,
    followLogs: options.docker?.followLogs,
    trafficDataRoot: join(options.stack.infraDir, "data"),
    ownedServices: owned,
    loadServices: async () => (await options.loadAuthority()).services,
    retiredServiceIds: async () => retiredServiceIds(await options.loadAuthority()),
  });
  installHostStorageRuntime(runtime, {
    infraDir: options.stack.infraDir,
    execFile: options.docker?.execFile ?? runContainedProcess,
  });
  installServicesStatsRuntime(runtime, {
    execFile: options.docker?.execFile ?? runContainedProcess,
    ownedServices: owned,
  });
  installTrustedConfigurationRuntime(runtime, {
    services: initial.services,
    integrationSchemas: initial.integrationSchemas,
    loadAuthority: options.loadAuthority,
    infraDir: options.stack.infraDir,
    rootDir: options.rootDir,
    execFile: options.docker?.execFile ?? runContainedProcess,
    ownedServices: owned,
    candidateSource: options.candidateSource,
    containerBindMounts: () =>
      services.readContainerBindMounts(
        async (args) =>
          (
            await (options.docker?.execFile ?? runContainedProcess)("docker", args, {
              signal: AbortSignal.timeout(30_000),
              timeout: 30_000,
              maxBuffer: 4 * 1024 * 1024,
            })
          ).stdout,
      ),
  });
  if (options.integrationStore) installIntegrationRuntime(runtime, options.integrationStore);
  installCommunityRepositoryRuntime(runtime, options.communityRepositories, owned);
  installExtensionDatabaseRuntime(runtime, {
    rootDir: options.rootDir,
    infraDir: options.stack.infraDir,
    uid: process.geteuid?.() ?? 0,
    execFile: options.docker?.execFile ?? runContainedProcess,
  });
  installExtensionResourcesRuntime(runtime, {
    infraDir: options.stack.infraDir,
    execFile: options.docker?.execFile ?? runContainedProcess,
    loadAuthority: options.loadAuthority,
  });
  installConfigurationHardlinksRuntime(runtime, { infraDir: options.stack.infraDir });
  const readDriftHashes = cachedConfigHashReader(options.docker?.execFile ?? runContainedProcess);
  registerConfigurationMaintenanceSource(runtime, {
    rootDir: options.rootDir,
    infraDir: options.stack.infraDir,
    candidateSource: options.candidateSource,
    stack: options.stack,
    execFile: options.docker?.execFile ?? runContainedProcess,
    loadAuthority: options.loadAuthority,
    ownedServices: owned,
    readDriftHashes,
  });
  const runFixedCli = options.runFixedCli ?? createDefaultFixedCli(options.rootDir);
  installServiceLifecycleRuntime(runtime, {
    rootDir: options.rootDir,
    infraDir: options.stack.infraDir,
    runFixedCli,
  });
  installCoreServiceRuntime(runtime, {
    infraDir: options.stack.infraDir,
    ownedServices: owned,
    loadAuthority: async () =>
      serviceActionAuthority(await options.loadAuthority(), options.stack.infraDir),
    execFile: options.docker?.execFile,
  });
  installServicePullRuntime(runtime, {
    infraDir: options.stack.infraDir,
    candidateSource: options.candidateSource,
    loadAuthority: options.loadAuthority,
    ownedServices: owned,
    execFile: options.docker?.execFile,
  });
  installImageStageRuntime(runtime, {
    infraDir: options.stack.infraDir,
    loadAuthority: options.loadAuthority,
    execFile: options.docker?.execFile,
  });
  const backupClaims = new BackupClaims();
  const backupStreams = options.apiToken
    ? new BackupStreams({ apiToken: options.apiToken, claims: backupClaims })
    : undefined;
  backupReads.set(runtime, { claims: backupClaims, streams: backupStreams });
  installBackupPruneRuntime(runtime, {
    infraDir: options.stack.infraDir,
    token: options.apiToken,
    claims: backupClaims,
  });
  const releaseEffects = installReleaseCapabilityBoundary(
    runtime,
    options.rootDir,
    options.stack.infraDir,
    createDefaultReleaseEffects(options.rootDir, options.releaseRuntimeOptions),
    owned,
    options.docker?.execFile ?? runContainedProcess,
    options.loadAuthority,
  );
  installReleaseStatusRuntime(runtime, {
    infraDir: options.stack.infraDir,
    execFile: options.docker?.execFile ?? runContainedProcess,
    ...(options.controlInstallation ? { installation: options.controlInstallation } : {}),
  });
  createTransitousLockRuntime(runtime, { rootDir: options.rootDir });
  installTransitCredentialsRuntime(runtime, {
    rootDir: options.rootDir,
    sourceToken: options.apiToken,
    stack: options.stack,
    ownedServices: owned,
    execFile: options.docker?.execFile,
  });
  installCatalogValidationInputsRuntime(runtime, {
    rootDir: options.rootDir,
    stack: options.stack,
    ownedServices: owned,
    execFile: options.docker?.execFile,
  });
  installCatalogApprovalRuntime(runtime, { rootDir: options.rootDir });
  installConfigurationReleaseImagesRuntime(runtime, {
    infraDir: options.stack.infraDir,
    rootDir: options.rootDir,
    execFile: options.docker?.execFile ?? runContainedProcess,
    ownedServices: owned,
    loadServices: async () => (await options.loadAuthority()).services,
  });
  const installation = options.controlInstallation;
  createAdministrativeRuntime(runtime, {
    rootDir: options.rootDir,
    backupClaims,
    ...(backupStreams ? { backupStreams } : {}),
    ...(installation
      ? { releaseUpdatePending: () => releaseMaintenanceUnsettled(installation) }
      : {}),
    runFixedCli,
    releaseEffects,
    loadBuildAuthority: async () => {
      const authority = await options.loadAuthority();
      const configured = serviceActionAuthority(authority, options.stack.infraDir);
      return authority.services.map((service) => ({
        serviceId: service.manifest.id,
        enabled: configured.enabledServiceIds.has(service.manifest.id),
        isBuiltIn: service.isBuiltIn,
        ...(service.manifest.buildCommand ? { buildCommand: service.manifest.buildCommand } : {}),
      }));
    },
  });
  runtime["services.inspect"] = async (_operation, context) => {
    const authority = serviceActionAuthority(await options.loadAuthority(), options.stack.infraDir);
    let leasedUntil: Map<string, string>;
    try {
      leasedUntil = leasedUntilByService(options.leases?.list() ?? []);
    } catch (cause) {
      throw Object.assign(new OpsExecutionFailure("recovery_required", {}), { cause });
    }
    const inventory = owned.inspectInventory
      ? await owned.inspectInventory(context.signal)
      : { services: await owned.inspectOwnedServices(context.signal), unverifiedServiceIds: [] };
    const unverified = new Set(inventory.unverifiedServiceIds);
    // A drift reading is an observation: without one the inspect still answers.
    let drift: Readonly<Record<string, services.ServiceDrift>> = {};
    try {
      drift = await services.serviceDrift(
        options.stack.infraDir,
        inventory.services.map((snapshot) => ({
          serviceId: snapshot.serviceId,
          containerId: snapshot.containerId,
          imageId: snapshot.provenance.imageId,
          configHash: snapshot.configHash,
          revisionId: ownedServiceRevisionId(snapshot),
        })),
        {
          readHashes: (infraDir, revisionId, baseRevisionId, serviceIds) =>
            readDriftHashes(infraDir, revisionId, baseRevisionId, serviceIds, context.signal),
        },
      );
    } catch {
      drift = {};
    }
    return {
      services: authority.services.map((service) => {
        const snapshot = inventory.services.find((entry) => entry.serviceId === service.serviceId);
        const scoped = { ...authority, services: [service] };
        const actions = Object.fromEntries(
          SERVICE_ACTIONS.map((action) => [action, decideServiceAction(scoped, snapshot, action)]),
        ) as Record<(typeof SERVICE_ACTIONS)[number], ServiceActionDecision>;
        const deadline = leasedUntil.get(service.serviceId);
        // An unverified container is neither missing nor comparable.
        const serviceDrift = unverified.has(service.serviceId)
          ? undefined
          : drift[service.serviceId];
        return {
          serviceId: service.serviceId,
          state: snapshot?.state ?? (unverified.has(service.serviceId) ? "unverified" : "stopped"),
          actions,
          ...(snapshot ? { containerId: snapshot.containerId } : {}),
          ...(snapshot?.health ? { health: snapshot.health } : {}),
          ...(snapshot?.startedAt ? { startedAt: snapshot.startedAt } : {}),
          ...(snapshot?.restartCount !== undefined ? { restartCount: snapshot.restartCount } : {}),
          ...(deadline ? { leasedUntil: deadline } : {}),
          ...(serviceDrift ? { drift: serviceDrift } : {}),
        };
      }),
    };
  };
  // Admission is not the final authorization boundary. Refresh selection and provenance at execution.
  for (const kind of [
    "service.start",
    "service.stop",
    "service.restart",
    "service.recreate",
    "service.recreateIsolated",
    "service.pull",
    "service.image.stage",
    "service.remove",
    "service.update",
    "service.build",
    "service.logs",
    "service.logs.follow",
  ] as const) {
    const action = serviceActionForOperation(kind);
    if (!action) throw new Error("Service action mapping missing");
    const handler = runtime[kind] as (
      operation: OpsOperation,
      context: OpsExecutionContext,
    ) => Promise<unknown>;
    const execute = async (
      operation: Extract<OpsOperation, { serviceId: string }>,
      context: OpsExecutionContext,
    ) => {
      context.signal.throwIfAborted();
      const registry = await options.loadAuthority();
      const authority = serviceActionAuthority(registry, options.stack.infraDir);
      const snapshot = (await owned.inspectOwnedServices(context.signal)).find(
        (s) => s.serviceId === operation.serviceId,
      );
      const encoded = context.claim.capability.values.ownedService;
      if (typeof encoded === "string") {
        const admitted = JSON.parse(encoded) as { containerId?: string; provenance?: unknown };
        if (
          !snapshot ||
          admitted.containerId !== snapshot.containerId ||
          JSON.stringify(admitted.provenance) !== JSON.stringify(snapshot.provenance)
        )
          throw new Error("Owned service claim changed");
      }
      if (operation.kind === "service.remove") {
        const id = operation.serviceId;
        const loaded = registry.services.find((service) => service.manifest.id === id);
        const owner = loaded
          ? loaded.extension?.id
          : registry.retiredServices?.find((service) => service.serviceId === id)?.extensionId;
        const { infraDir } = options.stack;
        const revision = !loaded?.isBuiltIn && services.currentConfigurationGeneration(infraDir);
        const applied =
          !!loaded?.isBuiltIn ||
          (!!revision && services.readAppliedComposeServiceIds(infraDir, revision).includes(id));
        context = { ...context, serviceRemoval: { owner: owner ?? null, applied } };
      }
      if (authority.retiredServiceIds?.has(operation.serviceId)) {
        if (!decideRetiredServiceOperation(authority, operation.serviceId, operation.kind))
          throw new Error("Service action denied");
        return handler(operation, context);
      }
      const service = authority.services.find((s) => s.serviceId === operation.serviceId);
      if (
        operation.kind === "service.remove" &&
        service &&
        !service.isBuiltIn &&
        !authority.enabledServiceIds.has(operation.serviceId)
      )
        return handler(operation, context);
      const decision = decideServiceAction(
        { ...authority, services: service ? [service] : [] },
        snapshot,
        action,
      );
      if (
        decision.available &&
        decision.execution === "workflow" &&
        operation.serviceId === "data-manager" &&
        (operation.kind === "service.recreate" || operation.kind === "service.recreateIsolated")
      )
        assertOwnedMaintenanceRecreateRuntime(operation, context);
      else if (
        !decision.available ||
        (decision.execution !== "direct" &&
          !(operation.kind === "service.image.stage" && decision.workflow === "image-stage"))
      ) {
        // A coordinator update's own pull; its handler checks it against the candidate.
        if (
          !(
            operation.kind === "service.pull" &&
            operation.serviceId === "data-manager" &&
            operation.candidateId
          )
        )
          throw new Error("Service action denied");
      }
      return handler(operation, context);
    };
    // The finite loop preserves each handler's operation/result correspondence.
    // Exclusion between writers is the lease the agent holds while this runs.
    Object.assign(runtime, { [kind]: execute });
  }
  const stackStart = runtime["stack.start"];
  runtime["stack.start"] = async (operation, context) => {
    serviceActionAuthority(await options.loadAuthority(), options.stack.infraDir);
    return stackStart(operation, context);
  };
  resolvers.set(runtime, owned);
  registeredServiceSources.set(runtime, options.loadAuthority);
  releaseAdapters.set(runtime, releaseEffects);
  return runtime;
}
