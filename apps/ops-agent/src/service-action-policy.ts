import type { OpsOperationKind, ServiceAction, ServiceActionDecision } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { OwnedServiceSnapshot } from "./owned-services";

const { CONTROL_PLANE_SERVICE_IDS, CORE_RESTART_SERVICE_IDS, CORE_SERVICE_ID } = coreServices;

export interface ServiceAuthority {
  revisionId: string;
  enabledServiceIds: ReadonlySet<string>;
  services: readonly {
    serviceId: string;
    isBuiltIn: boolean;
    buildable: boolean;
    creationDependencies?: readonly string[];
  }[];
  /** Services of recorded community repositories this release cannot run. */
  retiredServiceIds?: ReadonlySet<string>;
}

/**
 * Whether `kind` may act on `serviceId` as a service this release cannot run.
 * It has no manifest here, so only the removal of its container is allowed;
 * removal also stops it, and nothing stops a retired service on its own.
 */
export function decideRetiredServiceOperation(
  authority: Pick<ServiceAuthority, "retiredServiceIds">,
  serviceId: string,
  kind: OpsOperationKind,
): boolean {
  return authority.retiredServiceIds?.has(serviceId) === true && kind === "service.remove";
}

const controlPlane = new Set<string>(CONTROL_PLANE_SERVICE_IDS);
const coreRestart = new Set<string>(CORE_RESTART_SERVICE_IDS);
const dependencies = new Set<string>([CORE_SERVICE_ID.postgis, CORE_SERVICE_ID.redis]);

/**
 * Whether no ordinary action of the agent may start or replace `serviceId`:
 * the control plane runs the management itself, and the database and cache
 * are left to the host. A configuration change replaces them through the
 * self-update handoff instead.
 */
export function refusesServiceCreation(serviceId: string): boolean {
  return controlPlane.has(serviceId) || dependencies.has(serviceId);
}

/** With no container, callers scope services to the single target being decided. */
export function decideServiceAction(
  authority: ServiceAuthority,
  snapshot: OwnedServiceSnapshot | undefined,
  action: ServiceAction,
): ServiceActionDecision {
  const service = snapshot
    ? authority.services.find((entry) => entry.serviceId === snapshot.serviceId)
    : authority.services.length === 1
      ? authority.services[0]
      : undefined;
  const denied = (
    reason: NonNullable<ServiceActionDecision["reason"]>,
    execution: ServiceActionDecision["execution"] = "direct",
    workflow: ServiceActionDecision["workflow"] = null,
  ): ServiceActionDecision => ({ available: false, execution, reason, workflow });
  if (!service) return denied("not_owned");
  // Updating a service, data-manager included, is the host operator's
  // `openmapx services update` or release update; the agent runs none.
  if (action === "update") return denied("host_only", "host");
  if (action === "logs")
    return snapshot
      ? { available: true, execution: "direct", reason: null, workflow: null }
      : denied("not_owned");
  if (action === "pull") {
    if (!authority.enabledServiceIds.has(service.serviceId)) return denied("disabled");
    // The control plane's, the database's, the cache's and data-manager's
    // images are fetched on the host (`openmapx compose pull`).
    return controlPlane.has(service.serviceId) ||
      dependencies.has(service.serviceId) ||
      service.serviceId === "data-manager"
      ? denied("host_only", "host")
      : { available: true, execution: "direct", reason: null, workflow: null };
  }
  if (controlPlane.has(service.serviceId)) {
    if (action === "restart" && coreRestart.has(service.serviceId)) {
      if (!service.isBuiltIn || !authority.enabledServiceIds.has(service.serviceId))
        return denied("disabled", "workflow", "core-restart");
      if (!snapshot) return denied("not_owned", "workflow", "core-restart");
      if (!["running", "restarting", "paused"].includes(snapshot.state))
        return denied("not_running", "workflow", "core-restart");
      return { available: true, execution: "workflow", reason: null, workflow: "core-restart" };
    }
    return denied("control_plane");
  }
  if (dependencies.has(service.serviceId)) return denied("host_only", "host");
  if (action !== "stop" && !authority.enabledServiceIds.has(service.serviceId))
    return denied("disabled");
  if (service.serviceId === "data-manager" && action === "apply")
    return { available: true, execution: "workflow", reason: null, workflow: "coordinator-apply" };
  if (
    ["start", "apply"].includes(action) &&
    service.serviceId !== "data-manager" &&
    service.creationDependencies?.includes("data-manager")
  )
    return denied("unavailable");
  if (action === "build" && (!service.isBuiltIn || !service.buildable))
    return denied("not_buildable");
  if (action === "stop" || action === "restart") {
    if (!snapshot) return denied("not_owned");
    if (!["running", "restarting", "paused"].includes(snapshot.state)) return denied("not_running");
  }
  return { available: true, execution: "direct", reason: null, workflow: null };
}
