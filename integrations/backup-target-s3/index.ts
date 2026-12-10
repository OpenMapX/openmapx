import type { IntegrationContext } from "@openmapx/integration-framework";
import { hasBackupTargetHost } from "@openmapx/integration-framework/backup-target";
import {
  createS3BackupTarget,
  createUnconfiguredS3BackupTarget,
  prepareS3Target,
  systemLookup,
} from "./provider.js";

/**
 * Registers the target. Settings and credentials are saved separately, in
 * either order; until both are complete the target is registered as not set
 * up, so saving one never fails for want of the other. A value that is set
 * but invalid is refused, here and by `validate-config.ts` before it is saved.
 */
export async function setup(ctx: IntegrationContext): Promise<void> {
  if (!hasBackupTargetHost(ctx))
    throw new Error("The S3 backup target runs only as a built-in integration");
  const prepared = await prepareS3Target(ctx.config, systemLookup);
  ctx.backupTargets.register(
    prepared.kind === "waiting"
      ? createUnconfiguredS3BackupTarget(prepared)
      : createS3BackupTarget(prepared.settings, {
          http: ctx.backupTargets.http,
          lookup: systemLookup,
        }),
  );
}
