import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json";
import { type OpsOperation, opsOperationSchema } from "./contract";
import {
  type HostServiceUpdateOperation,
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
  operation: Extract<OpsOperation, { kind: "service.start" }> | HostServiceUpdateOperation,
): string {
  if (operation.kind === "service.start") return opsOperationFingerprint(operation);
  const normalized = hostServiceUpdateOperationSchema.parse(operation);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}
