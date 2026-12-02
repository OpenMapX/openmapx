import { getStorage, STORAGE_KEYS } from "@openmapx/core";

const OWNERS_KEY = STORAGE_KEYS.integrationStorageOwners.key;

/**
 * The ids of integrations that used their storage in this browser, kept by
 * the host whatever the integration registry holds now. Account deletion
 * reads it to find the databases of integrations that have since been
 * disabled, uninstalled or held back in safe mode, where the browser cannot
 * list databases.
 */
export function readIntegrationStorageOwners(): string[] {
  let stored: string | null;
  try {
    stored = getStorage().getString(OWNERS_KEY);
  } catch {
    return [];
  }
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Adds an integration to the index. A refused or full storage drops the
 * entry silently: the integration's own storage access must never fail
 * because of the host's bookkeeping.
 */
export function recordIntegrationStorageOwner(integrationId: string): void {
  const owners = readIntegrationStorageOwners();
  if (owners.includes(integrationId)) return;
  try {
    getStorage().setString(OWNERS_KEY, JSON.stringify([...owners, integrationId]));
  } catch {
    // Without the entry, deletion still finds the database where the browser lists them.
  }
}
