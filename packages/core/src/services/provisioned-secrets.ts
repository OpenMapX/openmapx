import { DEFAULT_DATABASE_CONNECTION_KEY } from "@openmapx/extension-contracts/service";
import { CORE_SERVICE_ID, serviceNetworkAlias } from "./core-service-ids";
import { readProvisionedRolePassword } from "./extension-database-provisioning";
import type { LoadedService, ServiceManifest } from "./types";

/** The database PostGIS creates (`POSTGRES_DB` in its manifest), where every extension role works. */
export const PLATFORM_DATABASE_NAME = "openmapx";
const POSTGIS_PORT = 5432;

/** The database roles of a community service its extension's installation approved, in declaration order. */
export function provisionedDatabaseRoles(
  service: LoadedService,
): Array<{ role: string; key: string }> {
  if (service.isBuiltIn || !service.extension) return [];
  const approved = new Set<string>(service.extension.approvedGrants);
  return (service.manifest.requests?.database?.roles ?? [])
    .filter((role) => approved.has(`database-role:${role.name}`))
    .map((role) => ({
      role: role.name,
      key: role.connectionKey ?? DEFAULT_DATABASE_CONNECTION_KEY,
    }));
}

/** The secret keys the platform fills for a service: one per approved database role, in declaration order. */
export function provisionedSecretKeys(service: LoadedService): string[] {
  return provisionedDatabaseRoles(service).map(({ key }) => key);
}

/** The role's connectionKey, or "DATABASE_URL". */
export function databaseSecretKey(manifest: ServiceManifest, role: string): string {
  return (
    manifest.requests?.database?.roles.find((entry) => entry.name === role)?.connectionKey ??
    DEFAULT_DATABASE_CONNECTION_KEY
  );
}

/**
 * Reads the agent's role state. Callable only where the agent state is
 * readable: the agent and the host CLI. A service appears only with the keys
 * whose role provisioning finished for its own extension.
 */
export function readProvisionedDatabaseSecrets(
  infraDir: string,
  services: readonly LoadedService[],
): Map<string, Record<string, string>> {
  const host = serviceNetworkAlias(CORE_SERVICE_ID.postgis);
  const secrets = new Map<string, Record<string, string>>();
  for (const service of services) {
    const extensionId = service.extension?.id;
    if (!extensionId) continue;
    const values: Record<string, string> = {};
    for (const { role, key } of provisionedDatabaseRoles(service)) {
      const password = readProvisionedRolePassword(infraDir, role, extensionId);
      if (password === null) continue;
      values[key] =
        `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${host}:${POSTGIS_PORT}/${PLATFORM_DATABASE_NAME}`;
    }
    if (Object.keys(values).length > 0) secrets.set(service.manifest.id, values);
  }
  return secrets;
}
