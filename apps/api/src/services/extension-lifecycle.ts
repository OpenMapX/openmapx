/**
 * Jobs that change an installed extension's state without installing or
 * removing it. Each runs under the extension change lock as a journalled
 * extension workflow, like the install and remove jobs.
 */
import {
  ADVISORY_KEY_PATTERN,
  EXTENSION_DISABLED_REASONS,
  type ExtensionDisabledReason,
} from "@openmapx/core/api-contracts";
import type { services as coreServices } from "@openmapx/core/server";
import {
  HOST_PLATFORM_VERSIONS,
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { reloadIntegrations } from "../integration-host";
import { writeAuditLog } from "../utils/audit-log";
import { sanitizeExtensionOutputString } from "../utils/safe-log-fields";
import { getServiceSelectionSummary } from "./admin-cli";
import { JobObservationPending } from "./admin-job-failure";
import { JobOwnershipLost } from "./admin-job-state";
import { readServicesInspect } from "./agent-read-cache";
import { resolveAttention } from "./attention";
import {
  applyChangedCapabilityConsumers,
  capabilityEndpointSnapshot,
} from "./capability-consumers";
import { readCommunityServices } from "./community-repositories";
import { assertExtensionActivated } from "./extension-activation";
import { extensionRequirements } from "./extension-compatibility";
import { removeExtensionData } from "./extension-data-removal";
import { ExtensionPreflightError, REVOCATION_STORE_UNREADABLE_MESSAGE } from "./extension-errors";
import { waitForExtensionServicesHealthy } from "./extension-health-wait";
import {
  applySelectionRoots,
  extensionEffects,
  recoverBeforeExtensionChange,
  restoreAppliedSelectionFromJob,
} from "./extension-installer";
import { claimedExtensionIds } from "./extension-name-claims";
import { withExtensionChangeLock } from "./extension-recovery";
import { feedAdvisoryFor, readRevocations } from "./extension-revocations";
import {
  acknowledgeAdvisory,
  acknowledgedAdvisoryKeys,
  installedExtensionIds,
  installedExtensionRecord,
  setExtensionEnabled,
} from "./extension-state";
import {
  completedExtensionStep,
  extensionDatabaseStep,
  extensionStep,
  openExtensionWorkflow,
} from "./extension-workflow";
import type { JobContext } from "./job-runner";
import { ApiOpsError, createDurableOpsKey, OpsObservationPending } from "./ops-client";
import { servicePullFailure } from "./service-pull-failure";
import { getServiceRegistry, initServiceRegistry } from "./service-registry";

export interface ExtensionDisablePayload {
  id: string;
  actorId: string | null;
  reason: ExtensionDisabledReason;
  advisoryKey?: string;
  resumeOnly?: boolean;
}

/**
 * What an operation failure says an operator must do: the agent's own words
 * when it gave some (a container it cannot verify, say), otherwise the error.
 */
function operationFailure(service: string, error: unknown): Error {
  if (!(error instanceof ApiOpsError)) return error as Error;
  const said = (error.failureResult?.diagnostics?.tail ?? [])
    .map((entry) => sanitizeExtensionOutputString(entry.message))
    .filter((message) => message.length > 0);
  return said.length > 0
    ? new Error(`Removing the container of ${service} failed: ${said.join(" ")}`)
    : error;
}

/**
 * Disable an installed extension: its integrations are left out of every load
 * and its service containers are removed, while its data, settings and
 * repositories stay. It is safe to run again, which is how a disable that
 * stopped half way is finished.
 */
export function disableExtension(
  ctx: JobContext,
  payload: ExtensionDisablePayload,
): Promise<{ id: string; services: number; integrations: number; skipped?: true }> {
  return withExtensionChangeLock(() => disableExtensionNow(ctx, payload));
}

async function disableExtensionNow(
  ctx: JobContext,
  payload: ExtensionDisablePayload,
): Promise<{ id: string; services: number; integrations: number; skipped?: true }> {
  const { id } = payload;
  // A queued retry must not reverse an enable that won the change lock.
  if (payload.resumeOnly && (await installedExtensionRecord(id))?.enabled !== false)
    return { id, services: 0, integrations: 0, skipped: true };
  const workflow = await openExtensionWorkflow(ctx, payload);
  const { dockerComposeAction, renderAndPersistCompose } = extensionEffects(workflow, ctx);
  // Kept with the job, so a resumed run compares with what the consumers had
  // before this disable, not with what a first run already changed.
  const before = new Map(
    Object.entries(
      await extensionStep(workflow, "disable.capabilities", {}, async () =>
        Object.fromEntries(await capabilityEndpointSnapshot()),
      ),
    ),
  );
  const snapshot = await extensionStep(workflow, "disable.snapshot", { id }, async () => {
    const extension = await installedExtensionRecord(id);
    if (!extension) throw new Error(`Extension "${id}" is not installed`);
    if (extension.installationKind === "standalone")
      throw new Error(
        `"${id}" is a standalone integration, not an extension; remove it instead of disabling it`,
      );
    return { name: extension.name, components: extension.components };
  });
  const serviceIds = snapshot.components
    .filter((component) => component.kind === "service")
    .map((component) => component.componentId);
  const integrationIds = snapshot.components
    .filter((component) => component.kind === "integration")
    .map((component) => component.componentId);

  // Before anything asks the operations agent: commit disabled and reload
  // integrations immediately so the extension's in-process code stops serving
  // even when recovery, inspection, container removal or rendering fails below.
  await extensionDatabaseStep(workflow, "disable.state", { id }, async (tx) => {
    await setExtensionEnabled(tx, id, false);
    return null;
  });
  let integrationsReloaded = false;
  if (integrationIds.length > 0) {
    try {
      await reloadIntegrations();
      integrationsReloaded = true;
    } catch (error) {
      await ctx
        .log(`Reloading integrations after disabling failed: ${(error as Error).message}`, "stderr")
        .catch(() => {});
    }
  }
  await ctx.setProgress(10);

  // This job only removes containers and renders without them, which no other
  // extension's unfinished undo depends on: that undo works from the
  // selection as it then is. A pending undo of this extension still refuses.
  await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });

  if (serviceIds.length > 0) {
    const inventory = await extensionStep(workflow, "disable.services.before", {}, async () => {
      const community = await readCommunityServices({ signal: ctx.signal });
      const selection = await getServiceSelectionSummary(getServiceRegistry());
      const inspection = await readServicesInspect();
      if (!inspection.ok) throw new Error("Could not inspect extension service containers");
      return {
        loaded: community.services.map((service) => service.manifest.id),
        incompatible: community.incompatible.map((service) => service.serviceId),
        selectedRoots: [...selection.selectedRoots],
        effectiveIds: [...selection.effectiveIds],
        containers: inspection.result.services
          .filter((entry) => entry.containerId)
          .map((entry) => entry.serviceId),
      };
    });
    const loaded = new Set(inventory.loaded);
    const removable = new Set([...inventory.effectiveIds, ...inventory.containers]);
    const incompatible = new Set(inventory.incompatible);
    // Rollback can restore selection even if removing a container failed.
    // A service this release cannot run has no
    // selection; the agent removes its container by id. The container is
    // removed, not stopped: once the service leaves the compose file, a
    // stopped container would be an orphan that blocks removing its repository.
    for (const svc of serviceIds) {
      if (!((loaded.has(svc) && removable.has(svc)) || incompatible.has(svc))) continue;
      await ctx.log(`Removing service container ${svc}...`);
      let removed: { exitCode: number };
      try {
        removed = await dockerComposeAction(svc, "remove", {
          ctx,
          operationKey: createDurableOpsKey("extension.service.disable", `${ctx.jobId}:${svc}`),
          signal: ctx.signal,
        });
      } catch (error) {
        throw operationFailure(svc, error);
      }
      if (removed.exitCode !== 0) throw new Error(`Failed to remove the container of ${svc}`);
    }
    const remaining = inventory.selectedRoots.filter((root) => !serviceIds.includes(root));
    if (remaining.length !== inventory.selectedRoots.length) {
      await extensionStep(workflow, "disable.selection", remaining, () =>
        applySelectionRoots(
          ctx,
          remaining,
          true,
          createDurableOpsKey("extension.selection.disable", `${ctx.jobId}:${id}`),
          ctx.signal,
        ),
      );
    }
    // Always rendered: after an upgrade the roots no longer name a retired
    // service, but the applied generation, which the previous release
    // rendered, still does until this release renders.
    await initServiceRegistry({ strict: true });
    await renderAndPersistCompose({
      ctx,
      operationKey: createDurableOpsKey("extension.disable.render", `${ctx.jobId}:${id}`),
      signal: ctx.signal,
    });
  }
  await ctx.setProgress(80);

  // A failed reload fails the job; the disabled state already holds for the next start.
  if (integrationIds.length > 0 && (!integrationsReloaded || serviceIds.length > 0))
    await reloadIntegrations();

  await applyChangedCapabilityConsumers(ctx, before, snapshot.name);
  await ctx.setProgress(100);
  await ctx.log(`Extension "${id}" disabled.`);
  return { id, services: serviceIds.length, integrations: integrationIds.length };
}

