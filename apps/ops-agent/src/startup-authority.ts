import { lstatSync } from "node:fs";
import { services } from "@openmapx/core/server";

/**
 * The services the operator's selection enables, for the time before the
 * first configuration generation is applied. `retiredIds`, services this
 * release cannot run, are left out of the selection rather than refused.
 */
export function resolveBootstrapEnabledServiceIds(
  loadedServices: readonly services.LoadedService[],
  desired: services.DesiredSelection,
  retiredIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  const roots = retiredIds ? desired.roots.filter((id) => !retiredIds.has(id)) : desired.roots;
  const expanded = services.expandServiceSelection([...loadedServices], roots, {
    allowMissingSelected: desired.source === "default",
  });
  if (expanded.missingIds.length > 0) {
    throw new Error("Service selection rejected");
  }
  return new Set(expanded.enabledIds);
}

/**
 * Removes the services this release cannot run from the operator's
 * `service-selection.json`, once at start, so every later reader of the
 * selection sees only services the agent loaded. The file keeps its mode and
 * is replaced atomically, and only when a root is dropped; the previous roots
 * stay in the applied generation, which a rollback writes back. A selection
 * from `OPENMAPX_ENABLED_SERVICES` cannot be rewritten: the retired ids it
 * names are reported for the operator to remove. Call under the
 * configuration generation writer.
 */
export function dropRetiredSelectionRoots(
  infraDir: string,
  retiredIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
): { source: services.DesiredSelectionSource; dropped: string[] } {
  // Read through the owned-file reader, which refuses a symbolic link, another
  // owner and a group- or world-writable file.
  const desired = services.readDesiredSelection(infraDir, env);
  const dropped = desired.roots.filter((id) => retiredIds.has(id));
  if (desired.source === "file" && dropped.length > 0) {
    const mode = lstatSync(services.serviceSelectionPath(infraDir)).mode & 0o755;
    services.writeServiceSelectionFile(
      infraDir,
      desired.roots.filter((id) => !retiredIds.has(id)),
      mode,
    );
  }
  return { source: desired.source, dropped };
}

export async function afterValidatedServiceAuthority<T>(
  rootDir: string,
  initialize: (authority: services.ReleaseServiceAuthorityCapture) => Promise<T>,
  validate: typeof services.captureReleaseServiceAuthority = services.captureReleaseServiceAuthority,
): Promise<T> {
  const authority = await validate(rootDir);
  return initialize(authority);
}
