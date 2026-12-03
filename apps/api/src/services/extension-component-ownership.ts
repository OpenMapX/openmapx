import type { services as coreServices } from "@openmapx/core/server";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { installedExtensionComponent } from "../db/schema";
import { ExtensionPreflightError } from "./extension-errors";

/** A refusal before anything is changed, so the admin reads it as the reason. */
export class ExtensionComponentOwnershipError extends ExtensionPreflightError {
  override readonly name = "ExtensionComponentOwnershipError";
  constructor(message: string) {
    super(message, "EXTENSION_NAME_OWNED");
  }
}

type Reader = Pick<typeof db, "select">;

/**
 * The extension an installed component belongs to, from
 * `installed_extension_component`, or null for a component no extension
 * installed. Configuration rows written for the component carry it as
 * `owner_extension_id`, so they stay attributable after a kept-data uninstall.
 */
export async function ownerExtensionOf(
  kind: "service" | "integration",
  componentId: string,
  tx: Reader = db,
): Promise<string | null> {
  const [row] = await tx
    .select({ extensionId: installedExtensionComponent.extensionId })
    .from(installedExtensionComponent)
    .where(
      and(
        eq(installedExtensionComponent.kind, kind),
        eq(installedExtensionComponent.componentId, componentId),
      ),
    )
    .limit(1);
  return row?.extensionId ?? null;
}

/**
 * One installed component belongs to exactly one extension.
 *
 * The unique index on `(kind, component_id)` is the durable guarantee. This
 * check exists so the conflict is named and refused *before* anything is
 * mutated, instead of surfacing as a constraint violation partway through an
 * install that has already published repositories and started containers.
 */
export async function assertComponentOwnership(
  extensionId: string,
  components: readonly coreServices.ExtensionComponentRef[],
): Promise<void> {
  if (components.length === 0) return;
  const owned = await db
    .select({
      extensionId: installedExtensionComponent.extensionId,
      kind: installedExtensionComponent.kind,
      componentId: installedExtensionComponent.componentId,
    })
    .from(installedExtensionComponent);
  const conflicts = components
    .filter((component) =>
      owned.some(
        (row) =>
          row.kind === component.kind &&
          row.componentId === component.id &&
          row.extensionId !== extensionId,
      ),
    )
    .map((component) => `${component.kind}:${component.id}`);
  if (conflicts.length > 0) {
    throw new ExtensionComponentOwnershipError(
      `Component(s) already installed by another extension: ${conflicts.join(", ")}`,
    );
  }
}
