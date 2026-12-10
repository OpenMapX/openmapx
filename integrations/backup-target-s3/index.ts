import { lookup } from "node:dns/promises";
import type { IntegrationContext } from "@openmapx/integration-framework";
import { hasBackupTargetHost } from "@openmapx/integration-framework/backup-target";
import {
  createS3BackupTarget,
  createUnconfiguredS3BackupTarget,
  type HostLookup,
  HTTP_ENDPOINT_MESSAGE,
  isPrivateEndpointHost,
  MISSING_SETTINGS_MESSAGE,
  missingS3TargetSettings,
  readS3TargetLocation,
  readS3TargetSettings,
  s3TargetLabel,
} from "./provider.js";

const systemLookup: HostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Registers the target. Settings and credentials are saved separately, in
 * either order; until both are complete the target is registered as waiting
 * for them, so saving one never fails for want of the other. A value that is
 * set but invalid is refused.
 */
export async function setup(ctx: IntegrationContext): Promise<void> {
  if (!hasBackupTargetHost(ctx))
    throw new Error("The S3 backup target runs only as a built-in integration");
  const missing = missingS3TargetSettings(ctx.config);
  if (missing === MISSING_SETTINGS_MESSAGE) {
    ctx.backupTargets.register(createUnconfiguredS3BackupTarget({ label: "S3", message: missing }));
    return;
  }
  const location = readS3TargetLocation(ctx.config);
  const privateEndpoint = await isPrivateEndpointHost(location.endpoint.hostname, systemLookup);
  if (location.endpoint.protocol === "http:" && !privateEndpoint)
    throw new Error(HTTP_ENDPOINT_MESSAGE);
  if (missing !== null) {
    ctx.backupTargets.register(
      createUnconfiguredS3BackupTarget({
        label: s3TargetLabel(location, privateEndpoint),
        prefix: location.prefix,
        message: missing,
      }),
    );
    return;
  }
  const settings = readS3TargetSettings(ctx.config);
  ctx.backupTargets.register(
    createS3BackupTarget(
      { ...settings, privateEndpoint },
      { http: ctx.backupTargets.http, lookup: systemLookup },
    ),
  );
}
