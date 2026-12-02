import { approvedGrantsSchema } from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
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
import { AdminJobFailure, JobObservationPending } from "./admin-job-failure";
import { executeAdminJobOperation, hasRetainedAdminJobOperation } from "./admin-job-ops";
import { JobOwnershipLost } from "./admin-job-state";
import { renderAndPersistCompose, serviceStart } from "./admin-ops";
import {
  publishIntegration,
  readInstalledIntegrations,
  removeIntegration,
  settleIntegration,
} from "./agent-integrations";
import {
  applyChangedCapabilityConsumers,
  capabilityEndpointSnapshot,
} from "./capability-consumers";
import {
  publishServiceRepository,
  type RepositoryInspection,
  readCommunityServices,
  removeServiceRepository,
  settleServiceRepository,
} from "./community-repositories";
import { assertComponentOwnership } from "./extension-component-ownership";
import {
  ExtensionDatabaseRefusedError,
  provisionExtensionDatabase,
  removeExtensionDatabase,
  removeExtensionNetworks,
  removeExtensionVolumes,
} from "./extension-data-removal";
import { ExtensionPreflightError } from "./extension-errors";
import { waitForExtensionServicesHealthy } from "./extension-health-wait";
import { normalizeExtensionInstallPayload } from "./extension-install-payload";
import {
  claimNames,
  extensionNameClaims,
  type NameClaim,
  releaseNameClaims,
  tagOwnedConfigurationRows,
} from "./extension-name-claims";
import {
  approvedGrantsFor,
  assertNotRevoked,
  declaredServiceIds,
  ExtensionReviewRequiredError,
  type InstallExtensionOptions,
  type IntegrationInspection,
  inspectExtensionIntegrations,
  inspectExtensionServiceRepos,
  inspectedServices,
  normalizedInstallOptions,
  preflightExtensionInstall,
  readReviewState,
  reviewExtensionInstall,
} from "./extension-preview";
import { recoverInterruptedExtensionChanges, withExtensionChangeLock } from "./extension-recovery";
import { withManifestBeingInstalled } from "./extension-setting-rows";
import {
  deleteExtensionSettings,
  extensionSettingValueProblems,
  stageExtensionSettings,
} from "./extension-settings";
import {
  completedExtensionStep,
  type ExtensionWorkflow,
  extensionDatabaseStep,
  extensionStep,
  hasExtensionPublications,
  openExtensionWorkflow,
} from "./extension-workflow";
import type { JobContext } from "./job-runner";
import { ApiOpsError, createDurableOpsKey, OpsObservationPending } from "./ops-client";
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

export {
  type ExtensionInstallPreflight,
  type ExtensionInstallPreview,
  ExtensionReviewRequiredError,
  type ExtensionTrust,
  type InstallExtensionOptions,
  preflightExtensionInstall,
  previewExtensionInstall,
} from "./extension-preview";
export { ExtensionPreflightError };

function safeDiagnostic(error: unknown): string {
  return sanitizeExtensionOutputString(error instanceof Error ? error.message : String(error));
}

/** The most specific message a failure allows: an operation's error class rides along. */
function failureMessage(error: unknown): string {
  if (error instanceof ApiOpsError) return `${error.message} (${error.errorClass})`;
  return safeDiagnostic(error);
}

function isPending(error: unknown): boolean {
  return (
    error instanceof JobObservationPending ||
    error instanceof OpsObservationPending ||
    error instanceof JobOwnershipLost
  );
}

/**
 * Make `roots` the operator's selection and apply it: the ops-agent writes
 * `service-selection.json`, which the CLI renders too, and the registry of the
 * running API follows the applied generation without a restart. With
 * `defaultSelection`, `roots` are the defaults and the agent removes the file.
 */
