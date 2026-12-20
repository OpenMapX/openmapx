import {
  createNativeArchivePort,
  instanceArchiveKey,
  type NativeArchivePort,
} from "../archive/nativeArchiveModule";
import { getRuntimeConfig, type MobileRuntimeConfig } from "../config/runtimeConfig";
import { navigationExecutor } from "../navigation/serialExecutor";
import { type Database, getDatabase } from "../storage/database";
import {
  CURRENT_INSTANCE,
  HAS_INSTANCE_TRIP,
  HAS_TRIP,
  LIST_INSTANCES,
  REMOVE_INSTANCE,
  SELECT_INSTANCE,
  STARTUP_INSTANCE,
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

/** Repair stale selection before any phone, car or headless composition starts. */
export async function selectedConfig(
  open = getDatabase,
  defaults = getRuntimeConfig(),
): Promise<MobileRuntimeConfig> {
  return navigationExecutor.run(async () => {
    const db = await open();
    const selection = await db.getFirstAsync<{ origin: string; selected: string | null }>(
      STARTUP_INSTANCE,
    );
    if (!selection) throw new Error("No saved server");
    const config = instanceConfig(defaults, selection.origin);
    if (selection.selected !== selection.origin)
      await db.runAsync(SELECT_INSTANCE, [selection.origin]);
    return config;
  });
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

/** Called on the navigation executor. A failed website or archive purge rolls back every native change. */
export async function removeInstance(
  db: Database,
  origin: string,
  current: string,
  fallback: string,
  clear: (remaining: string[]) => Promise<void>,
): Promise<"removed" | "removeTrip"> {
  if (origin === fallback) throw new Error("Cannot remove the default server");
  let result: "removed" | "removeTrip" = "removeTrip";
  await db.withExclusiveTransactionAsync(async (tx) => {
    const selection = await tx.getFirstAsync<{ origin: string }>(CURRENT_INSTANCE);
    const saved = await listInstances(tx);
    if (selection?.origin !== current || !saved.some((row) => row.origin === origin))
      throw new Error("Saved servers changed");
    if (await tx.getFirstAsync(HAS_INSTANCE_TRIP, [origin])) return;
    if (current === origin) {
      if (await tx.getFirstAsync(HAS_TRIP)) return;
      const now = Date.now();
      await tx.runAsync(USE_INSTANCE, [fallback, new URL(fallback).host, now, now]);
      await tx.runAsync(SELECT_INSTANCE, [fallback]);
    }
    for (const statement of REMOVE_INSTANCE) await tx.runAsync(statement, [origin]);
    await clear(saved.map((row) => row.origin).filter((other) => other !== origin));
    result = "removed";
  });
  return result;
}

/** Deletes the native offline archive and glyph directory for a removed server. */
export async function deleteInstanceArchives(
  origin: string,
  port: Pick<NativeArchivePort, "deleteInstance"> = createNativeArchivePort(),
  resolveKey: (origin: string) => Promise<string> = instanceArchiveKey,
): Promise<void> {
  const key = await resolveKey(origin);
  await port.deleteInstance(key);
}