function disablePayload(value: unknown): ExtensionDisablePayload {
  const payload = (value ?? {}) as Record<string, unknown>;
  if (typeof payload.id !== "string" || payload.id.length === 0)
    throw new Error("extension disable job is missing id");
  if (!EXTENSION_DISABLED_REASONS.includes(payload.reason as ExtensionDisabledReason))
    throw new Error("extension disable job has an unknown reason");
  return {
    id: payload.id,
    actorId: typeof payload.actorId === "string" ? payload.actorId : null,
    reason: payload.reason as ExtensionDisabledReason,
    ...(payload.resumeOnly === true ? { resumeOnly: true } : {}),
    ...(typeof payload.advisoryKey === "string" ? { advisoryKey: payload.advisoryKey } : {}),
  };
}

export async function handleExtensionDisableJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = disablePayload(ctx.payload);
  const result = await disableExtension(ctx, payload);
  // An administrator's disable is recorded by the route that queued it; one
  // the reconciliation or the revocation check started is recorded here.
  if (!result.skipped && payload.actorId === null)
    await writeAuditLog({
      actorId: null,
      action: "extension.disable",
      targetId: payload.id,
      details: {
        jobId: ctx.jobId,
        reason: payload.reason,
        ...(payload.advisoryKey ? { advisoryKey: payload.advisoryKey } : {}),
      },
    });
  return result;
}

