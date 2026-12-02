/**
 * The stack's running containers as the operations agent reports them. Kept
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

let sharedClient: ApiOpsClient | undefined;

function composeState(
  state: OpsResultFor<"stack.status">["services"][number]["state"],
): PsEntry["state"] {
  if (state === "stopped") return "not-running";
  return state;
}

export async function dockerComposePs(
  dependencies: { client?: ApiOpsClient; signal?: AbortSignal } = {},
): Promise<PsEntry[]> {
  let opsClient = dependencies.client;
  if (!opsClient) {
    sharedClient ??= createApiOpsClient();
    opsClient = sharedClient;
  }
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
