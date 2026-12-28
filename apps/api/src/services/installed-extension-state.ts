import {
  extensionManifestRequirement,
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";

/**
 * The integrations that must not load, each with the reason: `null` when an
 * operator disabled the owning extension, otherwise what the stored
 * `extension.json` of an enabled catalogue extension needs and this release
 * lacks. Both need only the database, so they hold from the first load of
 * every process; what a service of the extension needs is judged by the later
 * compatibility check.
 */
export async function heldBackExtensionIntegrations(
  database: typeof db = db,
): Promise<ReadonlyMap<string, Incompatibility | null>> {
  const rows = await database
    .select({
      integrationId: installedExtensionComponent.componentId,
      extensionId: installedExtension.id,
      enabled: installedExtension.enabled,
      manifest: installedExtension.manifest,
    })
    .from(installedExtensionComponent)
    .innerJoin(
      installedExtension,
      eq(installedExtension.id, installedExtensionComponent.extensionId),
    )
    .where(eq(installedExtensionComponent.kind, "integration"));
  const heldBack = new Map<string, Incompatibility | null>();
  for (const row of rows) {
    const [problem] = row.enabled
      ? incompatibleRequirements([extensionManifestRequirement(row.extensionId, row.manifest)])
      : [null];
    if (problem !== undefined) heldBack.set(row.integrationId, problem);
  }
  return heldBack;
}