export interface ExtensionEnablePayload {
  id: string;
  actorId: string;
  acknowledgedAdvisoryKey?: string;
}

/** Why this release cannot run the extension, in the words the job fails with. */
function incompatibilitySentence(extensionId: string, problem: Incompatibility): string {
  const current = HOST_PLATFORM_VERSIONS[problem.reason];
  if (problem.kind === "extension")
    return problem.required === ""
      ? `Extension "${extensionId}" is not accepted by this release`
      : `Extension "${extensionId}" needs ${problem.reason} ${problem.required}; this release provides ${current}`;
  return problem.required === ""
    ? `Extension "${extensionId}": ${problem.kind} ${problem.id} is not accepted by this release`
    : `Extension "${extensionId}": ${problem.kind} ${problem.id} needs ${problem.reason} ${problem.required}; this release provides ${current}`;
}

/**
 * Enable a disabled extension: its required services are selected, started and
 * waited for, and its integrations load again. Enabling grants nothing: the
 * services run with what the administrator approved at install. When a service
 * cannot be started or does not become healthy, or the integrations cannot be
 * reloaded, the containers this job started are removed and the extension is
 * disabled again, so its recorded state matches what runs. An extension that is
 * already enabled is left as it is.
 */
export function enableExtension(
  ctx: JobContext,
  payload: ExtensionEnablePayload,
): Promise<{ id: string; services: number; integrations: number }> {
  return withExtensionChangeLock(() => enableExtensionNow(ctx, payload));
}

