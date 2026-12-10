/**
 * One of this instance's copies deleted from the off-host target: the sidecar
 * first, so the copy stops existing before its payload goes, then the payload
 * in whichever encryption variant is stored. Only objects named for this
 * instance and this backup are touched.
 */
import { services } from "@openmapx/core/server";
import type { BackupTargetProvider } from "@openmapx/integration-framework/backup-target";

/** Deletes the copy of `name` and returns the object names deleted, in order. */
export async function deleteTargetCopy(
  target: { id: string; provider: BackupTargetProvider },
  instanceId: string,
  name: string,
  signal: AbortSignal,
): Promise<string[]> {
  const { objects } = await target.provider.list(`${instanceId}.`, signal);
  const listed = new Set(objects.map((object) => object.name));
  const doomed = [
    services.sidecarObjectName(instanceId, name),
    services.payloadObjectName(instanceId, name, true),
    services.payloadObjectName(instanceId, name, false),
  ].filter((object) => listed.has(object));
  for (const object of doomed) await target.provider.delete(object, signal);
  return doomed;
}
