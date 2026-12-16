import {
  extensionManifestRequirement,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";

/**
 * The integrations that must not load: those whose owning extension an
 * operator disabled, and those of an enabled catalogue extension whose stored
 * `extension.json` this release cannot run. The second needs only the
 * database, so it holds from the first load of every process; what a
 * service of the extension needs is judged by the later compatibility check.
 */
export async function disabledExtensionIntegrationIds(
  database: typeof db = db,
  activatingExtensionId?: string,
): Promise<ReadonlySet<string>> {
  const rows = await database
    .select({
      integrationId: installedExtensionComponent.componentId,
      extensionId: installedExtension.id,
      enabled: installedExtension.enabled,
      installationKind: installedExtension.installationKind,
      manifest: installedExtension.manifest,
    })
    .from(installedExtensionComponent)
    .innerJoin(
      installedExtension,
      eq(installedExtension.id, installedExtensionComponent.extensionId),
    )
    .where(
      and(
        eq(installedExtensionComponent.kind, "integration"),
        activatingExtensionId ? ne(installedExtension.id, activatingExtensionId) : undefined,
      ),
    );
  return new Set(
    rows
      .filter(
        (row) =>
          !row.enabled ||
          (row.installationKind === "catalog" &&
            row.manifest !== null &&
            incompatibleRequirements([extensionManifestRequirement(row.extensionId, row.manifest)])
              .length > 0),
      )
      .map((row) => row.integrationId),
  );
}
