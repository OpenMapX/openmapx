import { createHash } from "node:crypto";
export function createDurableOpsKey(namespace: string, durableIdentity: string): string {
  if (
    !/^[a-z][a-z0-9.-]{0,63}$/.test(namespace) ||
    durableIdentity.length < 1 ||
    durableIdentity.length > 4_096
  ) {
    throw new Error("Invalid durable operations identity");
  }
  const digest = createHash("sha256")
    .update("openmapx-ops-key-v1\0")
    .update(namespace)
    .update("\0")
    .update(durableIdentity)
    .digest("base64url");
  return `opk1_${digest}`;
}
