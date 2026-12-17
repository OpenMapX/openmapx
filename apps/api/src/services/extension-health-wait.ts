import { services } from "@openmapx/core/server";
import { inspectServiceStates } from "../utils/stack-status";
import { ApiOpsError } from "./ops-client";

/** Why a read failed, in words that cannot carry a value from the error. */
function readFailure(error: unknown): string {
  if (error instanceof ApiOpsError) return `ops agent: ${error.errorClass}`;
  if (error instanceof Error && error.message === "Ops agent configuration is unavailable")
    return "ops agent configuration unavailable";
  return "read failed";
}

export const {
  HEALTH_WAIT_DEADLINE_MS,
  STABLE_RUNNING_MS,
  serviceReadiness,
  ExtensionServicesUnhealthyError,
} = services;
export type HealthWaitOptions = services.HealthWaitOptions;
export type ServiceReadiness = services.ServiceReadiness;
export function waitForExtensionServicesHealthy(
  targets: readonly { id: string; hasHealthcheck: boolean }[],
  options: HealthWaitOptions = {},
) {
  return services.waitForExtensionServicesHealthy(targets, {
    ...options,
    read: options.read ?? (() => inspectServiceStates({ signal: options.signal })),
    readFailure,
  });
}
