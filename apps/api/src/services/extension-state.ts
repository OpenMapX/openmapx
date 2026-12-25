/**
 * Which extensions are installed and enabled, and which host changes are pending.
 */
import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { pendingErasureCount } from "../privacy/extension-subject-data";
import { disabledExtensionIntegrationIds } from "./installed-extension-state";

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

let checks: Promise<unknown> = Promise.resolve();

/**
 * Serialize notice evaluation and local compatibility reconciliation so they
 * see one another's changes to the installed state and pending teardowns.
 */
export function serializeExtensionChecks<T>(run: () => Promise<T>): Promise<T> {
  const next = checks.then(run, run);
  checks = next.catch(() => {});
  return next;
}

/** For the integration loader's resolver. Integration components of installed extensions whose `enabled` is false. */
export async function disabledIntegrationIds(): Promise<ReadonlySet<string>> {
  return disabledExtensionIntegrationIds(db);
}

/** Whether the extension is enabled; null when it is not installed. */
export async function extensionEnabled(
  id: string,
  database: DbTransaction | typeof db = db,
): Promise<boolean | null> {
  const [row] = await database
    .select({ enabled: installedExtension.enabled })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  return row ? row.enabled : null;
}

/** The ids of every installed extension. */
export async function installedExtensionIds(): Promise<string[]> {
  const rows = await db
    .select({ id: installedExtension.id })
    .from(installedExtension)
    .orderBy(installedExtension.id);
  return rows.map((row) => row.id);
}

/** The stored `extension.json` of every installed catalogue extension, by id. */
export async function installedExtensionManifests(): Promise<
  Array<{ id: string; manifest: unknown }>
> {
  return db
    .select({ id: installedExtension.id, manifest: installedExtension.manifest })
    .from(installedExtension)
    .orderBy(installedExtension.id);
}

/** An installed extension with the components it placed; null when it is not installed. */
export async function installedExtensionRecord(id: string): Promise<{
  id: string;
  name: string;
  installedVersion: string;
  enabled: boolean;
  /** The stored `extension.json` of the installed version. */
  manifest: unknown;
  components: Array<{ kind: "service" | "integration"; componentId: string }>;
} | null> {
  const [row] = await db
    .select({
      id: installedExtension.id,
      name: installedExtension.name,
      installedVersion: installedExtension.installedVersion,
      enabled: installedExtension.enabled,
      manifest: installedExtension.manifest,
    })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  if (!row) return null;
  const components = await db
    .select({
      kind: installedExtensionComponent.kind,
      componentId: installedExtensionComponent.componentId,
    })
    .from(installedExtensionComponent)
    .where(eq(installedExtensionComponent.extensionId, id));
  return {
    ...row,
    components: components
      .filter(
        (component): component is { kind: "service" | "integration"; componentId: string } =>
          component.kind === "service" || component.kind === "integration",
      )
      .sort((left, right) =>
        left.kind === right.kind
          ? left.componentId < right.componentId
            ? -1
            : left.componentId > right.componentId
              ? 1
              : 0
          : left.kind < right.kind
            ? -1
            : 1,
      ),
  };
}

/** The manifest URL an installed extension came from; null when it came from a catalogue. */
export function directInstallSource(id: string): string | null {
  const installed = services.readExtensionRecord(join(findRepoRoot(), "infra", "docker"), id)?.next;
  if (!installed || installed.state === "retained" || installed.catalogUrl) return null;
  return installed.sourceUrl ?? null;
}

/** Erasures still pending over the extension's integration components. */
export async function extensionPendingErasures(extensionId: string): Promise<number> {
  const integrations = await db
    .select({ componentId: installedExtensionComponent.componentId })
    .from(installedExtensionComponent)
    .where(
      and(
        eq(installedExtensionComponent.extensionId, extensionId),
        eq(installedExtensionComponent.kind, "integration"),
      ),
    );
  return pendingErasureCount(integrations.map((row) => row.componentId));
}

export function changingExtensionIds(action?: "remove") {
  return new Set(
    services
      .extensionRecords(join(findRepoRoot(), "infra", "docker"))
      .filter((row) => row.pending && (!action || row.pending.action === action))
      .map((row) => row.id),
  );
}
