import { lookup } from "node:dns/promises";
import type { IntegrationContext } from "@openmapx/integration-framework";
import { hasBackupTargetHost } from "@openmapx/integration-framework/backup-target";
import {
  createS3BackupTarget,
  type HostLookup,
  HTTP_ENDPOINT_MESSAGE,
  isPrivateEndpointHost,
  readS3TargetSettings,
} from "./provider.js";

const systemLookup: HostLookup = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export async function setup(ctx: IntegrationContext): Promise<void> {
  if (!hasBackupTargetHost(ctx))
    throw new Error("The S3 backup target runs only as a built-in integration");
  const settings = readS3TargetSettings(ctx.config);
  const privateEndpoint = await isPrivateEndpointHost(settings.endpoint.hostname, systemLookup);
  if (settings.endpoint.protocol === "http:" && !privateEndpoint)
    throw new Error(HTTP_ENDPOINT_MESSAGE);
  ctx.backupTargets.register(
    createS3BackupTarget(
      { ...settings, privateEndpoint },
      { http: ctx.backupTargets.http, lookup: systemLookup },
    ),
  );
}
