import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json";
import { type OpsOperation, opsOperationSchema } from "./contract";
import {
  type HostServiceStartOperation,
  type HostServiceUpdateOperation,
  hostServiceStartOperationSchema,
  hostServiceUpdateOperationSchema,
} from "./service-operation-records";

export { canonicalJson } from "./canonical-json";

export function opsOperationFingerprint(operation: OpsOperation): string {
  const normalized = opsOperationSchema.parse(operation);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

/**
 * The fingerprint of a host CLI service start or update. An update is only the
 * host operator's own execution, never an operation of the agent's protocol.
 */
export function hostServiceLifecycleFingerprint(
  operation: HostServiceStartOperation | HostServiceUpdateOperation,
): string {
  const normalized =
    operation.kind === "service.start"
      ? hostServiceStartOperationSchema.parse(operation)
      : hostServiceUpdateOperationSchema.parse(operation);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}
