/** The final generation of a host CLI service start or update. */
import { createHash } from "node:crypto";
import type { ExecutionHandle } from "./execution-record";

const domain = "openmapx-fixed-service-lifecycle-v1";
export function serviceLifecycleFinalRevisionId(rootOperationKey: string): string {
  if (!/^opk1_[A-Za-z0-9_-]{16,64}$/.test(rootOperationKey))
    throw Error("Lifecycle root identity required");
  return `cfg1_${createHash("sha256").update(`${domain}\0final-generation\0${rootOperationKey}`).digest("base64url")}`;
}
/** The agent delegates no lifecycle update; a delegated start keeps its root's generation. */
export function ownedServiceLifecycleFinalRevisionId(authority: ExecutionHandle): string {
  const s = authority;
  if (s.kind !== "service.start") throw Error("Original lifecycle authority required");
  return serviceLifecycleFinalRevisionId(s.origin.rootKey);
}
