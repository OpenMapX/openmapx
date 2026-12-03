/**
 * Jobs that change an installed extension's state without installing or
 * removing it. Each runs under the extension change lock as a journalled
 * extension workflow, like the install and remove jobs.
 */
import { reloadIntegrations } from "../integration-host";
import { sanitizeExtensionOutputString } from "../utils/safe-log-fields";
import { getServiceSelectionSummary } from "./admin-cli";
import {
  applyChangedCapabilityConsumers,
  capabilityEndpointSnapshot,
} from "./capability-consumers";
import { readCommunityServices } from "./community-repositories";
import {
  applySelectionRoots,
  extensionEffects,
  recoverBeforeExtensionChange,
} from "./extension-installer";
import { withExtensionChangeLock } from "./extension-recovery";
import { installedExtensionRecord, setExtensionEnabled } from "./extension-state";
import { extensionDatabaseStep, extensionStep, openExtensionWorkflow } from "./extension-workflow";
import type { JobContext } from "./job-runner";
import { ApiOpsError, createDurableOpsKey } from "./ops-client";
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
