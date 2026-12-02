import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { PLATFORM_VERSION, satisfiesPlatformVersion } from "@openmapx/integration-framework";
import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import {
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
  serviceRepository,
} from "../db/schema";
import {
  failedIntegrationLoads,
  heldBackIntegrationLoads,
  reloadIntegrations,
} from "../integration-host";
import { actorUserIdOrNull } from "../utils/actor";
import { dockerComposeAction } from "../utils/docker-compose";
import { sanitizeExtensionOutputString } from "../utils/safe-log-fields";
import { getServiceSelectionSummary } from "./admin-cli";
import { JobObservationPending } from "./admin-job-failure";
import { hasRetainedAdminJobOperation } from "./admin-job-ops";
import { JobOwnershipLost } from "./admin-job-state";
import { renderAndPersistCompose, serviceStart } from "./admin-ops";
import {
  publishIntegration,
  readInstalledIntegrations,
  removeIntegration,
  settleIntegration,
} from "./agent-integrations";
import {
  inspectServiceRepository,
  publishServiceRepository,
  type RepositoryInspection,
  readCommunityServices,
  removeServiceRepository,
  settleServiceRepository,
} from "./community-repositories";
import { assertComponentOwnership } from "./extension-component-ownership";
import { criticalAdvisoryFor } from "./extension-critical-advisory";
import { ExtensionPreflightError } from "./extension-errors";
import { normalizeExtensionInstallPayload } from "./extension-install-payload";
import { assertExtensionIdRoutable } from "./extension-name-claims";
import { recoverInterruptedExtensionChanges, withExtensionChangeLock } from "./extension-recovery";
import { getKillSwitch } from "./extension-store";
import {
  completedExtensionStep,
  type ExtensionWorkflow,
  extensionDatabaseStep,
  extensionStep,
  hasExtensionPublications,
  openExtensionWorkflow,
} from "./extension-workflow";
import type { JobContext } from "./job-runner";
import { createDurableOpsKey, OpsObservationPending } from "./ops-client";
import {
  communityServiceRepository,
  getServiceRegistry,
  initServiceRegistry,
} from "./service-registry";
import { applyTrustedConfiguration } from "./trusted-config-operations";
import {
  isProvenConfigurationNonCommit,
  TrustedConfigurationApplyError,
} from "./trusted-config-outcome";

type ExtensionManifest = coreServices.ExtensionManifest;

export type ExtensionTrust = "built-in" | "verified" | "community";

export interface InstallExtensionOptions {
  manifest: ExtensionManifest;
  /** Catalog/source URL the bundle came from (null for raw install-by-manifest). */
  sourceUrl?: string;
  sourceTrust: ExtensionTrust;
  actorId?: string;
  /** Fingerprint returned by previewExtensionInstall for the exact port-bearing snapshot. */
  hostPortConfirmation?: string;
}

export interface ExtensionInstallServicePreview {
  id: string;
  name: string;
  version: string;
  repositoryCommit: string;
  hostPorts: Array<{
    host: number;
    container: number;
    protocol: "tcp" | "udp";
    bindAddress: string;
  }>;
  securityRating: coreServices.ServiceSecurityRating;
}

export interface ExtensionInstallPreview {
  extension: { id: string; name: string; version: string };
  sourceTrust: ExtensionTrust;
  services: ExtensionInstallServicePreview[];
  requiresHostPortConfirmation: boolean;
  confirmation: string;
}

/**
 * The validated, immutable result of preflight. `applyExtensionInstall` accepts
 * only this, so every identity, ownership, and revocation decision is made
 * before the first filesystem, registry, database, or container mutation.
 */
export interface ExtensionInstallPreflight {
  readonly manifest: ExtensionManifest;
  readonly components: readonly coreServices.ExtensionComponentRef[];
  readonly serviceRepos: ReadonlyMap<
    string,
    ExtensionManifest["services"] extends Array<infer S> | undefined ? S : never
  >;
}

export { ExtensionPreflightError };

function normalizedInstallOptions(opts: InstallExtensionOptions): InstallExtensionOptions {
  return normalizeExtensionInstallPayload({
    manifest: opts.manifest,
    sourceUrl: opts.sourceUrl,
    sourceTrust: opts.sourceTrust,
    actorId: opts.actorId,
    hostPortConfirmation: opts.hostPortConfirmation,
  });
}

function safeDiagnostic(error: unknown): string {
  return sanitizeExtensionOutputString(error instanceof Error ? error.message : String(error));
}

