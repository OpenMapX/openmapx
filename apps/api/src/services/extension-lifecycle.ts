/**
 * Jobs that change an installed extension's state without installing or
 * removing it. Each runs under the extension change lock as a journalled
 * extension workflow, like the install and remove jobs.
 */
import type { services as coreServices } from "@openmapx/core/server";
import {
  HOST_PLATFORM_VERSIONS,
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { reloadIntegrations } from "../integration-host";
import { sanitizeExtensionOutputString } from "../utils/safe-log-fields";
import { getServiceSelectionSummary } from "./admin-cli";
import { JobObservationPending } from "./admin-job-failure";
import { JobOwnershipLost } from "./admin-job-state";
import {
  applyChangedCapabilityConsumers,
  capabilityEndpointSnapshot,
} from "./capability-consumers";
import { readCommunityServices } from "./community-repositories";
import { extensionRequirements } from "./extension-compatibility";
import { removeExtensionData } from "./extension-data-removal";
import { ExtensionPreflightError } from "./extension-errors";
import { waitForExtensionServicesHealthy } from "./extension-health-wait";
import {
  applySelectionRoots,
  extensionEffects,
  recoverBeforeExtensionChange,
} from "./extension-installer";
import { claimedExtensionIds } from "./extension-name-claims";
import { withExtensionChangeLock } from "./extension-recovery";
import {
  acknowledgeAdvisory,
  installedExtensionIds,
  installedExtensionRecord,
  setExtensionEnabled,
} from "./extension-state";
import { extensionDatabaseStep, extensionStep, openExtensionWorkflow } from "./extension-workflow";
import type { JobContext } from "./job-runner";
import { ApiOpsError, createDurableOpsKey, OpsObservationPending } from "./ops-client";
import { getServiceRegistry, initServiceRegistry } from "./service-registry";

export type ExtensionDisableReason = "admin" | "advisory" | "incompatible";
export interface ExtensionDisablePayload {
  id: string;
  actorId: string | null;
  reason: ExtensionDisableReason;
  advisoryKey?: string;
}
const DISABLE_REASONS: readonly ExtensionDisableReason[] = ["admin", "advisory", "incompatible"];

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
): Promise<{ id: string; services: number; integrations: number }> {
  return withExtensionChangeLock(() => disableExtensionNow(ctx, payload));
}

