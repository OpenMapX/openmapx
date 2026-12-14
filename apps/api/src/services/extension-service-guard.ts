import { services } from "@openmapx/core/server";
import { type DbTransaction, extensionEnabled, withExtensionAdmission } from "./extension-state";

export const EXTENSION_SERVICE_DISABLED =
  "A required extension is disabled or no longer installed. Ask the host operator to check it.";

/** A selected service can still belong to a disabled extension, for example
 * after offline disable or when OPENMAPX_ENABLED_SERVICES overrides the selection.
 * Include the dependencies Compose can start, not selection-only providers. */
function ownersOf(
  loaded: readonly services.LoadedService[],
  targets: readonly string[],
): string[] | null {
  if (!targets.length) return [];
  let closure: Set<string>;
  try {
    closure = new Set(services.serviceCreationDependencyIds(loaded, targets));
  } catch {
    // A missing target or dependency cannot establish permission to start.
    return null;
  }
  return [
    ...new Set(
      loaded.flatMap((s) => (s.extension && closure.has(s.manifest.id) ? [s.extension.id] : [])),
    ),
  ];
}

export async function canActivateServices(
  loaded: readonly services.LoadedService[],
  targets: readonly string[],
  tx?: DbTransaction,
) {
  if (!loaded.some((service) => service.extension)) return true;
  const owners = ownersOf(loaded, targets);
  if (!owners) return false;
  for (const id of owners) if ((await extensionEnabled(id, tx)) !== true) return false;
  return true;
}

export function withServiceActivationCheck<T>(
  loaded: readonly services.LoadedService[],
  targets: readonly string[],
  admit: (allowed: boolean) => Promise<T>,
  installingExtensionId?: string,
): Promise<T> {
  const owners = ownersOf(loaded, targets);
  if (!owners) return admit(false);
  // Only the forward install starts its own services before the owner row
  // is committed. A dependency owned by another extension still needs a lock.
  if (
    installingExtensionId !== undefined &&
    (targets.length !== 1 ||
      loaded.find((s) => s.manifest.id === targets[0])?.extension?.id !== installingExtensionId)
  )
    return admit(false);
  return withExtensionAdmission(
    owners.filter((id) => id !== installingExtensionId),
    admit,
  );
}