function buildExtensionInstallPreview(
  opts: InstallExtensionOptions,
  inspections: ReadonlyMap<string, RepositoryInspection>,
): ExtensionInstallPreview {
  const services = (opts.manifest.services ?? [])
    .map((component): ExtensionInstallServicePreview => {
      const inspection = inspections.get(component.repo);
      if (!inspection) {
        throw new ExtensionPreflightError(
          `Extension service "${component.service}" has no inspected repository`,
        );
      }
      const service = inspection.services.find(
        (candidate) => candidate.manifest.id === component.service,
      );
      if (!service) {
        throw new ExtensionPreflightError(
          `Extension service "${component.service}" was not found in its validated repository`,
        );
      }
      const { manifest } = service;
      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        repositoryCommit: inspection.commit,
        hostPorts: (manifest.exposure?.hostPorts ?? []).map((port) => ({
          host: port.host,
          container: port.container,
          protocol: port.protocol ?? "tcp",
          // Must match the community default in renderServiceSnippet.
          bindAddress: port.bindAddress ?? "127.0.0.1",
        })),
        securityRating: coreServices.computeServiceSecurityRating(
          manifest,
          coreServices.describeGrants(manifest),
        ),
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  const confirmation = createHash("sha256")
    .update(
      canonicalJson({
        manifest: opts.manifest,
        sourceTrust: opts.sourceTrust,
        services,
      }),
    )
    .digest("hex");

  return {
    extension: {
      id: opts.manifest.id,
      name: opts.manifest.name,
      version: opts.manifest.version,
    },
    sourceTrust: opts.sourceTrust,
    services,
    requiresHostPortConfirmation: services.some((service) => service.hostPorts.length > 0),
    confirmation,
  };
}

/** The services the extension declares from one repository; only these are inspected and installed. */
function declaredServiceIds(opts: InstallExtensionOptions, repo: string): string[] {
  return (opts.manifest.services ?? [])
    .filter((component) => component.repo === repo)
    .map((component) => component.service);
}

/**
 * Until the install review lets an administrator approve them, an extension
 * whose services request any grant is not installed.
 */
function assertNoGrantsRequested(
  opts: InstallExtensionOptions,
  inspections: ReadonlyMap<string, RepositoryInspection>,
): void {
  for (const component of opts.manifest.services ?? []) {
    const manifest = inspections
      .get(component.repo)
      ?.services.find((candidate) => candidate.manifest.id === component.service)?.manifest;
    if (!manifest) continue;
    const grants = coreServices.deriveGrants(manifest);
    if (grants.length > 0) {
      throw new ExtensionPreflightError(
        `Service "${component.service}" requests grants that need the install review: ${grants.join(", ")}`,
      );
    }
  }
}

/**
 * Have the operations agent fetch and validate every service repository the
 * extension names. An inspection pins each ref to an exact commit; installing
 * fetches that commit again, so a mutable ref cannot change what is installed.
 */
async function inspectExtensionServiceRepos(
  opts: InstallExtensionOptions,
  scope: { namespace: string; identity: string },
  signal?: AbortSignal,
): Promise<Map<string, RepositoryInspection>> {
  const inspections = new Map<string, RepositoryInspection>();
  for (const component of opts.manifest.services ?? []) {
    if (inspections.has(component.repo)) continue;
    const inspection = await inspectServiceRepository(
      {
        url: component.repo,
        ...(component.ref ? { ref: component.ref } : {}),
        serviceIds: declaredServiceIds(opts, component.repo),
      },
      {
        operationKey: createDurableOpsKey(scope.namespace, `${scope.identity}:${component.repo}`),
        signal,
      },
    );
    if (!inspection.valid) {
      throw new ExtensionPreflightError(
        `Service repository ${inspection.url} was rejected: ${inspection.problems.join("; ")}`,
      );
    }
    inspections.set(component.repo, inspection);
  }
  return inspections;
}

/** Fetch and inspect exact service snapshots without installing or starting them. */
export async function previewExtensionInstall(
  opts: InstallExtensionOptions,
): Promise<ExtensionInstallPreview> {
  const normalized = normalizedInstallOptions(opts);
  await preflightExtensionInstall(normalized);
  await assertNotRevoked(normalized.manifest.id, normalized.manifest.version);
  const inspections = await inspectExtensionServiceRepos(normalized, {
    namespace: "extension.preview.inspect",
    identity: randomUUID(),
  });
  return buildExtensionInstallPreview(normalized, inspections);
}

/**
 * Revocation is authoritative at execution time, not at queue time. A denial
 * published while the job waited must still stop the install.
 */
async function assertNotRevoked(extensionId: string, version: string | undefined): Promise<void> {
  const kill = await getKillSwitch();
  const removed = kill.removed.get(extensionId);
  if (removed !== undefined) {
    throw new ExtensionPreflightError(`Extension "${extensionId}" is delisted: ${removed}`);
  }
  const critical = criticalAdvisoryFor(kill, extensionId, version);
  if (critical) {
    throw new ExtensionPreflightError(
      `Extension "${extensionId}" is flagged critical: ${critical.reason}`,
    );
  }
}

/**
 * Validate identity, uniqueness, ownership, and platform compatibility. Performs
 * no mutation, so any failure leaves the deployment exactly as it was.
 */
export async function preflightExtensionInstall(
  opts: InstallExtensionOptions,
): Promise<ExtensionInstallPreflight> {
  const { manifest } = opts;
  assertExtensionIdRoutable(manifest.id);
  if (!satisfiesPlatformVersion(manifest.platform)) {
    throw new ExtensionPreflightError(
      `Extension "${manifest.id}" requires platform >= ${manifest.platform} (this is ${PLATFORM_VERSION}).`,
    );
  }

  const components = coreServices.extensionComponentSummary(manifest);
  const seen = new Set<string>();
  for (const component of components) {
    const key = `${component.kind}:${component.id}`;
    if (seen.has(key)) {
      throw new ExtensionPreflightError(
        `Extension "${manifest.id}" declares component ${key} more than once`,
      );
    }
    seen.add(key);
  }

  const serviceRepos = new Map<string, NonNullable<ExtensionManifest["services"]>[number]>();
  for (const component of manifest.services ?? []) {
    const existing = serviceRepos.get(component.repo);
    if (existing && existing.ref !== component.ref) {
      throw new ExtensionPreflightError(
        `Extension service repository "${component.repo}" is requested at conflicting refs`,
      );
    }
    serviceRepos.set(component.repo, component);
  }

  await assertComponentOwnership(manifest.id, components);

  return { manifest, components, serviceRepos: serviceRepos as never };
}

/**
 * Make `roots` the operator's selection and apply it: the ops-agent writes
 * `service-selection.json`, which the CLI renders too, and the registry of the
 * running API follows the applied generation without a restart.
 */
async function applySelectionRoots(
  ctx: JobContext,
  roots: string[],
  allowMissing: boolean,
  operationKey: string,
  signal?: AbortSignal,
): Promise<void> {
  const registry = getServiceRegistry();
  const normalized = coreServices.normalizeServiceIds(roots);
  const expanded = coreServices.expandServiceSelection(registry.list(), normalized, {
    allowMissingSelected: allowMissing,
  });
  if (expanded.missingIds.length > 0) {
    throw new Error(`Selected service(s) are not installed: ${expanded.missingIds.join(", ")}`);
  }
  await applyTrustedConfiguration({
    ctx,
    kind: "serviceSelection.apply",
    selectedRoots: normalized,
    operationKey,
    signal,
  });
}

/** `extensionVersion` is the version being installed, which revocation is checked against. */
function extensionEffects(workflow: ExtensionWorkflow, ctx: JobContext, extensionVersion?: string) {
  return {
    publishServiceRepository: (
      request: Parameters<typeof publishServiceRepository>[0],
      options: Parameters<typeof publishServiceRepository>[1],
    ) =>
      extensionStep(workflow, `repository.publish:${options.operationKey}`, request, async () => {
        if (!hasRetainedAdminJobOperation(ctx, options.operationKey))
          await assertNotRevoked(request.extensionId, extensionVersion);
        return publishServiceRepository(request, options);
      }),
    settleServiceRepository: (
      request: Parameters<typeof settleServiceRepository>[0],
      options: Parameters<typeof settleServiceRepository>[1],
    ) =>
      extensionStep(workflow, `repository.settle:${options.operationKey}`, request, () =>
        settleServiceRepository(request, options),
      ),
    removeServiceRepository: (
      request: Parameters<typeof removeServiceRepository>[0],
      options: Parameters<typeof removeServiceRepository>[1],
    ) =>
      extensionStep(workflow, `repository.remove:${options.operationKey}`, request, () =>
        removeServiceRepository(request, options),
      ),
    publishIntegration: (
      request: Parameters<typeof publishIntegration>[0] & { extensionId: string },
      options: Parameters<typeof publishIntegration>[1],
    ) =>
      extensionStep(workflow, `integration.publish:${options.operationKey}`, request, async () => {
        if (!hasRetainedAdminJobOperation(ctx, options.operationKey))
          await assertNotRevoked(request.extensionId, extensionVersion);
        return publishIntegration(request, options);
      }),
    settleIntegration: (
      request: Parameters<typeof settleIntegration>[0],
      options: Parameters<typeof settleIntegration>[1],
    ) =>
      extensionStep(workflow, `integration.settle:${options.operationKey}`, request, () =>
        settleIntegration(request, options),
      ),
    removeIntegration: (
      request: Parameters<typeof removeIntegration>[0],
      options: Parameters<typeof removeIntegration>[1],
    ) =>
      extensionStep(workflow, `integration.remove:${options.operationKey}`, request, () =>
        removeIntegration(request, options),
      ),
    dockerComposeAction: (
      service: string,
      action: Parameters<typeof dockerComposeAction>[1],
      options: Parameters<typeof dockerComposeAction>[2],
    ) =>
      extensionStep(
        workflow,
        `lifecycle:${options?.operationKey}`,
        { service, action, revision: options?.expectedConfigurationRevisionId ?? null },
        () => dockerComposeAction(service, action, options),
      ),
    renderAndPersistCompose: (options: Parameters<typeof renderAndPersistCompose>[0]) =>
      extensionStep(workflow, `render:${options?.operationKey}`, {}, () =>
        renderAndPersistCompose(options),
      ),
    serviceStart: (service: string, _ctx: JobContext) =>
      extensionStep(workflow, `start:${service}`, { service }, () => serviceStart(service, ctx)),
  };
}

interface InstallLedger {
  /** Repository transactions this run opened in the operations agent. */
  publishedRepositories: Array<{ repository: string; transactionId: string }>;
  /** Integration transactions this run opened in the operations agent. */
  publishedIntegrations: Array<{ integrationId: string; transactionId: string }>;
  enabledServiceIds: string[]; // services newly enabled this run
  touchedServiceIds: string[];
  previouslyEnabledServiceIds: string[];
  selectedRootsBefore: string[] | null;
}

/**
 * Orchestrated, atomic-ish install of an extension bundle. The operations
 * agent installs each service repository and each integration archive as a
 * transaction it can undo; compose render/start and the integration hot
 * reload follow, and one `installed_extension` parent records the bundle so it
 * removes and updates as a unit. The database transaction is the commit point:
 * it records every agent transaction it accepts. On any failure before it, the
 * steps completed this run are rolled back best-effort; parts that pre-existed
 * are left untouched. Extension changes run one at a time, after recovering any
 * change an earlier crash interrupted.
 */
export function installExtension(
  ctx: JobContext,
  opts: InstallExtensionOptions,
): Promise<{ id: string; components: number }> {
  const normalized = normalizedInstallOptions(opts);
  return withExtensionChangeLock(async () => {
    if (!ctx.checkpointResult?._extensionWorkflow)
      await recoverInterruptedExtensionChanges(ctx.signal, { ctx });
    return installExtensionNow(ctx, normalized);
  });
}

async function installExtensionNow(
  ctx: JobContext,
  opts: InstallExtensionOptions,
): Promise<{ id: string; components: number }> {
  const workflow = await openExtensionWorkflow(ctx, opts);
  const {
    publishServiceRepository,
    settleServiceRepository,
    publishIntegration,
    settleIntegration,
    dockerComposeAction,
    renderAndPersistCompose,
    serviceStart,
  } = extensionEffects(workflow, ctx, opts.manifest.version);
  const rollback = completedExtensionStep<{ ledger: InstallLedger; message: string }>(
    workflow,
    "rollback.intent",
  );
  if (rollback) {
    await extensionStep(workflow, "rollback", rollback.ledger, () =>
      rollbackInstall(ctx, rollback.ledger, workflow),
    );
    throw new Error(rollback.message);
  }
  const { manifest } = opts;
  const installedByUserId = actorUserIdOrNull(opts.actorId);

  // Everything that can be decided without touching the deployment is decided
  // here, before the first mutation.
  await extensionStep(workflow, "preflight", opts, async () => {
    await preflightExtensionInstall(opts);
    return null;
  });
  // Revocation can land between queueing and execution, so it is rechecked
  // immediately before the first mutation as well as at the end.
  let bookkeepingCommitted = completedExtensionStep(workflow, "bookkeeping") !== undefined;
  if (!bookkeepingCommitted && !hasExtensionPublications(workflow))
    await assertNotRevoked(manifest.id, manifest.version);

  const ledger: InstallLedger = {
    publishedRepositories: [],
    publishedIntegrations: [],
    enabledServiceIds: [],
    touchedServiceIds: [],
    previouslyEnabledServiceIds: [],
    selectedRootsBefore: null,
  };
  let rollbackRequired = false;

  try {
    const serviceComponents = manifest.services ?? [];
    const integrationComponents = manifest.integrations ?? [];
    const pendingServiceRepoRows: Array<typeof serviceRepository.$inferInsert> = [];
    // Repository URL -> what this install actually published for it, so a
    // component's provenance is checked against the agent's answer rather than
    // against a re-derived identifier.
    const publishedByRepo = new Map<string, { repository: string; serviceIds: string[] }>();
    // Validated by preflight: one ref per repository.
    const serviceRepos = new Map<string, (typeof serviceComponents)[number]>();
    for (const component of serviceComponents) serviceRepos.set(component.repo, component);

    if (serviceComponents.length > 0) {
      const original = await extensionStep(workflow, "selection.before", {}, async () => {
        const registry = getServiceRegistry();
        return {
          roots: [...(await getServiceSelectionSummary(registry)).selectedRoots],
          enabled: serviceComponents
            .map((c) => c.service)
            .filter((id) => registry.get(id)?.enabled === true),
        };
      });
      ledger.selectedRootsBefore = original.roots;
      ledger.touchedServiceIds = serviceComponents.map((component) => component.service);
      ledger.previouslyEnabledServiceIds = original.enabled;
    }

    // Pin every repository to the exact commit the security preview describes.
    const inspections = new Map(
      await extensionStep(workflow, "inspections", opts, async () => [
        ...(await inspectExtensionServiceRepos(
          opts,
          { namespace: "extension.install.inspect", identity: `${ctx.jobId}:${manifest.id}` },
          ctx.signal,
        )),
      ]),
    );
    assertNoGrantsRequested(opts, inspections);
    const installPreview = buildExtensionInstallPreview(opts, inspections);
    if (
      installPreview.requiresHostPortConfirmation &&
      opts.hostPortConfirmation !== installPreview.confirmation
    ) {
      throw new ExtensionPreflightError(
        "Community service host ports require a fresh security preview and explicit confirmation",
      );
    }

    // 1. Install every repository at its inspected commit. The agent keeps each
    // previous checkout, and this run's recovery note, until the change settles.
    for (const svc of serviceRepos.values()) {
      const inspection = inspections.get(svc.repo);
      if (!inspection) throw new Error(`Service repository "${svc.repo}" was not inspected`);
      await ctx.log(
        `Installing service repository for ${svc.service} at commit ${inspection.commit}...`,
      );
      const published = await publishServiceRepository(
        {
          url: inspection.url,
          commit: inspection.commit,
          ref: svc.ref ?? "HEAD",
          extensionId: manifest.id,
          recovery: {
            selectionBefore: ledger.selectedRootsBefore,
            touchedServiceIds: ledger.touchedServiceIds,
            previouslyEnabledServiceIds: ledger.previouslyEnabledServiceIds,
          },
          serviceIds: declaredServiceIds(opts, svc.repo),
          // Nothing to approve: an extension whose services request grants
          // was refused after the inspections.
          approvedGrants: {},
        },
        {
          ctx,
          operationKey: createDurableOpsKey(
            "extension.repository.publish",
            `${ctx.jobId}:${manifest.id}:${inspection.repository}`,
          ),
          signal: ctx.signal,
        },
      );
      rollbackRequired = true;
      ledger.publishedRepositories.push({
        repository: published.repository,
        transactionId: published.transactionId,
      });
      publishedByRepo.set(svc.repo, {
        repository: published.repository,
        serviceIds: published.serviceIds,
      });
      pendingServiceRepoRows.push({
        hash: published.repository,
        url: inspection.url,
        lastSha: published.commit,
        pinnedRef: svc.ref ?? null,
        lastTransactionId: published.transactionId,
      });
    }
    await ctx.setProgress(25);

    // 2. Reload the registry so the freshly installed services appear in
    // list(), then enable them in-memory (applySelectionRoots also persists the
    // file). Do NOT re-init after enabling — that re-reads the stale baked env
    // list.
    if (serviceComponents.length > 0) {
      await initServiceRegistry({ strict: true });
      const registry = getServiceRegistry();
      for (const component of serviceComponents) {
        const service = registry.get(component.service);
        if (!service || service.isBuiltIn) {
          throw new Error(
            `Extension service "${component.service}" was not loaded from its registered repository`,
          );
        }
        if (!service.manifest.container.digest) {
          throw new Error(
            `Extension service "${component.service}" must pin its container image by digest`,
          );
        }
        // The service must come from the repository this install published
        // for it, as the agent reports both, before it can be linked.
        const provenance = publishedByRepo.get(component.repo);
        if (
          !provenance ||
          !provenance.serviceIds.includes(component.service) ||
          communityServiceRepository(component.service) !== provenance.repository
        ) {
          throw new Error(
            `Extension service "${component.service}" was not installed from its declared repository`,
          );
        }
      }
      const newlyEnabled = await extensionStep(
        workflow,
        "selection.enable",
        serviceComponents.map((s) => s.service),
        async () => {
          const roots = ledger.selectedRootsBefore;
          // Recorded above whenever the extension brings services.
          if (!roots) throw new Error("The service selection before the install is unknown");
          const added = serviceComponents.map((s) => s.service).filter((id) => !roots.includes(id));
          if (added.length)
            await applySelectionRoots(
              ctx,
              [...roots, ...added],
              false,
              createDurableOpsKey("extension.selection.enable", `${ctx.jobId}:${manifest.id}`),
              ctx.signal,
            );
          return added;
        },
      );
      ledger.enabledServiceIds.push(...newlyEnabled);

      await ctx.log("Rendering compose...");
      const rendered = await renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.config.render", `${ctx.jobId}:${manifest.id}`),
        signal: ctx.signal,
      });
      for (const svc of serviceComponents) {
        // The rendered reference includes the mandatory digest. Pull failure is
        // fatal: starting a cached image would make the recorded extension
        // version claim an artifact that was never acquired.
        const pulled = await dockerComposeAction(svc.service, "pull", {
          expectedConfigurationRevisionId: rendered.revisionId,
          ctx,
          operationKey: createDurableOpsKey(
            "extension.service.pull",
            `${ctx.jobId}:${manifest.id}:${svc.service}`,
          ),
          signal: ctx.signal,
        });
        if (pulled.exitCode !== 0) {
          throw new Error(`Failed to pull community service image ${svc.service}`);
        }
        await serviceStart(svc.service, ctx);
      }
    }
    await ctx.setProgress(60);

    // 3. Have the agent install each integration archive, then hot-reload
    // once. The agent keeps each previous copy until the change settles. The
    // bookkeeping rows are collected here and written in the step-4 transaction
    // so nothing is persisted until the whole record set can land atomically.
    const pendingIntegrationRows: Array<{
      id: string;
      repository: string;
      transactionId: string;
    }> = [];
    for (const intg of integrationComponents) {
      await ctx.log(`Installing integration ${intg.id}...`);
      const published = await publishIntegration(
        {
          integrationId: intg.id,
          source: { kind: "artifact", url: intg.artifact, sha256: intg.sha256 },
          extensionId: manifest.id,
        },
        {
          ctx,
          operationKey: createDurableOpsKey(
            "extension.integration.publish",
            `${ctx.jobId}:${manifest.id}:${intg.id}`,
          ),
          signal: ctx.signal,
        },
      );
      // Recorded before any check, so a failure from here on undoes it.
      rollbackRequired = true;
      ledger.publishedIntegrations.push({
        integrationId: intg.id,
        transactionId: published.transactionId,
      });
      // The archive declares its own id. If it does not match the component
      // the manifest authorized, the extension would own — and later remove —
      // an integration nobody approved. The agent refuses such an archive;
      // this keeps the check on this side too.
      if (published.integrationId !== intg.id) {
        throw new Error(
          `Integration artifact installed "${published.integrationId}" but the manifest declared "${intg.id}"`,
        );
      }
      pendingIntegrationRows.push({
        id: intg.id,
        repository: opts.sourceUrl ?? intg.artifact,
        transactionId: published.transactionId,
      });
    }
    if (integrationComponents.length > 0) {
      await ctx.log("Reloading integrations...");
      const r = await reloadIntegrations();
      await ctx.log(`Reload complete: ${r.reloaded} reloaded, ${r.enabled} enabled`);
      // The reload leaves out an installed integration whose code fails, or
      // that this release cannot run, instead of failing; this change
      // installed it, so the change fails. One the operator holds back is
      // installed as asked; the job says so instead of claiming it runs.
      const ids = integrationComponents.map(({ id }) => id);
      const [failed] = failedIntegrationLoads(ids);
      if (failed) throw new Error(`Integration ${failed.id} failed to load: ${failed.message}`);
      for (const held of heldBackIntegrationLoads(ids)) await ctx.log(held.message);
    }
    await ctx.setProgress(90);

    // 4. Record all bookkeeping in one transaction: the deferred per-integration
    // rows, the parent record, and the component links. A crash at any point
    // then leaves either the whole consistent record set (update case) or none
    // of this run's rows (fresh install), never a parent with zero components —
    // which removeExtension reads to decide what to tear down.
    const now = new Date();
    const components = coreServices.extensionComponentSummary(manifest);
    // Last gate before the install becomes authoritative.
    if (!bookkeepingCommitted) {
      await assertNotRevoked(manifest.id, manifest.version);
      await assertComponentOwnership(manifest.id, components);
    }
    await extensionDatabaseStep(
      workflow,
      "bookkeeping",
      { manifest, pendingServiceRepoRows, pendingIntegrationRows },
      async (tx) => {
        for (const row of pendingServiceRepoRows) {
          await tx
            .insert(serviceRepository)
            .values(row)
            .onConflictDoUpdate({
              target: serviceRepository.hash,
              set: {
                lastSha: row.lastSha,
                pinnedRef: row.pinnedRef,
                lastTransactionId: row.lastTransactionId,
              },
            });
        }
        for (const row of pendingIntegrationRows) {
          await tx
            .insert(installedIntegration)
            .values({
              id: row.id,
              repository: row.repository,
              installedVersion: manifest.version,
              sourceType: "registry",
              installedAt: now,
              updatedAt: now,
              installedByUserId,
              lastTransactionId: row.transactionId,
            })
            .onConflictDoUpdate({
              target: installedIntegration.id,
              set: {
                repository: row.repository,
                installedVersion: manifest.version,
                sourceType: "registry",
                updatedAt: now,
                lastTransactionId: row.transactionId,
              },
            });
        }

        await tx
          .insert(installedExtension)
          .values({
            id: manifest.id,
            name: manifest.name,
            sourceUrl: opts.sourceUrl ?? null,
            sourceTrust: opts.sourceTrust,
            installedVersion: manifest.version,
            manifest: manifest as unknown as Record<string, unknown>,
            installedAt: now,
            updatedAt: now,
            installedByUserId,
          })
          .onConflictDoUpdate({
            target: installedExtension.id,
            set: {
              name: manifest.name,
              sourceUrl: opts.sourceUrl ?? null,
              sourceTrust: opts.sourceTrust,
              installedVersion: manifest.version,
              manifest: manifest as unknown as Record<string, unknown>,
              updatedAt: now,
            },
          });

        await tx
          .delete(installedExtensionComponent)
          .where(eq(installedExtensionComponent.extensionId, manifest.id));
        if (components.length > 0) {
          await tx.insert(installedExtensionComponent).values(
            components.map((c) => ({
              extensionId: manifest.id,
              kind: c.kind,
              componentId: c.id,
            })),
          );
        }
      },
    );
    bookkeepingCommitted = true;

    // Once the bookkeeping transaction commits, the install is authoritative.
    // Job-reporting failures must not roll back external state while leaving
    // committed extension rows behind.
    await ctx.setProgress(100).catch(() => {});
    // The install is committed; let the agent drop the previous checkouts and
    // integration copies. A failure here leaves the transaction pending, and
    // recovery commits it.
    for (const { integrationId, transactionId } of ledger.publishedIntegrations) {
      try {
        const settled = await settleIntegration(
          { integrationId, transactionId, outcome: "commit" },
          {
            ctx,
            operationKey: createDurableOpsKey(
              "extension.integration.commit",
              `${ctx.jobId}:${integrationId}:${transactionId}`,
            ),
            signal: ctx.signal,
          },
        );
        if (!settled.changed) {
          await ctx
            .log(
              `The operations agent no longer held the installed change for integration ${integrationId}; reinstall extension "${manifest.id}" to make sure it runs the recorded version.`,
              "stderr",
            )
            .catch(() => {});
        }
      } catch (error) {
        if (
          error instanceof JobObservationPending ||
          error instanceof OpsObservationPending ||
          error instanceof JobOwnershipLost
        )
          throw error;
        throw new JobObservationPending("recovery_required");
      }
    }
    for (const { repository, transactionId } of ledger.publishedRepositories) {
      try {
        const settled = await settleServiceRepository(
          { repository, transactionId, outcome: "commit" },
          {
            ctx,
            operationKey: createDurableOpsKey(
              "extension.repository.commit",
              `${ctx.jobId}:${repository}:${transactionId}`,
            ),
            signal: ctx.signal,
          },
        );
        // Only another recovery can have settled it first; its checkout may no
        // longer be the commit just recorded.
        if (!settled.changed) {
          await ctx
            .log(
              `The operations agent no longer held the installed change for repository ${repository}; reinstall extension "${manifest.id}" to make sure it runs the recorded commit.`,
              "stderr",
            )
            .catch(() => {});
        }
      } catch (error) {
        if (
          error instanceof JobObservationPending ||
          error instanceof OpsObservationPending ||
          error instanceof JobOwnershipLost
        )
          throw error;
        throw new JobObservationPending("recovery_required");
      }
    }
    await ctx
      .log(`Extension "${manifest.id}" installed (${components.length} component(s)).`)
      .catch(() => {});
    return { id: manifest.id, components: components.length };
  } catch (err) {
    if (
      err instanceof JobObservationPending ||
      err instanceof OpsObservationPending ||
      err instanceof JobOwnershipLost ||
      ctx.signal.aborted
    )
      throw err;
    if (err instanceof TrustedConfigurationApplyError && !isProvenConfigurationNonCommit(err))
      throw err;
    if (bookkeepingCommitted) throw err;
    if (!rollbackRequired) throw err;
    await ctx
      .log(`Install failed: ${safeDiagnostic(err)}. Rolling back...`, "stderr")
      .catch(() => {});
    await extensionStep(workflow, "rollback.intent", {}, async () => ({
      ledger,
      message: safeDiagnostic(err),
    }));
    await extensionStep(workflow, "rollback", ledger, () =>
      rollbackInstall(ctx, ledger, workflow),
    ).catch((rbErr) => {
      if (
        rbErr instanceof JobObservationPending ||
        rbErr instanceof OpsObservationPending ||
        rbErr instanceof JobOwnershipLost
      )
        throw rbErr;
      ctx.log(`Rollback encountered an error: ${safeDiagnostic(rbErr)}`, "stderr").catch(() => {});
    });
    throw err;
  }
}

