import type { ServerResponse } from "node:http";
import type { OpsResultFor } from "@openmapx/core/ops";
import {
  type ApiOpsClient,
  ApiOpsError,
  createApiOpsClient,
  followOpsEvents,
  submitOpsOperationWithRecovery,
  waitForOpsResult,
} from "../services/ops-client.js";

export { dockerComposePs, type PsEntry } from "./stack-status";

interface OpsDependencies {
  client?: ApiOpsClient;
  signal?: AbortSignal;
}

let sharedClient: ApiOpsClient | undefined;

function client(dependencies: OpsDependencies): ApiOpsClient {
  if (dependencies.client) return dependencies.client;
  sharedClient ??= createApiOpsClient();
  return sharedClient;
}

export async function dockerStatus(
  dependencies: OpsDependencies = {},
): Promise<OpsResultFor<"docker.status">> {
  const submitted = await client(dependencies).execute({ kind: "docker.status" }, {});
  if (submitted.execution !== "sync") throw new ApiOpsError("runtime");
  return submitted.value;
}

export async function dockerComposeLogSnapshot(
  serviceId: string,
  tail: number,
  dependencies: OpsDependencies = {},
): Promise<OpsResultFor<"service.logs">> {
  const submitted = await client(dependencies).execute(
    { kind: "service.logs", serviceId, tail },
    dependencies.signal ? { signal: dependencies.signal } : {},
  );
  if (submitted.execution !== "sync") throw new ApiOpsError("runtime");
  return submitted.value;
}

export async function dockerComposeLogs(
  serviceId: string,
  out: ServerResponse,
  options: OpsDependencies & {
    operationKey?: string;
    tail: number;
    follow?: boolean;
    maxDurationSeconds?: number;
  },
): Promise<void> {
  if (!options.operationKey) throw new ApiOpsError("validation");
  if (out.destroyed || out.writableEnded || options.signal?.aborted) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  out.once("close", abort);
  options.signal?.addEventListener("abort", abort, { once: true });
  const opsClient = client(options);
  try {
    if (options.follow === false) {
      const snapshot = await dockerComposeLogSnapshot(serviceId, options.tail, {
        client: opsClient,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && !out.destroyed) {
        for (const line of snapshot.lines) out.write(`${line}\n`);
        if (snapshot.truncated) out.write("Log snapshot truncated.\n");
      }
      return;
    }
    const submitted = await submitOpsOperationWithRecovery(
      opsClient,
      {
        kind: "service.logs.follow",
        serviceId,
        tail: options.tail,
        maxDurationSeconds: options.maxDurationSeconds ?? 900,
      },
      options.operationKey,
      { signal: controller.signal },
    );
    if (submitted.execution !== "async") throw new ApiOpsError("runtime");
    if (controller.signal.aborted || out.destroyed || out.writableEnded) {
      await opsClient
        .cancel(submitted.operationId, { signal: AbortSignal.timeout(2000) })
        .catch(() => undefined);
      return;
    }
    await followOpsEvents(opsClient, submitted.operationId, {
      signal: controller.signal,
      onLog: (_stream, message) => {
        if (!out.destroyed) out.write(`${message}\n`);
      },
    });
    await waitForOpsResult(opsClient, "service.logs.follow", submitted, {
      signal: controller.signal,
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError") && !out.destroyed) {
      out.write("Operations log stream ended.\n");
    }
  } finally {
    out.off("close", abort);
    options.signal?.removeEventListener("abort", abort);
    if (!out.destroyed && !out.writableEnded) out.end();
  }
}
