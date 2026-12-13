import { eq } from "drizzle-orm";
import { db } from "../../db";
import {
  installedExtension,
  installedExtensionComponent,
  installedIntegration,
} from "../../db/schema";
import { readInstalledIntegrations } from "../agent-integrations";
import { mergeStandaloneInventory } from "./inventory";

export async function standaloneInventory() {
  const [snapshot, integrations, parents, components] = await Promise.all([
    readInstalledIntegrations(),
    db
      .select({
        id: installedIntegration.id,
        installedVersion: installedIntegration.installedVersion,
      })
      .from(installedIntegration),
    db.select({ id: installedExtension.id }).from(installedExtension),
    db
      .select({
        extensionId: installedExtensionComponent.extensionId,
        componentId: installedExtensionComponent.componentId,
      })
      .from(installedExtensionComponent)
      .where(eq(installedExtensionComponent.kind, "integration")),
  ]);
  return { entries: mergeStandaloneInventory({ snapshot, integrations, parents, components }) };
}