async function rollbackInstall(
  ctx: JobContext,
  ledger: InstallLedger,
  workflow: ExtensionWorkflow,
): Promise<void> {
  const {
    settleIntegration,
    settleServiceRepository,
    dockerComposeAction,
    renderAndPersistCompose,
  } = extensionEffects(workflow, ctx);
  // Integrations first (cheap), then services. Newest first: the agent
  // restores each previous copy, or removes an integration this run added. One
  // it cannot undo yet stays pending, and recovery rolls it back, since no
  // bookkeeping row records it.
  for (const transaction of [...ledger.publishedIntegrations].reverse()) {
    try {
      await settleIntegration(
        { ...transaction, outcome: "rollback" },
        {
          ctx,
          operationKey: createDurableOpsKey(
            "extension.integration.rollback",
            `${ctx.jobId}:${transaction.integrationId}:${transaction.transactionId}`,
          ),
        },
      );
    } catch (error) {
      if (
        error instanceof JobObservationPending ||
        error instanceof OpsObservationPending ||
        error instanceof JobOwnershipLost
      )
        throw error;
      await ctx
        .log(
          `Rollback: the operations agent could not restore integration ${transaction.integrationId}: ${safeDiagnostic(error)}`,
          "stderr",
        )
        .catch(() => {});
      throw new JobObservationPending("recovery_required");
    }
  }
  if (ledger.publishedIntegrations.length > 0) {
    await reloadIntegrations().catch(() => {});
  }

  if (ledger.enabledServiceIds.length > 0) {
    for (const svc of ledger.enabledServiceIds) {
      const removed = await dockerComposeAction(svc, "remove", {
        ctx,
        operationKey: createDurableOpsKey("extension.service.rollback", `${ctx.jobId}:${svc}`),
      });
      if (removed.exitCode !== 0) {
        throw new Error(`Community runtime rollback failed for ${svc}`);
      }
    }
  }
  // Newest first: the agent restores each previous checkout, or removes a
  // repository this run added, and keeps this run's recovery note.
  const rolledBack: InstallLedger["publishedRepositories"] = [];
  for (const transaction of [...ledger.publishedRepositories].reverse()) {
    try {
      await settleServiceRepository(
        { ...transaction, outcome: "rollback" },
        {
          ctx,
          operationKey: createDurableOpsKey(
            "extension.repository.rollback",
            `${ctx.jobId}:${transaction.repository}:${transaction.transactionId}`,
          ),
        },
      );
      rolledBack.push(transaction);
    } catch (error) {
      await ctx
        .log(
          `Rollback: the operations agent could not restore repository ${transaction.repository}: ${safeDiagnostic(error)}`,
          "stderr",
        )
        .catch(() => {});
      throw new JobObservationPending("recovery_required");
    }
  }
  // With the previous checkouts back, restore the selection and runtimes. The
  // agent drops the recovery notes only after that succeeds; otherwise the
  // next recovery finishes the job from them.
  if (ledger.touchedServiceIds.length > 0 && ledger.selectedRootsBefore) {
    try {
      await initServiceRegistry({ strict: true });
      await applySelectionRoots(
        ctx,
        ledger.selectedRootsBefore,
        false,
        createDurableOpsKey("extension.selection.rollback", ctx.jobId),
        ctx.signal,
      );
      await renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.rollback.render", ctx.jobId),
        signal: ctx.signal,
      });
      for (const serviceId of ledger.previouslyEnabledServiceIds) {
        await serviceStart(serviceId, ctx, "extension-restore");
      }
    } catch (error) {
      await ctx
        .log(`Rollback: failed to restore service state: ${safeDiagnostic(error)}`, "stderr")
        .catch(() => {});
      throw new JobObservationPending("recovery_required");
    }
  }
  for (const transaction of rolledBack) {
    try {
      await settleServiceRepository(
        { ...transaction, outcome: "release" },
        {
          ctx,
          operationKey: createDurableOpsKey(
            "extension.repository.release",
            `${ctx.jobId}:${transaction.repository}:${transaction.transactionId}`,
          ),
        },
      );
    } catch (error) {
      await ctx
        .log(
          `Rollback: the operations agent could not release repository ${transaction.repository}: ${safeDiagnostic(error)}`,
          "stderr",
        )
        .catch(() => {});
      throw new JobObservationPending("recovery_required");
    }
  }
}