async function enableExtensionNow(
  ctx: JobContext,
  payload: ExtensionEnablePayload,
): Promise<{ id: string; services: number; integrations: number }> {
  const { id, acknowledgedAdvisoryKey } = payload;
  const workflow = await openExtensionWorkflow(ctx, payload);
  const { dockerComposeAction, renderAndPersistCompose, serviceStart } = extensionEffects(
    workflow,
    ctx,
  );
  // First, and kept with the job: whether the extension was already enabled
  // when this job began. A resumed run reads this answer, not the state its
  // own first run wrote.
  const snapshot = await extensionStep(workflow, "enable.snapshot", { id }, async () => {
    const extension = await installedExtensionRecord(id);
    if (!extension) throw new Error(`Extension "${id}" is not installed`);
    if (extension.installationKind === "standalone")
      throw new Error(
        `"${id}" is a standalone integration, not an extension; it has no state to enable`,
      );
    const declared =
      (extension.manifest as Partial<coreServices.ExtensionManifest> | null)?.services ?? [];
    const optional = new Set(
      declared.filter((service) => service.optional === true).map((service) => service.service),
    );
    return {
      name: extension.name,
      alreadyEnabled: extension.enabled,
      components: extension.components,
      requiredServiceIds: extension.components
        .filter((component) => component.kind === "service" && !optional.has(component.componentId))
        .map((component) => component.componentId),
    };
  });
  // A second enable queued behind the first, or one queued before an update
  // that left the extension enabled, finds it running. Starting its services
  // again and undoing on a momentary health failure would tear it down.
  if (snapshot.alreadyEnabled) {
    await ctx.log(`Extension "${id}" is already enabled.`);
    return { id, services: 0, integrations: 0 };
  }
  const integrationIds = snapshot.components
    .filter((component) => component.kind === "integration")
    .map((component) => component.componentId);
  const serviceIds = snapshot.requiredServiceIds;
  const thisRun: { started: string[]; selectionBefore: SelectionBefore | null } = {
    started: [],
    selectionBefore: null,
  };
  const undo = () =>
    revertEnable(ctx, workflow, id, thisRun, serviceIds, integrationIds, {
      dockerComposeAction,
      renderAndPersistCompose,
    });

  // An undo that began before the job stopped is finished, never run forward.
  const intent = completedExtensionStep<{ message: string }>(workflow, "enable.revert.intent");
  if (intent) {
    await undo();
    throw new Error(intent.message);
  }

  const before = new Map(
    Object.entries(
      await extensionStep(workflow, "enable.capabilities", {}, async () =>
        Object.fromEntries(await capabilityEndpointSnapshot()),
      ),
    ),
  );
  // Before anything is changed: an unfinished change of this extension refuses
  // the job, while another extension's unfinished undo works from the selection
  // as it then is and keeps what this job adds. A resumed job that has already
  // written the enabled state asks again inside the undo path below, so a
  // refusal then leaves the extension disabled.
  const resumedEnabled = completedExtensionStep(workflow, "enable.state") !== undefined;
  if (!resumedEnabled) await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });

  // A disabled extension this release cannot run can only be updated or
  // removed. One a current critical advisory of the feed covers is enabled
  // only with an acknowledgement of that very advisory, stored or given now;
  // a withdrawal alone does not stop an enable.
  await extensionStep(workflow, "enable.compatibility", { id }, async () => {
    const [problem] = incompatibleRequirements(await extensionRequirements(id));
    if (problem) throw new ExtensionPreflightError(incompatibilitySentence(id, problem));
    const record = await installedExtensionRecord(id);
    const { document, unverified } = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
    if (unverified)
      throw new ExtensionPreflightError(
        REVOCATION_STORE_UNREADABLE_MESSAGE,
        "EXTENSION_REVOCATION_UNVERIFIED",
      );
    const advisory = feedAdvisoryFor(document, id, record?.installedVersion);
    if (
      advisory &&
      advisory.key !== acknowledgedAdvisoryKey &&
      !(await acknowledgedAdvisoryKeys(id)).has(advisory.key)
    )
      throw new ExtensionPreflightError(
        `Extension "${id}" is under a security advisory (${advisory.reason}); acknowledge advisory ${advisory.key} to enable it`,
      );
    return null;
  });

  await extensionDatabaseStep(
    workflow,
    "enable.state",
    { id, acknowledgedAdvisoryKey: acknowledgedAdvisoryKey ?? null },
    async (tx) => {
      await setExtensionEnabled(tx, id, true);
      if (acknowledgedAdvisoryKey) await acknowledgeAdvisory(tx, id, acknowledgedAdvisoryKey);
      return null;
    },
  );
  await ctx.setProgress(10);

  try {
    if (resumedEnabled) await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });
    if (serviceIds.length > 0) {
      const summary = await extensionStep(
        workflow,
        "enable.selection.before",
        {},
        async (): Promise<SelectionBefore> => {
          const selection = await getServiceSelectionSummary(getServiceRegistry());
          return {
            roots: [...selection.selectedRoots],
            wasDefault: selection.source === "default",
          };
        },
      );
      thisRun.selectionBefore = summary;
      const added = serviceIds.filter((svc) => !summary.roots.includes(svc));
      const selectionEnableKey = createDurableOpsKey(
        "extension.selection.enable",
        `${ctx.jobId}:${id}`,
      );
      if (added.length > 0)
        await extensionStep(workflow, "enable.selection", [...summary.roots, ...added], () =>
          applySelectionRoots(
            ctx,
            [...summary.roots, ...added],
            false,
            selectionEnableKey,
            ctx.signal,
          ),
        );
      await initServiceRegistry({ strict: true });
      const renderOperationKey = createDurableOpsKey(
        "extension.enable.render",
        `${ctx.jobId}:${id}`,
      );
      const rendered = await renderAndPersistCompose({
        ctx,
        operationKey: renderOperationKey,
        signal: ctx.signal,
      });
      restoreAppliedSelectionFromJob(ctx, [renderOperationKey, selectionEnableKey], serviceIds);
      for (const svc of serviceIds) {
        // As at install: pull every service against this rendered revision
        // before starting any, since starting publishes a new generation.
        const pulled = await dockerComposeAction(svc, "pull", {
          expectedConfigurationRevisionId: rendered.revisionId,
          ctx,
          operationKey: createDurableOpsKey("extension.service.pull", `${ctx.jobId}:${id}:${svc}`),
          signal: ctx.signal,
        }).catch((error: unknown) => {
          throw servicePullFailure(error);
        });
        if (pulled.exitCode !== 0) throw new Error(`Failed to pull community service image ${svc}`);
      }
      for (const svc of serviceIds) {
        // Kept with the job, so an undo after a restart knows what to remove
        // before the forward path has replayed this far.
        await extensionStep(workflow, startedStep(svc), svc, async () => null);
        thisRun.started.push(svc);
        await serviceStart(svc, ctx);
      }
      await extensionStep(workflow, "enable.health.wait", serviceIds, async () => {
        await waitForExtensionServicesHealthy(
          serviceIds.map((svc) => ({
            id: svc,
            hasHealthcheck: getServiceRegistry().get(svc)?.manifest.container.healthcheck != null,
          })),
          { signal: ctx.signal },
        );
        return null;
      });
    }
    await ctx.setProgress(80);
    // Erasures requested while the extension was disabled run when its
    // integrations load.
    if (integrationIds.length > 0) {
      await reloadIntegrations();
      await assertExtensionActivated(ctx, integrationIds);
    }
  } catch (error) {
    // An operation whose outcome the agent has not settled yet is resumed with
    // the job, not undone.
    if (
      ctx.signal.aborted ||
      error instanceof JobObservationPending ||
      error instanceof OpsObservationPending ||
      error instanceof JobOwnershipLost
    )
      throw error;
    const message = (error as Error).message;
    await extensionStep(workflow, "enable.revert.intent", {}, async () => ({ message }));
    await undo();
    throw error;
  }

  await applyChangedCapabilityConsumers(ctx, before, snapshot.name);
  // The job only gets here when this release can run the extension, so the
  // notice that it could not is over. The enabled state is committed already.
  await resolveAttention(`extension-incompatible:${id}`).catch((error) =>
    ctx
      .log(`The incompatibility notice could not be cleared: ${(error as Error).message}`, "stderr")
      .catch(() => {}),
  );
  await ctx.setProgress(100);
  await ctx.log(`Extension "${id}" enabled.`);
  return { id, services: serviceIds.length, integrations: integrationIds.length };
}

