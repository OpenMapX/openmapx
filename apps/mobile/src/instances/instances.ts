import { getRuntimeConfig, type MobileRuntimeConfig } from "../config/runtimeConfig";
import { type Database, getDatabase } from "../storage/database";
import {
  CURRENT_INSTANCE,
  HAS_TRIP,
  LIST_INSTANCES,
  NAVIGATION_INSTANCE,
  SELECT_INSTANCE,
  USE_INSTANCE,
} from "../storage/sql";

export interface Instance {
  origin: string;
  label: string;
}

export function normalizeOrigin(input: string, release: boolean): string | null {
  const value = input.trim();
  // Expo does not canonicalize Unicode hosts. Reject encoded aliases too.
  if (!/^[!-~]+$/.test(value) || /[\\@?#%]/.test(value)) return null;
  try {
    const address = value.includes("://") ? value : `https://${value}`;
    if (!/^https?:\/\/[^/]+\/?$/i.test(address)) return null;
    const url = new URL(address);
    if ((release && url.protocol !== "https:") || !url.hostname || url.hostname.endsWith("."))
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Cookie stores do not distinguish ports. Check again in the write transaction.
export function hostConflict(origin: string, instances: Instance[]): boolean {
  const { hostname } = new URL(origin);
  return instances.some(
    (row) => row.origin !== origin && new URL(row.origin).hostname === hostname,
  );
}

export function instanceConfig(defaults: MobileRuntimeConfig, origin: string): MobileRuntimeConfig {
  if (origin === defaults.webOrigin) return defaults;
  if (normalizeOrigin(origin, defaults.release) !== origin) throw new Error("Invalid saved server");
  return Object.freeze({
    ...defaults,
    webOrigin: origin,
    apiOrigin: origin,
    webHost: new URL(origin).hostname,
  });
}

export function selectedConfig(): Promise<MobileRuntimeConfig> {
  return readConfig(CURRENT_INSTANCE);
}

/** The car and location task belong to the trip, or to the selection when idle. */
export function navigationConfig(): Promise<MobileRuntimeConfig> {
  return readConfig(NAVIGATION_INSTANCE);
}

async function readConfig(query: string): Promise<MobileRuntimeConfig> {
  const defaults = getRuntimeConfig();
  const db = await getDatabase();
  const selection = await db.getFirstAsync<{ origin: string }>(query);
  if (!selection) throw new Error("No saved server");
  return instanceConfig(defaults, selection.origin);
}

export async function listInstances(db: Database): Promise<Instance[]> {
  return db.getAllAsync<Instance>(LIST_INSTANCES);
}

/** The caller serializes selection with phone and car starts on the shared executor. */
export async function selectInstance(
  db: Database,
  origin: string,
  now: number,
): Promise<"activeTrip" | "hostConflict" | "selected"> {
  let result: "activeTrip" | "hostConflict" | "selected" = "selected";
  await db.withExclusiveTransactionAsync(async (tx) => {
    if (await tx.getFirstAsync(HAS_TRIP)) {
      result = "activeTrip";
      return;
    }
    if (hostConflict(origin, await listInstances(tx))) {
      result = "hostConflict";
      return;
    }
    await tx.runAsync(USE_INSTANCE, [origin, new URL(origin).host, now, now]);
    await tx.runAsync(SELECT_INSTANCE, [origin]);
  });
  return result;
}
