import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  OPS_KIND_POLICIES,
  OpsClient,
  type OpsOperation,
  type OpsOperationKind,
  type OpsResultFor,
  parseOpsResult,
} from "@openmapx/core/ops";

/** Data Manager reads PostGIS capacity through the private operations agent. */
let cached: OpsClient | undefined;

function createDataManagerOpsClient(env: NodeJS.ProcessEnv = process.env): OpsClient {
  const baseUrl = env.OPS_AGENT_URL?.trim();
  const tokenFile = env.OPS_AGENT_TOKEN_FILE?.trim();
  if (!baseUrl || !tokenFile || !isAbsolute(tokenFile)) {
    throw new Error("Ops agent configuration is unavailable");
  }
  try {
    return new OpsClient({ baseUrl, tokenFile });
  } catch {
    throw new Error("Ops agent configuration is unavailable");
  }
}

function opsClient(): OpsClient {
  cached ??= createDataManagerOpsClient();
  return cached;
}

export async function runOpsOperation<K extends OpsOperationKind>(
  operation: Extract<OpsOperation, { kind: K }>,
  options: { signal?: AbortSignal; operationKey?: string } = {},
): Promise<OpsResultFor<K>> {
  if (OPS_KIND_POLICIES[operation.kind].execution !== "sync")
    throw Error(`${operation.kind} is not a read`);
  const admitted = await opsClient().execute(operation, {
    operationKey: options.operationKey ?? `opk1_${randomBytes(18).toString("base64url")}`,
    signal: options.signal,
  });
  if (admitted.execution !== "sync") throw Error("Unexpected async host effect");
  return parseOpsResult(operation.kind, admitted.value) as OpsResultFor<K>;
}
