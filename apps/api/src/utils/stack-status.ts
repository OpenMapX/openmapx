/**
 * The stack's containers as the operations agent reports them. Kept
 * apart from the other Compose helpers so the job budget, which needs the
 * extension health wait's deadline, does not import the job operation layer.
 */
import type { OpsResultFor } from "@openmapx/core/ops";
import { type ApiOpsClient, ApiOpsError, createApiOpsClient } from "../services/ops-client.js";

export interface PsEntry {
  service: string;
  state: "running" | "exited" | "restarting" | "created" | "paused" | "not-running" | "unknown";
  /** Docker's health of the container; `unknown` when the agent reports none. */
  health: "healthy" | "unhealthy" | "starting" | "none" | "unknown";
}

/** A registered service's container, with what tells a restart between two reads. */
export interface ServiceObservation extends PsEntry {
  /** When the container last started; unset when the agent does not say. */
  startedAt?: string;
  restartCount?: number;
}

let sharedClient: ApiOpsClient | undefined;

function client(dependencies: { client?: ApiOpsClient }): ApiOpsClient {
  if (dependencies.client) return dependencies.client;
  sharedClient ??= createApiOpsClient();
  return sharedClient;
}

function composeState(
  state: OpsResultFor<"stack.status">["services"][number]["state"],
): PsEntry["state"] {
  if (state === "stopped") return "not-running";
  return state;
}

function inspectState(
  state: OpsResultFor<"services.inspect">["services"][number]["state"],
): PsEntry["state"] {
  if (state === "unverified") return "not-running";
  return composeState(state);
}

/**
 * The registered services' containers from `services.inspect`: one entry per
 * registered service, `not-running` for one without a container.
 */
export async function inspectServiceStates(
  dependencies: { client?: ApiOpsClient; signal?: AbortSignal } = {},
): Promise<ServiceObservation[]> {
  const submitted = await client(dependencies).execute(
    { kind: "services.inspect" },
    dependencies.signal ? { signal: dependencies.signal } : {},
  );
  if (submitted.execution !== "sync") throw new ApiOpsError("runtime");
  return submitted.value.services.map((service) => ({
    service: service.serviceId,
    state: inspectState(service.state),
    health: service.health ?? "unknown",
    ...(service.startedAt ? { startedAt: service.startedAt } : {}),
    ...(service.restartCount !== undefined ? { restartCount: service.restartCount } : {}),
  }));
}

export async function dockerComposePs(
  dependencies: { client?: ApiOpsClient; signal?: AbortSignal } = {},
): Promise<PsEntry[]> {
  const opsClient = client(dependencies);
  const submitted = await opsClient.execute(
    { kind: "stack.status" },
    dependencies.signal ? { signal: dependencies.signal } : {},
  );
  if (submitted.execution !== "sync") throw new ApiOpsError("runtime");
  return submitted.value.services.map((service) => ({
    service: service.serviceId,
    state: composeState(service.state),
    health: service.health ?? "unknown",
  }));
}