/**
 * Remove an installed extension — uninstall exactly the components it placed,
 * then delete the parent record (which cascades the component links).
 */
export function removeExtension(
  ctx: JobContext,
  id: string,
): Promise<{ id: string; removed: number }> {
  return withExtensionChangeLock(async () => {
    if (!ctx.checkpointResult?._extensionWorkflow)
      await recoverInterruptedExtensionChanges(ctx.signal, { ctx });
    return removeExtensionNow(ctx, id);
  });
}

async function removeExtensionNow(
  ctx: JobContext,
  id: string,
): Promise<{ id: string; removed: number }> {
  const workflow = await openExtensionWorkflow(ctx, { id });
  const {
    removeServiceRepository,
    removeIntegration,
    dockerComposeAction,
    renderAndPersistCompose,
  } = extensionEffects(workflow, ctx);
  const snapshot = await extensionStep(workflow, "remove.snapshot", { id }, async () => {
    const [ext] = await db
      .select()
      .from(installedExtension)
      .where(eq(installedExtension.id, id))
      .limit(1);
    if (!ext) throw new Error(`Extension "${id}" is not installed`);
    const components = await db
      .select()
      .from(installedExtensionComponent)
      .where(eq(installedExtensionComponent.extensionId, id));
    // The recorded manifest holds the canonical repository URLs it installed.
    const manifest = ext.manifest as ExtensionManifest | null;
    return {
      components,
      repositoryUrls: [...new Set((manifest?.services ?? []).map((service) => service.repo))],
    };
  });
  const { components } = snapshot;

  const serviceIds = components.filter((c) => c.kind === "service").map((c) => c.componentId);
  const integrationIds = components
    .filter((c) => c.kind === "integration")
    .map((c) => c.componentId);

  await ctx.setProgress(10);

  // A removal interrupted after the agent deleted a repository is retried
  // without that repository's services: their runtimes went first, and the
  // agent, which no longer reports them at all, refuses to act on them. The
  // inventory is read even without service components: an update that
  // dropped every service leaves its repositories owned by this extension.
  const community = await extensionStep(workflow, "remove.services.before", {}, () =>
    readCommunityServices({ signal: ctx.signal }),
  );
  const reported = new Set(community.reportedServiceIds);

  // Tear down service containers while they're still in the compose file.
  for (const svc of serviceIds.filter((id) => reported.has(id))) {
    await ctx.log(`Removing service container ${svc}...`);
    const removed = await dockerComposeAction(svc, "remove", {
      ctx,
      operationKey: createDurableOpsKey("extension.service.remove", `${ctx.jobId}:${svc}`),
      signal: ctx.signal,
    });
    if (removed.exitCode !== 0) {
      throw new Error(`Failed to remove community service runtime ${svc}`);
    }
  }
  // Drop the services from selection, then remove the repos this extension owns.
  if (serviceIds.length > 0) {
    try {
      await extensionStep(workflow, "selection.disable", serviceIds, async () => {
        const roots = await extensionStep(workflow, "remove.selection.before", {}, async () => [
          ...(await getServiceSelectionSummary(getServiceRegistry())).selectedRoots,
        ]);
        await applySelectionRoots(
          ctx,
          roots.filter((root) => !serviceIds.includes(root)),
          true,
          createDurableOpsKey("extension.selection.disable", `${ctx.jobId}:${id}`),
          ctx.signal,
        );
      });
    } catch (e) {
      await ctx.log(`Failed to disable services: ${(e as Error).message}`, "stderr");
      throw e;
    }
  }
  // The agent records which extension owns each repository and refuses to
  // remove another extension's. Its inventory also names repositories an
  // update dropped from the manifest; the recorded rows cover a retry after
  // the agent already deleted a checkout. A repository the agent cannot
  // remove fails the job before the extension record is deleted, so the
  // removal can be retried.
  const repositories = await extensionStep(workflow, "remove.repositories.before", {}, async () => {
    const recorded =
      snapshot.repositoryUrls.length > 0
        ? await db
            .select({ hash: serviceRepository.hash })
            .from(serviceRepository)
            .where(inArray(serviceRepository.url, snapshot.repositoryUrls))
        : [];
    const owned = community.repositories
      .filter((repo) => repo.extensionId === id)
      .map((repo) => repo.repository);
    return [...new Set([...recorded.map((row) => row.hash), ...owned])];
  });
  for (const hash of repositories) {
    await ctx.log(`Removing service repository ${hash}...`);
    await removeServiceRepository(
      { repository: hash, extensionId: id },
      {
        ctx,
        operationKey: createDurableOpsKey("extension.repository.remove", `${ctx.jobId}:${hash}`),
        signal: ctx.signal,
      },
    );
    await extensionDatabaseStep(workflow, `remove.repository.row:${hash}`, { hash }, async (tx) => {
      await tx.delete(serviceRepository).where(eq(serviceRepository.hash, hash));
    });
  }
  // Repository removal changes the authoritative manifest inventory. Re-read
  // it before sealing the reduced generation; the original selection phase
  // already committed its desired roots and remains a separate retained step.
  if (serviceIds.length > 0 || repositories.length > 0) {
    await initServiceRegistry({ strict: true });
    await renderAndPersistCompose({
      ctx,
      operationKey: createDurableOpsKey("extension.remove.render", `${ctx.jobId}:${id}`),
      signal: ctx.signal,
    });
  }
  await ctx.setProgress(60);

  // Have the agent remove the integrations. One it cannot remove fails the
  // job before the extension record is deleted, so the removal can be retried.
  if (integrationIds.length > 0) {
    const installed = await extensionStep(workflow, "remove.integrations.before", {}, () =>
      readInstalledIntegrations({ signal: ctx.signal }),
    );
    const records = new Map(installed.integrations.map((entry) => [entry.integrationId, entry]));
    for (const intgId of integrationIds) {
      await ctx.log(`Removing integration ${intgId}...`);
      const record = records.get(intgId);
      if (record && record.extensionId !== id) {
        // Someone else installed it since; it is not this extension's to remove.
        await ctx.log(
          `Integration ${intgId} is now installed by ${record.extensionId ? `extension "${record.extensionId}"` : "the operator"}; leaving it in place.`,
          "stderr",
        );
      } else {
        await removeIntegration(
          { integrationId: intgId, extensionId: id },
          {
            ctx,
            operationKey: createDurableOpsKey(
              "extension.integration.remove",
              `${ctx.jobId}:${intgId}`,
            ),
            signal: ctx.signal,
          },
        );
      }
      await extensionDatabaseStep(
        workflow,
        `remove.integration.row:${intgId}`,
        { id: intgId },
        async (tx) => {
          // Only while this extension's component link still records it as the owner.
          await tx.delete(installedIntegration).where(
            and(
              eq(installedIntegration.id, intgId),
              exists(
                tx
                  .select({ owned: sql`1` })
                  .from(installedExtensionComponent)
                  .where(
                    and(
                      eq(installedExtensionComponent.extensionId, id),
                      eq(installedExtensionComponent.kind, "integration"),
                      eq(installedExtensionComponent.componentId, intgId),
                    ),
                  ),
              ),
            ),
          );
        },
      );
    }
    await reloadIntegrations().catch(() => {});
  }
  await ctx.setProgress(90);

  await extensionDatabaseStep(workflow, "remove.parent", { id }, async (tx) => {
    await tx.delete(installedExtension).where(eq(installedExtension.id, id));
  });
  await ctx.setProgress(100);
  await ctx.log(`Extension "${id}" removed (${components.length} component(s)).`);
  return { id, removed: components.length };
}

// Job handlers (wired in app.ts).

export async function handleExtensionInstallJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = normalizeExtensionInstallPayload(ctx.payload);
  return installExtension(ctx, {
    manifest: payload.manifest,
    sourceUrl: payload.sourceUrl,
    sourceTrust: payload.sourceTrust,
    actorId: payload.actorId,
    hostPortConfirmation: payload.hostPortConfirmation,
  });
}

export async function handleExtensionRemoveJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const { id } = ctx.payload as { id: string };
  if (!id) throw new Error("extension remove job is missing id");
  return removeExtension(ctx, id);
}