interface SelectionBefore {
  roots: string[];
  wasDefault: boolean;
}

const startedStep = (svc: string) => `enable.started:${svc}`;

/**
 * Undo a failed enable: remove the containers this job started, give the
 * selection back and render. Those are logged and swallowed when they fail, so
 * the job reports the failure that stopped it; the disabled state written next
 * is what counts, and its failure fails the job. Then the integrations are
 * reloaded, so those loaded while the extension was enabled stop serving. An
 * acknowledgement the administrator gave stays. What to undo is read from the
 * job's journal as well as from this run, because a resumed job may undo
 * before its forward path has replayed.
 */
async function revertEnable(
  ctx: JobContext,
  workflow: Awaited<ReturnType<typeof openExtensionWorkflow>>,
  id: string,
  thisRun: { started: readonly string[]; selectionBefore: SelectionBefore | null },
  serviceIds: readonly string[],
  integrationIds: readonly string[],
  effects: Pick<
    ReturnType<typeof extensionEffects>,
    "dockerComposeAction" | "renderAndPersistCompose"
  >,
): Promise<void> {
  const started = serviceIds.filter(
    (svc) =>
      thisRun.started.includes(svc) ||
      completedExtensionStep(workflow, startedStep(svc)) !== undefined,
  );
  const selectionBefore =
    thisRun.selectionBefore ??
    completedExtensionStep<SelectionBefore>(workflow, "enable.selection.before") ??
    null;
  const attempt = async (what: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      await ctx
        .log(`Undoing the enable could not ${what}: ${(error as Error).message}`, "stderr")
        .catch(() => {});
    }
  };
  for (const svc of started)
    await attempt(`remove the container of ${svc}`, async () => {
      const removed = await effects.dockerComposeAction(svc, "remove", {
        ctx,
        operationKey: createDurableOpsKey("extension.service.enable-revert", `${ctx.jobId}:${svc}`),
        signal: ctx.signal,
      });
      if (removed.exitCode !== 0)
        throw new Error(`the agent answered exit code ${removed.exitCode}`);
    });
  if (selectionBefore && serviceIds.some((svc) => !selectionBefore.roots.includes(svc))) {
    const { roots, wasDefault } = selectionBefore;
    await attempt("give the service selection back", () =>
      extensionStep(workflow, "enable.selection.revert", roots, () =>
        applySelectionRoots(
          ctx,
          roots,
          true,
          createDurableOpsKey("extension.selection.enable-revert", `${ctx.jobId}:${id}`),
          ctx.signal,
          wasDefault,
        ),
      ),
    );
  }
  if (serviceIds.length > 0)
    await attempt("render the services without the extension", async () => {
      await initServiceRegistry({ strict: true });
      await effects.renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.enable.revert-render", `${ctx.jobId}:${id}`),
        signal: ctx.signal,
      });
    });
  await extensionDatabaseStep(workflow, "enable.revert", { id }, async (tx) => {
    await setExtensionEnabled(tx, id, false);
    return null;
  });
  // The disabled state already holds for the next start; a failed reload
  // leaves the integrations to it.
  if (integrationIds.length > 0)
    await attempt("reload the integrations without the extension", () => reloadIntegrations());
}