async function applySelectionRoots(
  ctx: JobContext,
  roots: string[],
  allowMissing: boolean,
  operationKey: string,
  signal?: AbortSignal,
  defaultSelection = false,
): Promise<void> {
  const registry = getServiceRegistry();
  const normalized = coreServices.normalizeServiceIds(roots);
  const expanded = coreServices.expandServiceSelection(registry.list(), normalized, {
    allowMissingSelected: allowMissing || defaultSelection,
  });
  if (expanded.missingIds.length > 0) {
    throw new Error(`Selected service(s) are not installed: ${expanded.missingIds.join(", ")}`);
  }
  await applyTrustedConfiguration({
    ctx,
    kind: "serviceSelection.apply",
    selectedRoots: normalized,
    ...(defaultSelection ? { defaultSelection: true as const } : {}),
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
  extensionId: string;
  /** Repository transactions this run opened in the operations agent. */
  publishedRepositories: Array<{ repository: string; transactionId: string }>;
  /** Integration transactions this run opened in the operations agent. */
  publishedIntegrations: Array<{ integrationId: string; transactionId: string }>;
  enabledServiceIds: string[]; // services newly enabled this run
  touchedServiceIds: string[];
  previouslyEnabledServiceIds: string[];
  selectedRootsBefore: string[] | null;
  /** The selection was the default one, which no file holds. */
  selectionWasDefault: boolean;
  /** The extension was installed before this run: an update. */
  installedBefore: boolean;
  /** Setting keys this run inserted. */
  stagedSettingKeys: string[];
  /** Name claims this run inserted. */
  claimedNames: NameClaim[];
  /** Database roles this run created. */
  createdRoles: string[];
}

interface InstallFailure {
  step: string;
  message: string;
}

/** A rollback that stopped; `leftBehind` names what it did not undo. */
class RollbackIncomplete extends Error {
  constructor(
    readonly failure: unknown,
    readonly leftBehind: string[],
  ) {
    super(safeDiagnostic(failure));
  }
}

function failedInstall(
  failure: InstallFailure,
  rollback: { outcome: "completed" } | { outcome: "incomplete"; leftBehind: string[] },
): AdminJobFailure {
  return new AdminJobFailure(`Install failed at step "${failure.step}": ${failure.message}`, {
    failedStep: failure.step,
    rollback,
    // A rollback's configuration apply is not the outcome of this job.
    configuration: null,
  });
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
  const rollback = completedExtensionStep<{ ledger: InstallLedger } & InstallFailure>(
    workflow,
    "rollback.intent",
  );
  if (rollback) {
    await extensionStep(workflow, "rollback", rollback.ledger, () =>
      rollbackInstall(ctx, rollback.ledger, workflow),
    );
    throw failedInstall(rollback, { outcome: "completed" });
  }
  const { manifest } = opts;
  const installedByUserId = actorUserIdOrNull(opts.actorId);

  // Everything that can be decided without touching the deployment is decided
  // here, before the first mutation.
  const { installedBefore } = await extensionStep(workflow, "preflight", opts, async () => {
    await preflightExtensionInstall(opts);
    return { installedBefore: (await readReviewState(manifest)).installed };
  });
  // Revocation can land between queueing and execution, so it is rechecked
  // immediately before the first mutation as well as at the end.
  let bookkeepingCommitted = completedExtensionStep(workflow, "bookkeeping") !== undefined;
  if (!bookkeepingCommitted && !hasExtensionPublications(workflow))
    await assertNotRevoked(manifest.id, manifest.version);

  const ledger: InstallLedger = {
    extensionId: manifest.id,
    publishedRepositories: [],
    publishedIntegrations: [],
    enabledServiceIds: [],
    touchedServiceIds: [],
    previouslyEnabledServiceIds: [],
    selectedRootsBefore: null,
    selectionWasDefault: false,
    installedBefore,
    stagedSettingKeys: [],
    claimedNames: [],
    createdRoles: [],
  };
  let rollbackRequired = false;
  let step = "preflight";
  const serviceComponents = manifest.services ?? [];
  const integrationComponents = manifest.integrations ?? [];
  let capabilitiesBefore: Record<string, string> | null = null;

  const run = async (): Promise<{ id: string; components: number }> => {
    const pendingServiceRepoRows: Array<typeof serviceRepository.$inferInsert> = [];
    // Repository URL -> what this install actually published for it, so a
    // component's provenance is checked against the agent's answer rather than
    // against a re-derived identifier.
    const publishedByRepo = new Map<string, { repository: string; serviceIds: string[] }>();
    // Validated by preflight: one ref per repository.
    const serviceRepos = new Map<string, (typeof serviceComponents)[number]>();
    for (const component of serviceComponents) serviceRepos.set(component.repo, component);

    if (serviceComponents.length > 0) {
      step = "selection.before";
      const original = await extensionStep(workflow, "selection.before", {}, async () => {
        const registry = getServiceRegistry();
        const summary = await getServiceSelectionSummary(registry);
        return {
          roots: [...summary.selectedRoots],
          source: summary.source,
          enabled: serviceComponents
            .map((c) => c.service)
            .filter((id) => registry.get(id)?.enabled === true),
          capabilities: Object.fromEntries(await capabilityEndpointSnapshot()),
        };
      });
      ledger.selectedRootsBefore = original.roots;
      ledger.selectionWasDefault = original.source === "default";
      ledger.touchedServiceIds = serviceComponents.map((component) => component.service);
      ledger.previouslyEnabledServiceIds = original.enabled;
      capabilitiesBefore = original.capabilities;
    }

    // Pin every repository to the exact commit the review describes.
    step = "inspections";
    const inspected = await extensionStep(workflow, "inspections", opts, async () => ({
      repositories: [
        ...(await inspectExtensionServiceRepos(
          opts,
          { namespace: "extension.install.inspect", identity: `${ctx.jobId}:${manifest.id}` },
          ctx.signal,
        )),
      ],
      integrations: [
        ...(await inspectExtensionIntegrations(
          opts,
          {
            namespace: "extension.install.integration",
            identity: `${ctx.jobId}:${manifest.id}`,
            ctx,
          },
          ctx.signal,
        )),
      ],
    }));
    const inspections = new Map<string, RepositoryInspection>(inspected.repositories);
    const integrationInspections = new Map<string, IntegrationInspection>(inspected.integrations);
    const services = inspectedServices(opts, inspections);

    // The install review, as the administrator confirmed it. Nothing has
    // changed yet; a refusal here leaves the deployment as it was.
    step = "review";
    await extensionStep(workflow, "review", opts, async () => {
      const review = await reviewExtensionInstall(
        opts,
        inspections,
        integrationInspections,
        await readReviewState(manifest),
      );
      if (review.problems.length > 0) throw new ExtensionPreflightError(review.problems.join("; "));
      if (opts.confirmation !== undefined || !installedBefore) {
        if (opts.confirmation !== review.confirmation)
          throw new ExtensionPreflightError(
            "This extension needs a fresh review and explicit confirmation",
          );
      } else if (review.changes?.reviewRequired) {
        throw new ExtensionReviewRequiredError(review.changes);
      }
      const supplied = opts.settings ?? [];
      const entries = new Map((manifest.config ?? []).map((entry) => [entry.key, entry]));
      for (const setting of supplied) {
        const entry = entries.get(setting.key);
        if (!entry)
          throw new ExtensionPreflightError(
            `Extension "${manifest.id}" has no setting "${setting.key}"`,
          );
        if (entry.generated === true)
          throw new ExtensionPreflightError(
            `Setting "${setting.key}" is generated by the platform and cannot be set`,
          );
      }
      const clear = Object.fromEntries(
        supplied.flatMap((setting) =>
          setting.value !== undefined ? [[setting.key, setting.value] as const] : [],
        ),
      );
      const valueProblems = extensionSettingValueProblems(
        manifest,
        clear,
        new Map([...services].map(([id, { manifest: service }]) => [id, service])),
        new Map(
          [...integrationInspections].map(([id, inspection]) => [
            id,
            { configSchema: inspection.configSchema },
          ]),
        ),
      );
      if (valueProblems.length > 0)
        throw new ExtensionPreflightError(
          valueProblems.map(({ key, reason }) => `Setting "${key}": ${reason}`).join("; "),
        );
      const suppliedKeys = new Set(supplied.map((setting) => setting.key));
      const missing = review.settings
        .filter(
          (setting) => setting.required && !setting.hasValue && !suppliedKeys.has(setting.key),
        )
        .map((setting) => setting.key);
      if (missing.length > 0)
        throw new ExtensionPreflightError(`Required settings are missing: ${missing.join(", ")}`);
      return { confirmation: review.confirmation };
    });

    // The update's safety net: today's full backup, before anything changes.
    if (installedBefore && opts.backup !== false) {
      step = "backup";
      await extensionStep(workflow, "backup", { backupId: ctx.jobId }, async () => {
        try {
          await executeAdminJobOperation(
            ctx,
            { kind: "backup.create", backupId: `pre-extension-update-${ctx.jobId}` },
            "extension.update.backup",
          );
        } catch (error) {
          if (isPending(error)) throw error;
          throw new ExtensionPreflightError(
            "The backup before the update failed; nothing was changed",
          );
        }
        return null;
      });
    }

    // Settings first: generated values exist once, before any service could
    // start with them, and a resumed job finds the same ones.
    step = "settings.stage";
    rollbackRequired = true;
    ledger.stagedSettingKeys = await extensionDatabaseStep(
      workflow,
      "settings.stage",
      { keys: (opts.settings ?? []).map((setting) => setting.key) },
      (tx) =>
        stageExtensionSettings(tx, manifest, opts.settings ?? [], {
          reconcile: !installedBefore,
        }),
    );

    // Names before anything that carries them: a purge of an interrupted
    // install finds every role and volume through its claims.
    step = "names.claim";
    const manifests = new Map([...services].map(([id, { manifest: service }]) => [id, service]));
    ledger.claimedNames = await extensionDatabaseStep(
      workflow,
      "names.claim",
      { claims: extensionNameClaims(opts, manifests) },
      (tx) => claimNames(tx, manifest.id, extensionNameClaims(opts, manifests)),
    );

    // 1. Install every repository at its inspected commit, with the grants the
    // review approved. The agent keeps each previous checkout, and this run's
    // recovery note, until the change settles.
    const approvedGrants = approvedGrantsFor(services);
    for (const svc of serviceRepos.values()) {
      const inspection = inspections.get(svc.repo);
      if (!inspection) throw new Error(`Service repository "${svc.repo}" was not inspected`);
      step = "repository.publish";
      await ctx.log(
        `Installing service repository for ${svc.service} at commit ${inspection.commit}...`,
      );
      const serviceIds = declaredServiceIds(opts, svc.repo);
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
          serviceIds,
          approvedGrants: Object.fromEntries(
            serviceIds.map((id) => [id, approvedGrants[id] ?? []]),
          ),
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

    // The roles the services request, with the passwords the agent keeps.
    if ([...manifests.values()].some((service) => service.requests?.database)) {
      step = "database.provision";
      try {
        const roles = await extensionStep(workflow, "database.provision", { id: manifest.id }, () =>
          provisionExtensionDatabase(manifest.id, {
            ctx,
            operationKey: createDurableOpsKey(
              "extension.database.provision",
              `${ctx.jobId}:${manifest.id}`,
            ),
            signal: ctx.signal,
          }),
        );
        ledger.createdRoles = roles.filter((role) => role.created).map((role) => role.name);
      } catch (error) {
        if (error instanceof ExtensionDatabaseRefusedError)
          ledger.createdRoles = error.provisioned
            .filter((role) => role.created)
            .map((role) => role.name);
        throw error;
      }
    }

    // 2. Reload the registry so the freshly installed services appear in
    // list(), then enable them (applySelectionRoots also persists the file).
    // An optional service is published, recorded and provisioned, but only
    // started when it was enabled before this run.
    const started = serviceComponents
      .filter(
        (component) =>
          component.optional !== true ||
          ledger.previouslyEnabledServiceIds.includes(component.service),
      )
      .map((component) => component.service);
    if (serviceComponents.length > 0) {
      step = "selection.enable";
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
      const newlyEnabled = await extensionStep(workflow, "selection.enable", started, async () => {
        const roots = ledger.selectedRootsBefore;
        // Recorded above whenever the extension brings services.
        if (!roots) throw new Error("The service selection before the install is unknown");
        const added = started.filter((id) => !roots.includes(id));
        if (added.length)
          await applySelectionRoots(
            ctx,
            [...roots, ...added],
            false,
            createDurableOpsKey("extension.selection.enable", `${ctx.jobId}:${manifest.id}`),
            ctx.signal,
          );
        return added;
      });
      ledger.enabledServiceIds.push(...newlyEnabled);

      step = "render";
      await ctx.log("Rendering compose...");
      const rendered = await renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.config.render", `${ctx.jobId}:${manifest.id}`),
        signal: ctx.signal,
      });
      for (const serviceId of started) {
        // The rendered reference includes the mandatory digest. Pull failure is
        // fatal: starting a cached image would make the recorded extension
        // version claim an artifact that was never acquired.
        step = "pull";
        const pulled = await dockerComposeAction(serviceId, "pull", {
          expectedConfigurationRevisionId: rendered.revisionId,
          ctx,
          operationKey: createDurableOpsKey(
            "extension.service.pull",
            `${ctx.jobId}:${manifest.id}:${serviceId}`,
          ),
          signal: ctx.signal,
        });
        if (pulled.exitCode !== 0) {
          throw new Error(`Failed to pull community service image ${serviceId}`);
        }
        step = "start";
        await serviceStart(serviceId, ctx);
      }

      step = "health.wait";
      await extensionStep(workflow, "health.wait", started, async () => {
        await waitForExtensionServicesHealthy(
          started.map((id) => ({
            id,
            hasHealthcheck: getServiceRegistry().get(id)?.manifest.container.healthcheck != null,
          })),
          { signal: ctx.signal },
        );
        return null;
      });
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
      step = "integration.publish";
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
      step = "integration.reload";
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
    // rows, the parent record with what was approved, the component links, the
    // owner tags and the settings in the form this version declares. A crash
    // at any point then leaves either the whole consistent record set (update
    // case) or none of this run's rows (fresh install), never a parent with
    // zero components — which removeExtension reads to decide what to tear down.
    step = "bookkeeping";
    const now = new Date();
    const components = coreServices.extensionComponentSummary(manifest);
    // Only what the agent was given in the publish step, in its stored form.
    const approved = approvedGrantsSchema.parse(approvedGrants);
    // Last gate before the install becomes authoritative.
    if (!bookkeepingCommitted) {
      await assertNotRevoked(manifest.id, manifest.version);
      await assertComponentOwnership(manifest.id, components);
    }
    await extensionDatabaseStep(
      workflow,
      "bookkeeping",
      { manifest, pendingServiceRepoRows, pendingIntegrationRows, approved },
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
            enabled: true,
            approvedGrants: approved,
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
              enabled: true,
              approvedGrants: approved,
              updatedAt: now,
            },
          });

        await tx
          .delete(installedExtensionComponent)
          .where(eq(installedExtensionComponent.extensionId, manifest.id));
        if (components.length > 0) {
          await tx.insert(installedExtensionComponent).values(
            components.map((c) => {
              const service = c.kind === "service" ? services.get(c.id) : undefined;
              return {
                extensionId: manifest.id,
                kind: c.kind,
                componentId: c.id,
                resolvedCommit: service?.commit ?? null,
                imageDigest: service?.manifest.container.digest ?? null,
              };
            }),
          );
        }
        await tagOwnedConfigurationRows(tx, manifest.id, components);
        // The settings now take this version's form: dropped entries go,
        // except generated values, which stay until the data is removed.
        await stageExtensionSettings(tx, manifest, []);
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
        if (isPending(error)) throw error;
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
        if (isPending(error)) throw error;
        throw new JobObservationPending("recovery_required");
      }
    }
    // A platform consumer of what this extension provides picks up its new
    // endpoints in an apply of its own; this never fails the install.
    const before = capabilitiesBefore;
    if (before)
      await extensionStep(workflow, "consumers.apply", {}, async () => {
        await applyChangedCapabilityConsumers(ctx, new Map(Object.entries(before)), manifest.name);
        return null;
      });
    await ctx
      .log(`Extension "${manifest.id}" installed (${components.length} component(s)).`)
      .catch(() => {});
    return { id: manifest.id, components: components.length };
  };

  try {
    // The version being installed is the one its settings are read with,
    // from the first render on; a rollback renders the installed one again.
    return await withManifestBeingInstalled(manifest, run);
  } catch (err) {
    if (isPending(err) || ctx.signal.aborted) throw err;
    if (err instanceof TrustedConfigurationApplyError && !isProvenConfigurationNonCommit(err))
      throw err;
    if (bookkeepingCommitted) throw err;
    if (!rollbackRequired) throw err;
    const failure: InstallFailure = { step, message: failureMessage(err) };
    await ctx
      .log(
        `Install failed at step "${failure.step}": ${failure.message}. Rolling back...`,
        "stderr",
      )
      .catch(() => {});
    await extensionStep(workflow, "rollback.intent", {}, async () => ({ ledger, ...failure }));
    try {
      await extensionStep(workflow, "rollback", ledger, () =>
        rollbackInstall(ctx, ledger, workflow),
      );
    } catch (rbErr) {
      const leftBehind = rbErr instanceof RollbackIncomplete ? rbErr.leftBehind : [];
      await ctx
        .log(
          `Rollback did not finish: ${safeDiagnostic(rbErr)}${leftBehind.length > 0 ? `. Left behind: ${leftBehind.join("; ")}` : ""}`,
          "stderr",
        )
        .catch(() => {});
      const cause = rbErr instanceof RollbackIncomplete ? rbErr.failure : rbErr;
      if (isPending(cause)) throw cause;
      throw failedInstall(failure, { outcome: "incomplete", leftBehind });
    }
    await ctx.log("Rollback complete: nothing of this install remains.").catch(() => {});
    throw failedInstall(failure, { outcome: "completed" });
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
  const { extensionId } = ledger;
  const firstInstall = !ledger.installedBefore;
  const selectionChanged =
    ledger.publishedRepositories.length > 0 || ledger.enabledServiceIds.length > 0;
  // What is still to undo, in order; a step that cannot finish reports the rest.
  const remaining = [
    ...ledger.publishedIntegrations.map(({ integrationId }) => `integration ${integrationId}`),
    ...ledger.enabledServiceIds.map((id) => `container of ${id}`),
    ...(firstInstall && extensionId && selectionChanged ? ["volumes and networks"] : []),
    ...ledger.publishedRepositories.map(({ repository }) => `service repository ${repository}`),
    ...ledger.createdRoles.map((role) => `database role ${role}`),
    ...(ledger.touchedServiceIds.length > 0 && selectionChanged ? ["service selection"] : []),
    ...(ledger.claimedNames.length > 0 ? ["name claims"] : []),
    ...(firstInstall && ledger.stagedSettingKeys.length > 0 ? ["settings"] : []),
  ];
  const done = (count = 1) => remaining.splice(0, count);
  const stop = (error: unknown): never => {
    throw new RollbackIncomplete(error, [...remaining]);
  };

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
      done();
    } catch (error) {
      if (isPending(error)) stop(error);
      await ctx
        .log(
          `Rollback: the operations agent could not restore integration ${transaction.integrationId}: ${safeDiagnostic(error)}`,
          "stderr",
        )
        .catch(() => {});
      stop(new JobObservationPending("recovery_required"));
    }
  }
  if (ledger.publishedIntegrations.length > 0) {
    await reloadIntegrations().catch(() => {});
  }

  for (const svc of ledger.enabledServiceIds) {
    const removed = await dockerComposeAction(svc, "remove", {
      ctx,
      operationKey: createDurableOpsKey("extension.service.rollback", `${ctx.jobId}:${svc}`),
    }).catch(stop);
    if (removed.exitCode !== 0) stop(new Error(`Community runtime rollback failed for ${svc}`));
    done();
  }
  // A first install leaves nothing for the next claimant of its service ids
  // to start with: its labelled volumes and networks go with it.
  if (firstInstall && extensionId && selectionChanged) {
    try {
      await removeExtensionVolumes(extensionId, {
        ctx,
        operationKey: createDurableOpsKey("extension.volumes.rollback", ctx.jobId),
      });
      const networks = await removeExtensionNetworks(extensionId, {
        ctx,
        operationKey: createDurableOpsKey("extension.networks.rollback", ctx.jobId),
      });
      if (networks.inUse.length > 0)
        await ctx
          .log(`Rollback: networks still in use: ${networks.inUse.join(", ")}`, "stderr")
          .catch(() => {});
      done();
    } catch (error) {
      stop(error);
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
      done();
    } catch (error) {
      await ctx
        .log(
          `Rollback: the operations agent could not restore repository ${transaction.repository}: ${safeDiagnostic(error)}`,
          "stderr",
        )
        .catch(() => {});
      stop(new JobObservationPending("recovery_required"));
    }
  }
  // Roles this run created go; an update's previous roles get their previous
  // definition back from the restored repository records.
  if (extensionId) {
    try {
      if (ledger.createdRoles.length > 0) {
        await removeExtensionDatabase(
          { extensionId, roles: ledger.createdRoles },
          {
            ctx,
            operationKey: createDurableOpsKey("extension.database.rollback", ctx.jobId),
          },
        );
        done(ledger.createdRoles.length);
      }
      if (ledger.installedBefore)
        await extensionStep(workflow, "database.restore", { extensionId }, async () => {
          const registered = await readCommunityServices({ signal: ctx.signal });
          // Only when the restored version requests a role at all.
          if (
            registered.services.some(
              (service) =>
                service.extensionId === extensionId &&
                (service.manifest as { requests?: { database?: unknown } }).requests?.database,
            )
          )
            await provisionExtensionDatabase(extensionId, {
              ctx,
              operationKey: createDurableOpsKey("extension.database.restore", ctx.jobId),
            });
          return null;
        });
    } catch (error) {
      stop(error);
    }
  }
  // With the previous checkouts back, restore the selection and runtimes. The
  // agent drops the recovery notes only after that succeeds; otherwise the
  // next recovery finishes the job from them.
  if (ledger.touchedServiceIds.length > 0 && ledger.selectedRootsBefore && selectionChanged) {
    try {
      await initServiceRegistry({ strict: true });
      await applySelectionRoots(
        ctx,
        ledger.selectedRootsBefore,
        false,
        createDurableOpsKey("extension.selection.rollback", ctx.jobId),
        ctx.signal,
        ledger.selectionWasDefault,
      );
      await renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.rollback.render", ctx.jobId),
        signal: ctx.signal,
      });
      for (const serviceId of ledger.previouslyEnabledServiceIds) {
        await serviceStart(serviceId, ctx, "extension-restore");
      }
      done();
    } catch (error) {
      await ctx
        .log(`Rollback: failed to restore service state: ${safeDiagnostic(error)}`, "stderr")
        .catch(() => {});
      stop(new JobObservationPending("recovery_required"));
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
      stop(new JobObservationPending("recovery_required"));
    }
  }
  if (extensionId && ledger.claimedNames.length > 0) {
    await extensionDatabaseStep(
      workflow,
      "rollback.claims",
      { claims: ledger.claimedNames },
      (tx) => releaseNameClaims(tx, extensionId, ledger.claimedNames),
    ).catch(stop);
    done();
  }
  // A failed update keeps what it generated, so a retry reuses it.
  if (extensionId && firstInstall && ledger.stagedSettingKeys.length > 0) {
    await extensionDatabaseStep(
      workflow,
      "rollback.settings",
      { keys: ledger.stagedSettingKeys },
      (tx) => deleteExtensionSettings(tx, extensionId, ledger.stagedSettingKeys),
    ).catch(stop);
    done();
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

  // A network holds no data, so it goes whatever happens to the data. One a
  // container still uses is left and named; this never fails the removal.
  await extensionStep(workflow, "networks.remove", { id }, async () => {
    try {
      const networks = await removeExtensionNetworks(id, {
        ctx,
        operationKey: createDurableOpsKey("extension.networks.remove", `${ctx.jobId}:${id}`),
        signal: ctx.signal,
      });
      if (networks.inUse.length > 0)
        await ctx
          .log(`Networks still in use were left in place: ${networks.inUse.join(", ")}`, "stderr")
          .catch(() => {});
    } catch (error) {
      if (isPending(error)) throw error;
      await ctx
        .log(`The extension's networks could not be removed: ${safeDiagnostic(error)}`, "stderr")
        .catch(() => {});
    }
    return null;
  });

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
    confirmation: payload.confirmation,
    settings: payload.settings,
    backup: payload.backup,
  });
}

export async function handleExtensionRemoveJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const { id } = ctx.payload as { id: string };
  if (!id) throw new Error("extension remove job is missing id");
  return removeExtension(ctx, id);
}