async function disableExtensionNow(
  ctx: JobContext,
  payload: ExtensionDisablePayload,
): Promise<{ id: string; services: number; integrations: number }> {
  const { id } = payload;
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

  // Before anything asks the operations agent: from here on the loader leaves
  // the extension's integrations out at every reload and start, whatever
  // happens to the steps below, an unreachable agent included.
  await extensionDatabaseStep(workflow, "disable.state", { id }, async (tx) => {
    await setExtensionEnabled(tx, id, false);
    return null;
  });
  await ctx.setProgress(10);

  // This job only removes containers and renders without them, which no other
  // extension's unfinished undo depends on: that undo works from the
  // selection as it then is. A pending undo of this extension still refuses.
  await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });

  if (serviceIds.length > 0) {
    const inventory = await extensionStep(workflow, "disable.services.before", {}, async () => {
      const community = await readCommunityServices({ signal: ctx.signal });
      const selection = await getServiceSelectionSummary(getServiceRegistry());
      return {
        loaded: community.services.map((service) => service.manifest.id),
        incompatible: community.incompatible.map((service) => service.serviceId),
        selectedRoots: [...selection.selectedRoots],
        effectiveIds: [...selection.effectiveIds],
      };
    });
    const loaded = new Set(inventory.loaded);
    const effective = new Set(inventory.effectiveIds);
    const incompatible = new Set(inventory.incompatible);
    // A deselected service has no container, and the agent refuses to remove
    // one it does not run. A service this release cannot run has no
    // selection; the agent removes its container by id. The container is
    // removed, not stopped: once the service leaves the compose file, a
    // stopped container would be an orphan that blocks removing its repository.
    for (const svc of serviceIds) {
      if (!((loaded.has(svc) && effective.has(svc)) || incompatible.has(svc))) continue;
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
  if (integrationIds.length > 0) await reloadIntegrations();

  await applyChangedCapabilityConsumers(ctx, before, snapshot.name);
  await ctx.setProgress(100);
  await ctx.log(`Extension "${id}" disabled.`);
  return { id, services: serviceIds.length, integrations: integrationIds.length };
}

function disablePayload(value: unknown): ExtensionDisablePayload {
  const payload = (value ?? {}) as Record<string, unknown>;
  if (typeof payload.id !== "string" || payload.id.length === 0)
    throw new Error("extension disable job is missing id");
  if (!DISABLE_REASONS.includes(payload.reason as ExtensionDisableReason))
    throw new Error("extension disable job has an unknown reason");
  return {
    id: payload.id,
    actorId: typeof payload.actorId === "string" ? payload.actorId : null,
    reason: payload.reason as ExtensionDisableReason,
    ...(typeof payload.advisoryKey === "string" ? { advisoryKey: payload.advisoryKey } : {}),
  };
}

export async function handleExtensionDisableJob(ctx: JobContext): Promise<Record<string, unknown>> {
  return disableExtension(ctx, disablePayload(ctx.payload));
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
 * reloaded, the containers this run started are removed and the extension is
 * disabled again, so its recorded state matches what runs.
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
  const before = new Map(
    Object.entries(
      await extensionStep(workflow, "enable.capabilities", {}, async () =>
        Object.fromEntries(await capabilityEndpointSnapshot()),
      ),
    ),
  );
  // Before anything is read or changed: an unfinished change of this extension
  // refuses the job, while another extension's unfinished undo works from the
  // selection as it then is and keeps what this job adds.
  await recoverBeforeExtensionChange(ctx, { proceedPastOtherExtension: id });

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
      components: extension.components,
      requiredServiceIds: extension.components
        .filter((component) => component.kind === "service" && !optional.has(component.componentId))
        .map((component) => component.componentId),
    };
  });
  const integrationIds = snapshot.components
    .filter((component) => component.kind === "integration")
    .map((component) => component.componentId);
  const serviceIds = snapshot.requiredServiceIds;

  // A disabled extension this release cannot run can only be updated or removed.
  await extensionStep(workflow, "enable.compatibility", { id }, async () => {
    const [problem] = incompatibleRequirements(await extensionRequirements(id));
    if (problem) throw new ExtensionPreflightError(incompatibilitySentence(id, problem));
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

  let selectionBefore: { roots: string[]; wasDefault: boolean; changed: boolean } | null = null;
  const started: string[] = [];
  try {
    if (serviceIds.length > 0) {
      const summary = await extensionStep(workflow, "enable.selection.before", {}, async () => {
        const selection = await getServiceSelectionSummary(getServiceRegistry());
        return { roots: [...selection.selectedRoots], wasDefault: selection.source === "default" };
      });
      const added = serviceIds.filter((svc) => !summary.roots.includes(svc));
      selectionBefore = { ...summary, changed: added.length > 0 };
      if (added.length > 0)
        await extensionStep(workflow, "enable.selection", [...summary.roots, ...added], () =>
          applySelectionRoots(
            ctx,
            [...summary.roots, ...added],
            false,
            createDurableOpsKey("extension.selection.enable", `${ctx.jobId}:${id}`),
            ctx.signal,
          ),
        );
      await initServiceRegistry({ strict: true });
      const rendered = await renderAndPersistCompose({
        ctx,
        operationKey: createDurableOpsKey("extension.enable.render", `${ctx.jobId}:${id}`),
        signal: ctx.signal,
      });
      for (const svc of serviceIds) {
        // As at install: starting a cached image would run an artifact this
        // release never acquired for the recorded version.
        const pulled = await dockerComposeAction(svc, "pull", {
          expectedConfigurationRevisionId: rendered.revisionId,
          ctx,
          operationKey: createDurableOpsKey("extension.service.pull", `${ctx.jobId}:${id}:${svc}`),
          signal: ctx.signal,
        });
        if (pulled.exitCode !== 0) throw new Error(`Failed to pull community service image ${svc}`);
        started.push(svc);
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
    if (integrationIds.length > 0) await reloadIntegrations();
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
    await revertEnable(ctx, workflow, id, started, selectionBefore, serviceIds.length > 0, {
      dockerComposeAction,
      renderAndPersistCompose,
    });
    throw error;
  }

  await applyChangedCapabilityConsumers(ctx, before, snapshot.name);
  await ctx.setProgress(100);
  await ctx.log(`Extension "${id}" enabled.`);
  return { id, services: serviceIds.length, integrations: integrationIds.length };
}

/**
 * Undo a failed enable: remove the containers this run started, give the
 * selection back and render. Those are logged and swallowed when they fail, so
 * the job reports the failure that stopped it; the disabled state written last
 * is what counts, and its failure fails the job. An acknowledgement the
 * administrator gave stays.
 */
async function revertEnable(
  ctx: JobContext,
  workflow: Awaited<ReturnType<typeof openExtensionWorkflow>>,
  id: string,
  started: readonly string[],
  selectionBefore: { roots: string[]; wasDefault: boolean; changed: boolean } | null,
  hasServices: boolean,
  effects: Pick<
    ReturnType<typeof extensionEffects>,
    "dockerComposeAction" | "renderAndPersistCompose"
  >,
): Promise<void> {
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
  if (selectionBefore?.changed) {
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
  if (hasServices)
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
}

const ADVISORY_KEY = /^[a-f0-9]{64}$/;

function enablePayload(value: unknown): ExtensionEnablePayload {
  const payload = (value ?? {}) as Record<string, unknown>;
  if (typeof payload.id !== "string" || payload.id.length === 0)
    throw new Error("extension enable job is missing id");
  if (typeof payload.actorId !== "string" || payload.actorId.length === 0)
    throw new Error("extension enable job is missing its actor");
  if (
    payload.acknowledgedAdvisoryKey !== undefined &&
    (typeof payload.acknowledgedAdvisoryKey !== "string" ||
      !ADVISORY_KEY.test(payload.acknowledgedAdvisoryKey))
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
  return enableExtension(ctx, enablePayload(ctx.payload));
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