function isResumeLater(ctx: JobContext, error: unknown): boolean {
  return (
    ctx.signal.aborted ||
    error instanceof JobObservationPending ||
    error instanceof OpsObservationPending ||
    error instanceof JobOwnershipLost
  );
}

function enablePayload(value: unknown): ExtensionEnablePayload {
  const payload = (value ?? {}) as Record<string, unknown>;
  if (typeof payload.id !== "string" || payload.id.length === 0)
    throw new Error("extension enable job is missing id");
  if (typeof payload.actorId !== "string" || payload.actorId.length === 0)
    throw new Error("extension enable job is missing its actor");
  if (
    payload.acknowledgedAdvisoryKey !== undefined &&
    (typeof payload.acknowledgedAdvisoryKey !== "string" ||
      !ADVISORY_KEY_PATTERN.test(payload.acknowledgedAdvisoryKey))
  )
    throw new Error("extension enable job has a malformed advisory acknowledgement");
  return {
    id: payload.id,
    actorId: payload.actorId,
    ...(typeof payload.acknowledgedAdvisoryKey === "string"
      ? { acknowledgedAdvisoryKey: payload.acknowledgedAdvisoryKey }
      : {}),
  };
}

export async function handleExtensionEnableJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = enablePayload(ctx.payload);
  let resumeLater = false;
  try {
    return await enableExtension(ctx, payload);
  } catch (error) {
    resumeLater = isResumeLater(ctx, error);
    throw error;
  } finally {
    // Also on terminal failures: a daily check that ran while this job held
    // the extension skipped queuing a disable, so re-evaluate once this job
    // finishes (not when it yields to resume later).
    if (!resumeLater) {
      try {
        const { enforceRevocations } = await import("./extension-revocation-check");
        await enforceRevocations({ only: payload.id, exceptJobId: ctx.jobId });
      } catch (error) {
        await ctx
          .log(
            `The advisory notice could not be brought up to date: ${(error as Error).message}`,
            "stderr",
          )
          .catch(() => {});
      }
    }
  }
}

