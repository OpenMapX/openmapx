import { approvedGrantsSchema } from "@openmapx/core/api-contracts";
import { isOpsBusyHolderMessage } from "@openmapx/core/ops";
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
import { processLogger } from "../process-logger";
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
import { raiseAttention, resolveAttention } from "./attention";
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
  readExtensionVolumes,
  removeExtensionData,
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
import {
  findExtensionJobPendingRecovery,
  type RollbackRetryRequest,
} from "./extension-rollback-retry";
import {
  type ExtensionBeingInstalled,
  withExtensionBeingInstalled,
} from "./extension-setting-rows";
import {
  deleteExtensionSettings,
  extensionSettingValueProblems,
  isOptionalConfigEntry,
  pendingExtensionSettingRows,
  stageExtensionSettings,
} from "./extension-settings";
import { extensionPendingErasures } from "./extension-state";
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
import { ServicePullRefusal, servicePullFailure } from "./service-pull-failure";
import {
  communityServiceRepository,
  getServiceRegistry,
  initServiceRegistry,
  restoreEnabledServiceIds,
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

function lastRecordedBusyHolder(ctx?: JobContext): string | undefined {
  const observation = ctx?.checkpointResult?.observation as
    | { reason?: unknown; detail?: unknown }
    | undefined;
  if (
    observation?.reason === "busy" &&
    typeof observation.detail === "string" &&
    isOpsBusyHolderMessage(observation.detail)
  ) {
    return observation.detail;
  }
  const logged = ctx?.checkpointResult?._busyLoggedHolders;
  if (Array.isArray(logged)) {
    for (let index = logged.length - 1; index >= 0; index -= 1) {
      const candidate = logged[index];
      if (typeof candidate === "string" && isOpsBusyHolderMessage(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** The most specific message a failure allows: an operation's error class and first diagnostic line ride along. */
function failureMessage(error: unknown, ctx?: JobContext): string {
  // Already cleaned as the log line it is.
  if (error instanceof ServicePullRefusal) return error.message;
  if (error instanceof ApiOpsError) {
    if (error.errorClass === "expired") {
      const holder = lastRecordedBusyHolder(ctx);
      return holder
        ? `Target stayed busy past the request deadline (${sanitizeExtensionOutputString(holder)})`
        : "The operation was not admitted before its request deadline";
    }
    const base = `${sanitizeExtensionOutputString(error.message)} (${error.errorClass})`;
    const detail =
      error.failureResult?.diagnostics?.tail.find(
        (entry) => entry.stream === "stderr" && entry.message.trim().length > 0,
      )?.message ??
      error.failureResult?.diagnostics?.tail.find((entry) => entry.message.trim().length > 0)
        ?.message;
    return detail ? `${base}: ${sanitizeExtensionOutputString(detail)}` : base;
  }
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
 * The extension's services a backup before its update covers, in the order
 * given: those enabled whose manifest flags a volume for backup, as the
 * backup's own service discovery selects them.
 */
function extensionBackupServiceIds(enabledServiceIds: readonly string[]): string[] {
  const registry = getServiceRegistry();
  return enabledServiceIds.filter((id) => {
    const service = registry.get(id);
    return (
      service?.enabled === true &&
      (service.manifest.volumes ?? []).some((volume) => volume.backup === true)
    );
  });
}

function committedEnabledServiceIds(value: unknown): string[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as { outcome?: unknown; enabledServiceIds?: unknown };
  if (
    entry.outcome === "committed" &&
    Array.isArray(entry.enabledServiceIds) &&
    entry.enabledServiceIds.every((id): id is string => typeof id === "string")
  ) {
    return entry.enabledServiceIds;
  }
  return null;
}

/**
 * Restores only the missing started service IDs on top of the current registry
 * set from this job's newest committed configuration outcome when a re-run
 * after an API restart replays selection/render against a stale boot-time env.
 */
export function restoreAppliedSelectionFromJob(
  ctx: JobContext,
  operationKeys: readonly string[],
  expectedEnabledIds: readonly string[],
): void {
  const registry = getServiceRegistry();
  const missing = expectedEnabledIds.filter((id) => registry.get(id)?.enabled !== true);
  if (missing.length === 0) return;

  const outcomes = ctx.checkpointResult?._configurationOutcomes as
    | Record<string, unknown>
    | undefined;
  const candidates: unknown[] = [ctx.checkpointResult?.configuration];
  for (let index = expectedEnabledIds.length - 1; index >= 0; index -= 1) {
    const serviceId = expectedEnabledIds[index];
    if (!serviceId) continue;
    candidates.push(
      outcomes?.[
        createDurableOpsKey("admin-job.config.prepare", `${ctx.jobId}:start:${serviceId}`)
      ],
    );
  }
  for (const key of operationKeys) {
    candidates.push(outcomes?.[key]);
  }

  let newestCommitted: string[] | null = null;
  for (const candidate of candidates) {
    const enabled = committedEnabledServiceIds(candidate);
    if (enabled) {
      newestCommitted = enabled;
      break;
    }
  }
  if (!newestCommitted) return;

  const toEnable = missing.filter((id) => newestCommitted.includes(id));
  if (toEnable.length === 0) return;

  restoreEnabledServiceIds(toEnable);
}

/**
 * Make `roots` the operator's selection and apply it: the ops-agent writes
 * `service-selection.json`, which the CLI renders too, and the registry of the
 * running API follows the applied generation without a restart. With
 * `defaultSelection`, `roots` are the defaults and the agent removes the file.
 */
export async function applySelectionRoots(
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
export function extensionEffects(
  workflow: ExtensionWorkflow,
  ctx: JobContext,
  extensionVersion?: string,
) {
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
  /**
   * The setting keys the installed version declares, for an update's
   * rollback. Absent in a job that started before it was recorded, whose
   * rollback then deletes every row it inserted.
   */
  installedSettingKeys?: string[];
  /** Name claims this run inserted. */
  claimedNames: NameClaim[];
  /** Database roles this run created. */
  createdRoles: string[];
  /**
   * The extension's labelled volumes before this run changed anything, such
   * as the data an uninstall kept. Null when not recorded: a job that started
   * before the record existed, whose rollback then removes no volume.
   */
  volumesBefore?: string[] | null;
}

interface InstallFailure {
  step: string;
  message: string;
}

/** A rollback attempt that stopped; `leftBehind` names what it did not undo. */
class RollbackIncomplete extends Error {
  constructor(readonly leftBehind: string[]) {
    super(`The rollback left behind: ${leftBehind.join("; ")}`);
  }
}

/**
 * A rollback that finished. `leftStopped` names services it did not restart
 * because the administrator deselected them since the run. The volumes
 * attached to those containers survive the rollback.
 */
interface RollbackDone {
  leftStopped: string[];
  retainedVolumes: string[];
}

/** An undo that would overwrite a change made since the run; `leftBehind` names what stays. */
class RollbackConflict extends Error {
  constructor(
    readonly leftBehind: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The service selection without what this run added to it, worked out from
 * the selection as it is now: a rollback can run long after the failure (its
 * own retries, or an administrator's), and a change made in between stays. A
 * service this run added that is no longer selected needs nothing. The
 * default selection comes back only when the selection is still exactly the
 * one this run made of it. A selection that names a service the registry no
 * longer has, which the rollback can neither keep nor drop without
 * overwriting someone's choice, stops the rollback, naming the service.
 */
async function selectionWithoutThisRun(
  ledger: InstallLedger,
  registry: ReturnType<typeof getServiceRegistry>,
): Promise<{ roots: string[]; defaultSelection: boolean }> {
  const current = await getServiceSelectionSummary(registry);
  if (current.source === "default")
    return { roots: [...current.selectedRoots], defaultSelection: true };
  const added = new Set(ledger.enabledServiceIds);
  const roots = current.selectedRoots.filter((id) => !added.has(id));
  const before = ledger.selectedRootsBefore ?? [];
  if (
    ledger.selectionWasDefault &&
    roots.length === before.length &&
    before.every((id) => roots.includes(id))
  )
    return { roots: [...before], defaultSelection: true };
  const installed = new Set(registry.list().map((service) => service.manifest.id));
  const missing = roots.filter((id) => !installed.has(id));
  if (missing.length > 0) {
    const names = missing.join(", ");
    throw new RollbackConflict(
      `service selection: ${names} ${missing.length === 1 ? "is" : "are"} selected but no longer installed`,
      `The service selection changed since the install started and selects ${names}, which ${missing.length === 1 ? "is" : "are"} no longer installed; deselect ${missing.length === 1 ? "it" : "them"} or install ${missing.length === 1 ? "it" : "them"} again, then retry the recovery`,
    );
  }
  return { roots, defaultSelection: false };
}

/** "Install failed at step …" or "Update failed at step …", as the run was one or the other. */
function failureSentence(ledger: Pick<InstallLedger, "installedBefore">, failure: InstallFailure) {
  return `${ledger.installedBefore ? "Update" : "Install"} failed at step "${failure.step}": ${failure.message}`;
}

function failedInstall(
  ledger: Pick<InstallLedger, "installedBefore">,
  failure: InstallFailure,
  rollback:
    | ({ outcome: "completed" } & Partial<RollbackDone>)
    | { outcome: "incomplete"; leftBehind: string[] },
): AdminJobFailure {
  return new AdminJobFailure(failureSentence(ledger, failure), {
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
    await recoverBeforeStarting(ctx);
    return installExtensionNow(ctx, normalized);
  });
}

/**
 * Finish what an interrupted change left behind before a job starts its own.
 * A change only the job that started it can settle (one whose rollback is
 * still being retried) refuses this job outright: it has changed nothing, and
 * a job that has not started its own steps cannot wait and resume.
 */
async function recoverBeforeStarting(ctx: JobContext): Promise<void> {
  if (ctx.checkpointResult?._extensionWorkflow) return;
  await recoverBeforeExtensionChange(ctx);
}

/**
 * Settle an interrupted extension change before this one, as
 * `recoverBeforeStarting` does, also when the job already opened its own
 * workflow. With `proceedPastOtherExtension`, the extension a job changes
 * without publishing anything, a rollback still being retried by another
 * extension's job does not refuse it; one of the same extension, or of an
 * extension the job row does not name, still does.
 */
export async function recoverBeforeExtensionChange(
  ctx: JobContext,
  options: { proceedPastOtherExtension?: string } = {},
): Promise<void> {
  try {
    await recoverInterruptedExtensionChanges(ctx.signal, { ctx });
  } catch (error) {
    if (!(error instanceof JobObservationPending) || error.reason !== "recovery_required")
      throw error;
    const stuck = await findExtensionJobPendingRecovery().catch(() => null);
    if (
      stuck?.extensionId &&
      options.proceedPastOtherExtension &&
      stuck.extensionId !== options.proceedPastOtherExtension
    )
      return;
    if (stuck)
      throw new ExtensionPreflightError(
        `Job ${stuck.id} has not finished undoing a change of extension "${stuck.extensionId ?? "unknown"}"; resolve what blocks it and retry its recovery in Activity or with "openmapx extensions recover ${stuck.id}", then try again`,
      );
    throw new ExtensionPreflightError(
      "Another extension change has not finished yet; try again once it has (see Activity)",
    );
  }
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
  if (rollback) return finishRollback(ctx, workflow, rollback.ledger, rollback);
  const { manifest } = opts;
  const installedByUserId = actorUserIdOrNull(opts.actorId);

  // Everything that can be decided without touching the deployment is decided
  // here, before the first mutation.
  const { installedBefore, disabledBefore, installedSettingKeys } = await extensionStep(
    workflow,
    "preflight",
    opts,
    async () => {
      const { disabledBefore } = await preflightExtensionInstall(opts);
      const state = await readReviewState(manifest);
      return {
        installedBefore: state.installed,
        disabledBefore,
        installedSettingKeys: (state.installedManifest?.config ?? []).map((entry) => entry.key),
      };
    },
  );
  const install: ExtensionBeingInstalled = { manifest, pendingRows: [] };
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
    installedSettingKeys,
    claimedNames: [],
    createdRoles: [],
    volumesBefore: null,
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
    // A verified manifest names each service's commit, and the catalogue pins
    // the manifest: what the agent fetched must be exactly that commit.
    if (opts.sourceTrust === "verified")
      for (const component of serviceComponents)
        if (inspections.get(component.repo)?.commit !== component.ref)
          throw new ExtensionPreflightError(
            `Service repository "${component.repo}" resolved to a commit other than the one the catalogue pinned`,
          );
    const integrationInspections = new Map<string, IntegrationInspection>(inspected.integrations);
    const services = inspectedServices(opts, inspections);

    // The install review, as the administrator confirmed it. Nothing has
    // changed yet; a refusal here leaves the deployment as it was.
    step = "review";
    await extensionStep(workflow, "review", opts, async () => {
      const state = await readReviewState(manifest);
      const review = await reviewExtensionInstall(opts, inspections, integrationInspections, state);
      if (review.problems.length > 0) throw new ExtensionPreflightError(review.problems.join("; "));
      if (opts.confirmation !== undefined || !installedBefore) {
        if (opts.confirmation !== review.confirmation)
          throw new ExtensionPreflightError(
            "This extension needs a fresh review and explicit confirmation",
          );
      } else if (review.changes?.reviewRequired) {
        throw new ExtensionReviewRequiredError(review.changes, state.secretRecipientKeys);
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
        // An empty value means "not set"; it is accepted only to unset an optional entry.
        if (setting.value === "" && !isOptionalConfigEntry(entry))
          throw new ExtensionPreflightError(`Setting "${setting.key}" has no value`);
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
      const suppliedKeys = new Set(
        supplied.filter((setting) => setting.value !== "").map((setting) => setting.key),
      );
      const missing = review.settings
        .filter(
          (setting) => setting.required && !setting.hasValue && !suppliedKeys.has(setting.key),
        )
        .map((setting) => setting.key);
      if (missing.length > 0)
        throw new ExtensionPreflightError(`Required settings are missing: ${missing.join(", ")}`);
      return { confirmation: review.confirmation };
    });

    // The volumes the extension already has, such as the data an uninstall
    // kept, belong to no run: a rollback removes only the ones this run made.
    // Recorded once, so a resumed job keeps what its first attempt found. A
    // volume the services declare that exists with another extension's label
    // is that extension's data, which Compose would attach: refused here,
    // before anything changes.
    if (serviceComponents.length > 0) {
      step = "volumes.before";
      ledger.volumesBefore = await extensionStep(workflow, "volumes.before", {}, async () => {
        const volumes = await readExtensionVolumes(manifest.id, {
          signal: ctx.signal,
          volumes: [...services.values()].flatMap(({ manifest: service }) =>
            (service.volumes ?? []).map((volume) => volume.name),
          ),
        });
        const [foreign] = volumes.foreign;
        if (foreign)
          throw new ExtensionPreflightError(
            foreign.extensionId
              ? `Volume "${foreign.volume}" already exists and belongs to extension "${foreign.extensionId}"`
              : `Volume "${foreign.volume}" already exists and is labelled for something other than an extension`,
          );
        return [...volumes.labelled];
      });
    }

    // The update's safety net, before anything changes: the database and the
    // volumes the extension's enabled services flag for backup. The job holds
    // no lease on those services here: each agent operation leases a service
    // only until it settles, and every step so far has only read, so the
    // create can stop them under leases of its own.
    if (installedBefore && opts.backup !== false) {
      step = "backup";
      await extensionStep(workflow, "backup", { backupId: ctx.jobId }, async () => {
        try {
          await executeAdminJobOperation(
            ctx,
            {
              kind: "backup.create",
              backupId: `pre-extension-update-${ctx.jobId}`,
              scope: {
                serviceIds: [
                  coreServices.CORE_SERVICE_ID.postgis,
                  ...extensionBackupServiceIds(ledger.previouslyEnabledServiceIds),
                ],
              },
              labels: {
                [coreServices.BACKUP_RESERVED_LABELS.purpose]: "pre-extension-update",
                [coreServices.BACKUP_RESERVED_LABELS.job]: ctx.jobId,
                [coreServices.BACKUP_RESERVED_LABELS.extension]: manifest.id,
              },
            },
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
    // Before its commit point a job only inserts rows and holds back every
    // value that would change a stored row, the installed version's or one a
    // kept-data uninstall left, so its rollback deletes what it inserted and
    // leaves the rows exactly as they were; the job's own reads see the
    // held-back values through `install`. The commit point writes them.
    step = "settings.stage";
    rollbackRequired = true;
    const supplied = opts.settings ?? [];
    const stagedNow = installedBefore
      ? supplied.filter((setting) => !installedSettingKeys.includes(setting.key))
      : supplied;
    ledger.stagedSettingKeys = await extensionDatabaseStep(
      workflow,
      "settings.stage",
      { keys: stagedNow.map((setting) => setting.key) },
      (tx) => stageExtensionSettings(tx, manifest, stagedNow, { reconcile: false }),
    );
    const heldBack = supplied.filter((setting) => !ledger.stagedSettingKeys.includes(setting.key));
    install.pendingRows = await pendingExtensionSettingRows(manifest, heldBack);
    install.clearedKeys = new Set(
      heldBack.filter((setting) => setting.value === "").map((setting) => setting.key),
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
      const selectionEnableKey = createDurableOpsKey(
        "extension.selection.enable",
        `${ctx.jobId}:${manifest.id}`,
      );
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
            selectionEnableKey,
            ctx.signal,
          );
        return added;
      });
      ledger.enabledServiceIds.push(...newlyEnabled);

      step = "render";
      await ctx.log("Rendering compose...");
      const renderOperationKey = createDurableOpsKey(
        "extension.config.render",
        `${ctx.jobId}:${manifest.id}`,
      );
      const rendered = await renderAndPersistCompose({
        ctx,
        operationKey: renderOperationKey,
        signal: ctx.signal,
      });
      restoreAppliedSelectionFromJob(ctx, [renderOperationKey, selectionEnableKey], started);
      // Pull every started service against the rendered revision before
      // starting any: starting a service publishes a new configuration
      // generation, which would make later pulls against `rendered` stale.
      // Pull failure is fatal: starting a cached image would make the recorded
      // extension version claim an artifact that was never acquired.
      for (const serviceId of started) {
        step = "pull";
        const pulled = await dockerComposeAction(serviceId, "pull", {
          expectedConfigurationRevisionId: rendered.revisionId,
          ctx,
          operationKey: createDurableOpsKey(
            "extension.service.pull",
            `${ctx.jobId}:${manifest.id}:${serviceId}`,
          ),
          signal: ctx.signal,
        }).catch((error: unknown) => {
          throw servicePullFailure(error);
        });
        if (pulled.exitCode !== 0) {
          throw new Error(`Failed to pull community service image ${serviceId}`);
        }
      }
      for (const serviceId of started) {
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
      const r = installedBefore
        ? await reloadIntegrations(undefined, manifest.id)
        : await reloadIntegrations();
      await ctx.log(`Reload complete: ${r.reloaded} reloaded, ${r.enabled} enabled`);
      // The reload leaves out an installed integration whose code fails, or
      // that this release cannot run, instead of failing; this change
      // installed it, so the change fails. One the operator holds back is
      // installed as asked; the job says so instead of claiming it runs.
      const ids = integrationComponents.map(({ id }) => id);
      const [failed] = failedIntegrationLoads(ids);
      if (failed) throw new Error(`Integration ${failed.id} failed to load: ${failed.message}`);
      for (const held of heldBackIntegrationLoads(ids)) {
        if (held.loadState === "disabled") throw new Error(held.message);
        await ctx.log(held.message);
      }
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
        // The settings now take this version's form, with the values this
        // run supplied: dropped entries go, except generated values, which
        // stay until the data is removed.
        await stageExtensionSettings(tx, manifest, opts.settings ?? []);
      },
    );
    bookkeepingCommitted = true;
    // A concurrent reload may have seen the disabled parent after validation.
    if (installedBefore && disabledBefore && integrationComponents.length > 0) {
      await reloadIntegrations().catch((error) =>
        ctx
          .log(`The integrations could not be reloaded: ${safeDiagnostic(error)}`, "stderr")
          .catch(() => {}),
      );
    }

    // Once the bookkeeping transaction commits, the install is authoritative.
    // Job-reporting failures must not roll back external state while leaving
    // committed extension rows behind.
    await ctx.setProgress(100).catch(() => {});
    // An update is how an extension this release could not run comes back, so
    // the notice that it could not goes with the committed record.
    await resolveAttention(`extension-incompatible:${manifest.id}`).catch((error) =>
      ctx
        .log(`The incompatibility notice could not be cleared: ${safeDiagnostic(error)}`, "stderr")
        .catch(() => {}),
    );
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
    return await withExtensionBeingInstalled(install, run);
  } catch (err) {
    if (isPending(err) || ctx.signal.aborted) throw err;
    if (err instanceof TrustedConfigurationApplyError && !isProvenConfigurationNonCommit(err))
      throw err;
    if (bookkeepingCommitted) throw err;
    if (!rollbackRequired) throw err;
    const failure: InstallFailure = { step, message: failureMessage(err, ctx) };
    await ctx.log(`${failureSentence(ledger, failure)}. Rolling back...`, "stderr").catch(() => {});
    await extensionStep(workflow, "rollback.intent", {}, async () => ({ ledger, ...failure }));
    return finishRollback(ctx, workflow, ledger, failure);
  }
}

/** How long an unfinished rollback waits before each further attempt. */
const ROLLBACK_RETRY_DELAYS_MS = [2, 10, 30].map((minutes) => minutes * 60_000);

const rollbackAttentionKey = (jobId: string) => `extension-rollback:${jobId}`;

/** The attempts of this job's rollback that stopped, oldest first. */
function stoppedRollbackAttempts(
  workflow: ExtensionWorkflow,
): Array<{ at: string; leftBehind: string[] }> {
  const attempts: Array<{ at: string; leftBehind: string[] }> = [];
  for (;;) {
    const attempt = completedExtensionStep<{ at: string; leftBehind: string[] }>(
      workflow,
      `rollback.stopped:${attempts.length}`,
    );
    if (!attempt) return attempts;
    attempts.push(attempt);
  }
}

/**
 * The stopped attempts that count for the retry schedule: every one, or only
 * those since an administrator last asked for the rollback to be retried.
 */
function scheduledRollbackAttempts(
  ctx: JobContext,
  stopped: ReadonlyArray<{ at: string }>,
): number {
  const request = ctx.checkpointResult?.rollbackRetry as Partial<RollbackRetryRequest> | undefined;
  const requestedAt = Date.parse(String(request?.requestedAt ?? ""));
  if (!Number.isFinite(requestedAt)) return stopped.length;
  return stopped.filter((attempt) => Date.parse(attempt.at) >= requestedAt).length;
}

/** When the next attempt runs on its own, or null when automatic retries have ended. */
function nextRollbackAttemptAt(lastAt: string, scheduled: number): string | null {
  const delay = ROLLBACK_RETRY_DELAYS_MS[scheduled - 1];
  return delay === undefined ? null : new Date(Date.parse(lastAt) + delay).toISOString();
}

/**
 * Undo this run and fail the job. A rollback whose undo cannot finish does not
 * fail the job: the job keeps the operations agent's repository changes, which
 * only it can settle, says what it left behind in its result and on the
 * attention list, and stays pending. Each later run of the job tries the
 * undo steps that failed again, as new operations, after a growing delay,
 * until they succeed; once the delays are used up it stays pending until
 * an administrator has resolved what blocks it and retries it
 * (`retryExtensionJobRecovery`), which tries at once and starts the schedule
 * again. Other extension changes are refused until then.
 */
async function finishRollback(
  ctx: JobContext,
  workflow: ExtensionWorkflow,
  ledger: InstallLedger,
  failure: InstallFailure,
): Promise<never> {
  const stopped = stoppedRollbackAttempts(workflow);
  const last = stopped.at(-1);
  const scheduled = scheduledRollbackAttempts(ctx, stopped);
  if (last && scheduled > 0 && completedExtensionStep(workflow, "rollback") === undefined) {
    const next = nextRollbackAttemptAt(last.at, scheduled);
    if (next === null || Date.now() < Date.parse(next))
      throw new JobObservationPending("recovery_required");
  }
  let done: Partial<RollbackDone> | null;
  try {
    done = await extensionStep(workflow, "rollback", ledger, () =>
      rollbackInstall(ctx, ledger, workflow, stopped.length),
    );
  } catch (error) {
    if (!(error instanceof RollbackIncomplete)) throw error;
    const attempt = await extensionStep(
      workflow,
      `rollback.stopped:${stopped.length}`,
      {},
      async () => ({ at: new Date().toISOString(), leftBehind: error.leftBehind }),
    );
    await reportUnfinishedRollback(
      ctx,
      ledger,
      failure,
      attempt.leftBehind,
      nextRollbackAttemptAt(attempt.at, scheduled + 1),
    );
    throw new JobObservationPending("recovery_required");
  }
  if (last)
    await resolveAttention(rollbackAttentionKey(ctx.jobId)).catch((error) => {
      processLogger.warn(
        { component: "extension-installer", err: error },
        "The attention item of a finished rollback could not be resolved",
      );
    });
  await ctx
    .log(
      ledger.installedBefore
        ? "Rollback complete: the version installed before is back."
        : "Rollback complete: nothing of this install remains.",
    )
    .catch(() => {});
  // A rollback recorded before it reported this returns nothing.
  const leftStopped = done?.leftStopped ?? [];
  if (leftStopped.length > 0)
    await ctx
      .log(
        `Left stopped because they are no longer selected: ${leftStopped.join(", ")}. Select them again to start them.`,
      )
      .catch(() => {});
  if (done?.retainedVolumes?.length)
    await ctx.log(`Retained volumes: ${done.retainedVolumes.join(", ")}.`).catch(() => {});
  throw failedInstall(ledger, failure, {
    outcome: "completed",
    ...(leftStopped.length > 0 ? { leftStopped } : {}),
    ...(done?.retainedVolumes?.length ? { retainedVolumes: done.retainedVolumes } : {}),
  });
}

async function reportUnfinishedRollback(
  ctx: JobContext,
  ledger: InstallLedger,
  failure: InstallFailure,
  leftBehind: string[],
  nextAttemptAt: string | null,
): Promise<void> {
  const where = `from the job in Activity or with "openmapx extensions recover ${ctx.jobId}"`;
  const next =
    nextAttemptAt === null
      ? `Automatic retries have ended: this job does not try again on its own. Once what blocks it is resolved, an administrator retries its recovery ${where}. Until then, other extension changes are refused.`
      : `It is tried again at ${nextAttemptAt}. To try sooner once what blocks it is resolved, retry its recovery ${where}. Until it has finished, other extension changes are refused.`;
  await ctx
    .checkpoint({
      ...ctx.checkpointResult,
      failedStep: failure.step,
      rollback: { outcome: "incomplete", leftBehind, nextAttemptAt },
      configuration: null,
    })
    .catch(() => {});
  await ctx
    .log(`Rollback did not finish. Left behind: ${leftBehind.join("; ")}. ${next}`, "stderr")
    .catch(() => {});
  const operation = ledger.installedBefore ? "update" : "install";
  await raiseAttention({
    key: rollbackAttentionKey(ctx.jobId),
    severity: "critical",
    source: "extensions",
    code: "extension-rollback",
    params: { operation, extensionId: ledger.extensionId },
    title: `The failed ${operation} of extension "${ledger.extensionId}" is not undone yet`,
    detail: `${failureSentence(ledger, failure)}. Left behind: ${leftBehind.join("; ")}. ${next}`,
    action: {
      label: "Open the job",
      href: `/admin/activity?tab=jobs&job=${ctx.jobId}&source=application`,
    },
  }).catch((error) => {
    processLogger.warn(
      { component: "extension-installer", err: error },
      "The attention item of an unfinished rollback could not be raised",
    );
  });
}

/**
 * One attempt to undo what the run did, newest first. Each undo step is a
 * workflow step, so a later attempt (`attempt` > 0) replays the ones that
 * finished and runs the ones that failed again under new operation keys: a
 * failed operation replays its failure under its own key. An undo step that
 * fails stops the steps that depend on it; the attempt then throws
 * `RollbackIncomplete` naming what is left. The repository changes are
 * released, and the claims and a first install's settings removed, only once
 * everything before them is undone, so the job keeps what it needs to finish
 * later. An update's inserted settings go once its services are undone,
 * before the installed version is rendered again.
 */
async function rollbackInstall(
  ctx: JobContext,
  ledger: InstallLedger,
  workflow: ExtensionWorkflow,
  attempt: number,
): Promise<RollbackDone> {
  const { extensionId } = ledger;
  const firstInstall = !ledger.installedBefore;
  const selectionChanged =
    ledger.publishedRepositories.length > 0 || ledger.enabledServiceIds.length > 0;
  const restoresSelection =
    ledger.touchedServiceIds.length > 0 && ledger.selectedRootsBefore !== null && selectionChanged;
  const key = (namespace: string, identity: string) =>
    createDurableOpsKey(namespace, attempt === 0 ? identity : `${identity}:retry-${attempt}`);
  const recoveryNote = (repository: string) => `recovery note of service repository ${repository}`;
  // The roles this run may have created: the ones it recorded and every role
  // name it claimed fresh, since a provisioning that failed without a result
  // can have created some. A name claimed fresh is no other extension's role
  // and none this one kept; the agent reports one it never created as absent.
  const roles = [
    ...new Set([
      ...ledger.createdRoles,
      ...ledger.claimedNames
        .filter((claim) => claim.kind === "database-role")
        .map((claim) => claim.name),
    ]),
  ];
  // What is still to undo, in order.
  const remaining = [
    ...ledger.publishedIntegrations.map(({ integrationId }) => `integration ${integrationId}`),
    ...ledger.enabledServiceIds.map((id) => `container of ${id}`),
    ...(firstInstall && selectionChanged ? ["volumes and networks"] : []),
    ...ledger.publishedRepositories.map(({ repository }) => `service repository ${repository}`),
    ...(!firstInstall && ledger.stagedSettingKeys.length > 0 ? ["settings"] : []),
    ...roles.map((role) => `database role ${role}`),
    ...(ledger.installedBefore ? ["previous database role definitions"] : []),
    ...(restoresSelection ? ["service selection"] : []),
    ...(!firstInstall && selectionChanged ? ["volumes"] : []),
    ...ledger.publishedRepositories.map(({ repository }) => recoveryNote(repository)),
    ...(ledger.claimedNames.length > 0 ? ["name claims"] : []),
    ...(firstInstall && ledger.stagedSettingKeys.length > 0 ? ["settings"] : []),
  ];
  // A failure that later steps depend on stops them; one they do not depend
  // on only keeps the changes from being released.
  let blocked = false;
  let unfinished = false;
  const undo = async (
    name: string,
    labels: string[],
    effect: () => Promise<unknown>,
    options: { blocking: boolean } = { blocking: true },
  ): Promise<unknown> => {
    let recorded: unknown;
    try {
      recorded = await extensionStep(
        workflow,
        `rollback.undo:${name}`,
        {},
        async () => (await effect()) ?? null,
      );
    } catch (error) {
      if (isPending(error) || ctx.signal.aborted) throw error;
      if (options.blocking) blocked = true;
      unfinished = true;
      if (error instanceof RollbackConflict)
        for (const label of labels) {
          const index = remaining.indexOf(label);
          if (index !== -1) remaining[index] = error.leftBehind;
        }
      await ctx
        .log(`Rollback: could not undo ${labels.join(", ")}: ${failureMessage(error)}`, "stderr")
        .catch(() => {});
      return undefined;
    }
    for (const label of labels) {
      const index = remaining.indexOf(label);
      if (index !== -1) remaining.splice(index, 1);
    }
    return recorded;
  };
  const stopIfBlocked = () => {
    if (blocked) throw new RollbackIncomplete([...remaining]);
  };
  const stopIfUnfinished = () => {
    if (unfinished) throw new RollbackIncomplete([...remaining]);
  };
  // Every row this run inserted. A first install's generated values go with
  // the volumes it made. An update keeps a generated value of a key the
  // installed version does not declare, which that version never reads, so
  // its next attempt meets the same value; it removes the volumes it made too.
  const declaredBefore = firstInstall ? undefined : ledger.installedSettingKeys;
  const undoSettings = async () => {
    if (ledger.stagedSettingKeys.length > 0)
      await undo("settings", ["settings"], () =>
        extensionDatabaseStep(
          workflow,
          "rollback.settings",
          { keys: ledger.stagedSettingKeys },
          (tx) =>
            declaredBefore
              ? deleteExtensionSettings(tx, extensionId, ledger.stagedSettingKeys, {
                  keepGeneratedExcept: declaredBefore,
                })
              : deleteExtensionSettings(tx, extensionId, ledger.stagedSettingKeys),
        ),
      );
  };

  // Integrations first (cheap), then services. Newest first: the agent
  // restores each previous copy, or removes an integration this run added.
  for (const transaction of [...ledger.publishedIntegrations].reverse())
    await undo(
      `integration:${transaction.integrationId}`,
      [`integration ${transaction.integrationId}`],
      () =>
        settleIntegration(
          { ...transaction, outcome: "rollback" },
          {
            ctx,
            operationKey: key(
              "extension.integration.rollback",
              `${ctx.jobId}:${transaction.integrationId}:${transaction.transactionId}`,
            ),
          },
        ),
    );
  if (ledger.publishedIntegrations.length > 0) {
    // Always use the committed owner state here, including on a recovery retry.
    try {
      await reloadIntegrations();
    } catch {
      throw new RollbackIncomplete(["integration reload", ...remaining]);
    }
  }
  stopIfBlocked();

  for (const svc of ledger.enabledServiceIds)
    await undo(`container:${svc}`, [`container of ${svc}`], async () => {
      const removed = await dockerComposeAction(svc, "remove", {
        ctx,
        operationKey: key("extension.service.rollback", `${ctx.jobId}:${svc}`),
      });
      if (removed.exitCode !== 0) throw new Error(`Community runtime rollback failed for ${svc}`);
    });
  stopIfBlocked();

  // The volumes this run created go. Volumes that existed before it, such as
  // the data an uninstall kept or the installed version's, stay: only
  // labelled volumes missing from the record taken before the first mutation
  // go, and none when there is no record.
  let retainedVolumes: string[] = [];
  const removeVolumesThisRunMade = async () => {
    const before = ledger.volumesBefore ?? null;
    if (before === null)
      await ctx
        .log(
          "Rollback: the volumes that existed before this run are not recorded; every volume is kept",
          "stderr",
        )
        .catch(() => {});
    else
      await removeExtensionVolumes(extensionId, {
        ctx,
        operationKey: key("extension.volumes.rollback", ctx.jobId),
        keep: [...new Set([...before, ...retainedVolumes])],
      });
  };

  // A first install takes away the volumes and networks it created. Nothing
  // below depends on them, so a failure here does not stop the rest.
  if (firstInstall && selectionChanged)
    await undo(
      "volumes",
      ["volumes and networks"],
      async () => {
        await removeVolumesThisRunMade();
        const networks = await removeExtensionNetworks(extensionId, {
          ctx,
          operationKey: key("extension.networks.rollback", ctx.jobId),
        });
        if (networks.inUse.length > 0)
          await ctx
            .log(`Rollback: networks still in use: ${networks.inUse.join(", ")}`, "stderr")
            .catch(() => {});
      },
      { blocking: false },
    );

  // Newest first: the agent restores each previous checkout, or removes a
  // repository this run added, and keeps this run's recovery note.
  for (const transaction of [...ledger.publishedRepositories].reverse())
    await undo(
      `repository:${transaction.repository}`,
      [`service repository ${transaction.repository}`],
      () =>
        settleServiceRepository(
          { ...transaction, outcome: "rollback" },
          {
            ctx,
            operationKey: key(
              "extension.repository.rollback",
              `${ctx.jobId}:${transaction.repository}:${transaction.transactionId}`,
            ),
          },
        ),
    );
  // An update's rows go before the installed version is provisioned and
  // rendered again, so it starts with the configuration it had.
  if (!firstInstall) await undoSettings();
  stopIfBlocked();

  // Roles this run created go, before their claims are released, so a purge
  // finds any that stay; an update's previous roles get their previous
  // definition back from the restored repository records. The selection
  // below does not depend on either.
  if (roles.length > 0)
    await undo(
      "roles",
      roles.map((role) => `database role ${role}`),
      () =>
        removeExtensionDatabase(
          { extensionId, roles },
          { ctx, operationKey: key("extension.database.rollback", ctx.jobId) },
        ),
      { blocking: false },
    );
  if (ledger.installedBefore)
    await undo(
      "database.restore",
      ["previous database role definitions"],
      async () => {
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
            operationKey: key("extension.database.restore", ctx.jobId),
          });
      },
      { blocking: false },
    );

  // With the previous checkouts back, undo this run's change of the selection
  // and restore the runtimes. The agent keeps the recovery notes until that
  // succeeds.
  let leftStopped: string[] = [];
  if (restoresSelection && ledger.selectedRootsBefore) {
    const selectionUndo = (await undo("selection", ["service selection"], async () => {
      await initServiceRegistry({ strict: true });
      const restored = await selectionWithoutThisRun(ledger, getServiceRegistry());
      await applySelectionRoots(
        ctx,
        restored.roots,
        false,
        key("extension.selection.rollback", ctx.jobId),
        ctx.signal,
        restored.defaultSelection,
      );
      await renderAndPersistCompose({
        ctx,
        operationKey: key("extension.rollback.render", ctx.jobId),
        signal: ctx.signal,
      });
      // A service deselected since the run stays stopped: the agent refuses
      // to start a service the selection does not enable, and the
      // administrator's choice is not this rollback's to undo.
      await initServiceRegistry({ strict: true });
      const registry = getServiceRegistry();
      const deselected: string[] = [];
      for (const serviceId of ledger.previouslyEnabledServiceIds) {
        if (registry.get(serviceId)?.enabled !== true) {
          deselected.push(serviceId);
          await ctx
            .log(
              `Rollback: ${serviceId} is no longer selected, so it is left stopped instead of restarted`,
            )
            .catch(() => {});
          continue;
        }
        await serviceStart(serviceId, ctx, "extension-restore", attempt);
      }
      return { leftStopped: deselected };
    })) as Partial<RollbackDone> | null | undefined;
    leftStopped = selectionUndo?.leftStopped ?? [];
    // Keep each receipt independently, including when a later removal needs a retry.
    for (const serviceId of leftStopped) {
      const label = `container of ${serviceId}`;
      const volumes = remaining.indexOf("volumes");
      remaining.splice(volumes < 0 ? remaining.length : volumes, 0, label);
      const mounts = await undo(`deselected:${serviceId}`, [label], async () => {
        const removed = await dockerComposeAction(serviceId, "remove", {
          ctx,
          operationKey: key("extension.service.deselected", `${ctx.jobId}:${serviceId}`),
        });
        if (removed.exitCode !== 0) throw new Error(`Could not stop ${serviceId}`);
        return removed.retainedVolumes ?? [];
      });
      if (Array.isArray(mounts)) retainedVolumes = [...new Set([...retainedVolumes, ...mounts])];
    }
  }

  // An update's own volumes go once the installed version runs again, which
  // released them; that version's volumes stay. Nothing below depends on
  // them, so a failure here does not stop the rest. Until the selection is
  // restored the update's containers may still hold them: a later attempt.
  if (!firstInstall && selectionChanged && !blocked)
    await undo("update-volumes", ["volumes"], removeVolumesThisRunMade, { blocking: false });
  stopIfUnfinished();

  for (const transaction of [...ledger.publishedRepositories].reverse())
    await undo(`release:${transaction.repository}`, [recoveryNote(transaction.repository)], () =>
      settleServiceRepository(
        { ...transaction, outcome: "release" },
        {
          ctx,
          operationKey: key(
            "extension.repository.release",
            `${ctx.jobId}:${transaction.repository}:${transaction.transactionId}`,
          ),
        },
      ),
    );
  stopIfUnfinished();

  if (ledger.claimedNames.length > 0)
    await undo("claims", ["name claims"], () =>
      extensionDatabaseStep(workflow, "rollback.claims", { claims: ledger.claimedNames }, (tx) =>
        releaseNameClaims(tx, extensionId, ledger.claimedNames),
      ),
    );
  if (firstInstall) await undoSettings();
  stopIfUnfinished();
  return { leftStopped, retainedVolumes };
}

/** Whether an uninstall keeps the extension's data for a later reinstall or removes it. */
export type ExtensionDataChoice = "keep" | "remove";

/**
 * Remove an installed extension — uninstall exactly the components it placed,
 * then delete the parent record (which cascades the component links and the
 * advisory acknowledgements). With `data: "remove"` its volumes, database
 * roles, settings, stored configuration and name claims go last.
 */
export function removeExtension(
  ctx: JobContext,
  id: string,
  data: ExtensionDataChoice,
): Promise<{ id: string; removed: number; data: ExtensionDataChoice }> {
  return withExtensionChangeLock(async () => {
    // An uninstall publishes nothing: another extension's unfinished undo
    // works from the selection as it then is. One of this extension refuses,
    // and the agent refuses to remove a repository whose change is pending.
    if (!ctx.checkpointResult?._extensionWorkflow)
      await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });
    return removeExtensionNow(ctx, id, data);
  });
}

const EXTENSION_ATTENTION_KEYS = ["incompatible", "advisory", "withdrawn"] as const;

async function removeExtensionNow(
  ctx: JobContext,
  id: string,
  data: ExtensionDataChoice,
): Promise<{ id: string; removed: number; data: ExtensionDataChoice }> {
  const workflow = await openExtensionWorkflow(ctx, { id, data });
  const {
    removeServiceRepository,
    removeIntegration,
    dockerComposeAction,
    renderAndPersistCompose,
  } = extensionEffects(workflow, ctx);
  // Kept data must still answer for its owed erasures, which run only while
  // the extension's integrations load; nothing has been touched yet.
  await extensionStep(workflow, "remove.erasures", { id, data }, async () => {
    if (data !== "keep") return null;
    const pending = await extensionPendingErasures(id);
    if (pending > 0)
      throw new ExtensionPreflightError(
        `Extension "${id}" has ${pending} pending erasure request(s); enable it so they can run, or remove its data`,
      );
    return null;
  });
  const capabilitiesBefore = new Map(
    Object.entries(
      await extensionStep(workflow, "remove.capabilities", {}, async () =>
        Object.fromEntries(await capabilityEndpointSnapshot()),
      ),
    ),
  );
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
      name: ext.name as string,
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
  const incompatible = new Set(community.incompatible.map((service) => service.serviceId));
  const loaded = new Set(community.reportedServiceIds.filter((svc) => !incompatible.has(svc)));

  if (serviceIds.length > 0) {
    const selection = await extensionStep(workflow, "remove.selection.before", {}, async () => {
      const summary = await getServiceSelectionSummary(getServiceRegistry());
      return { selectedRoots: [...summary.selectedRoots], effectiveIds: [...summary.effectiveIds] };
    });
    const effective = new Set(selection.effectiveIds);
    // Tear down service containers while they're still in the compose file. A
    // deselected service, as all of a disabled extension's are, has no
    // container, and the agent refuses to remove one it does not run; one this
    // release cannot run has no selection, and the agent removes it by id.
    for (const svc of serviceIds) {
      if (!((loaded.has(svc) && effective.has(svc)) || incompatible.has(svc))) continue;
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
    // Drop the services from the selection, then remove the repos this extension owns.
    const remaining = selection.selectedRoots.filter((root) => !serviceIds.includes(root));
    if (remaining.length !== selection.selectedRoots.length) {
      try {
        await extensionStep(workflow, "selection.disable", serviceIds, () =>
          applySelectionRoots(
            ctx,
            remaining,
            true,
            createDurableOpsKey("extension.selection.disable", `${ctx.jobId}:${id}`),
            ctx.signal,
          ),
        );
      } catch (e) {
        await ctx.log(`Failed to disable services: ${(e as Error).message}`, "stderr");
        throw e;
      }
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
  // Nothing else clears what was raised for an extension that is gone.
  for (const kind of EXTENSION_ATTENTION_KEYS)
    await resolveAttention(`extension-${kind}:${id}`).catch((error) =>
      ctx
        .log(`The ${kind} notice could not be cleared: ${safeDiagnostic(error)}`, "stderr")
        .catch(() => {}),
    );
  // The containers are gone; what consumers read from them changes now,
  // whatever happens to the data below.
  await applyChangedCapabilityConsumers(ctx, capabilitiesBefore, snapshot.name);
  await ctx.setProgress(data === "remove" ? 95 : 100);
  await ctx.log(`Extension "${id}" removed (${components.length} component(s)).`);

  if (data === "remove") {
    await extensionStep(workflow, "remove.data", { id }, async () => {
      try {
        const { removed } = await removeExtensionData(ctx, id);
        await ctx.log(
          removed.length > 0
            ? `Removed data: ${removed.join(", ")}`
            : "No data was left to remove.",
        );
        return removed;
      } catch (error) {
        if (isPending(error)) throw error;
        // A new removal job would answer "not installed"; the retained data
        // is finished from where the administrator sees it.
        throw new Error(
          `${(error as Error).message}. The extension is uninstalled; remove its remaining data under Extensions, Installed.`,
        );
      }
    });
    await ctx.setProgress(100);
  }
  return { id, removed: components.length, data };
}

// Job handlers (wired in app.ts).

export async function handleExtensionInstallJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = normalizeExtensionInstallPayload(ctx.payload);
  let resumeLater = false;
  try {
    return await installExtension(ctx, {
      manifest: payload.manifest,
      sourceUrl: payload.sourceUrl,
      inlineCatalog: payload.inlineCatalog,
      sourceTrust: payload.sourceTrust,
      actorId: payload.actorId,
      confirmation: payload.confirmation,
      settings: payload.settings,
      backup: payload.backup,
    });
  } catch (error) {
    resumeLater = isPending(error) || ctx.signal.aborted;
    throw error;
  } finally {
    // Also on terminal failures: a daily check that ran while this job held
    // the extension skipped queuing a disable, so re-evaluate once this job
    // finishes (not when it yields to resume later).
    if (!resumeLater) {
      try {
        const { enforceRevocations } = await import("./extension-revocation-check");
        await enforceRevocations({
          only: payload.manifest.id,
          maxAgeMs: 0,
          exceptJobId: ctx.jobId,
        });
      } catch (error) {
        await ctx
          .log(
            `The revocation feed could not be checked for this extension: ${safeDiagnostic(error)}`,
            "stderr",
          )
          .catch(() => {});
      }
    }
  }
}

export async function handleExtensionRemoveJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const { id, data } = (ctx.payload ?? {}) as { id?: unknown; data?: unknown };
  if (typeof id !== "string" || !id) throw new Error("extension remove job is missing id");
  if (data !== "keep" && data !== "remove")
    throw new Error("extension remove job is missing the data choice");
  try {
    return await removeExtension(ctx, id, data);
  } catch (error) {
    if (!isPending(error) && !ctx.signal.aborted) {
      try {
        const { enforceRevocations } = await import("./extension-revocation-check");
        await enforceRevocations({ only: id, exceptJobId: ctx.jobId });
      } catch (refreshError) {
        await ctx.log(safeDiagnostic(refreshError), "stderr").catch(() => {});
      }
    }
    throw error;
  }
}