/** Extension ids that still own data and are not installed: claimed ids without an `installed_extension` row. */
export async function retainedExtensionIds(): Promise<string[]> {
  const [claimed, installed] = await Promise.all([claimedExtensionIds(), installedExtensionIds()]);
  const present = new Set(installed);
  return claimed.filter((id) => !present.has(id));
}

/**
 * Remove the data an uninstall kept: volumes, database roles, settings, stored
 * configuration, owed erasures and name claims. A refusal (a busy database, a
 * volume in use, objects in a kept previous database) leaves what is not yet
 * removed in place with the operator's instruction; each purge is a new job,
 * so a later one asks the agent again instead of reading this job's answer.
 */
export function purgeExtension(
  ctx: JobContext,
  payload: { id: string; actorId: string },
): Promise<{ id: string; removed: string[] }> {
  return withExtensionChangeLock(async () => {
    const { id } = payload;
    await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });
    const workflow = await openExtensionWorkflow(ctx, payload);
    const removed = await extensionStep(workflow, "purge.data", { id }, async () => {
      if (await installedExtensionRecord(id))
        throw new ExtensionPreflightError(
          `Extension "${id}" is installed; uninstall it with its data instead`,
        );
      return (await removeExtensionData(ctx, id)).removed;
    });
    await ctx.log(
      removed.length > 0 ? `Removed data: ${removed.join(", ")}` : "No data was left to remove.",
    );
    return { id, removed };
  });
}

export async function handleExtensionPurgeJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const payload = (ctx.payload ?? {}) as Record<string, unknown>;
  if (typeof payload.id !== "string" || payload.id.length === 0)
    throw new Error("extension purge job is missing id");
  return purgeExtension(ctx, {
    id: payload.id,
    actorId: typeof payload.actorId === "string" ? payload.actorId : "",
  });
}
