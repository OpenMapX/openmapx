"use client";

import { CACHE_STORAGE_NAMES, configureOfflineQueryRetention, STORAGE_KEYS } from "@openmapx/core";
import { idbDelete, idbGet } from "./idbStore";
import { localStorageAdapter } from "./storage";
import { canRememberDirections } from "./swCaches";

export const RECENT_MAP_DATA_CACHE_ENABLED_KEY = STORAGE_KEYS.recentMapDataCacheEnabled.key;
export const QUERY_CACHE_KEY = STORAGE_KEYS.queryCache.key;
/**
 * Version of the persisted query cache as a whole, passed as its buster.
 * Raise it when a change makes restored entries unsafe or unreadable.
 */
export const QUERY_CACHE_SCHEMA_VERSION = 2;
export const QUERY_CACHE_BUSTER = String(QUERY_CACHE_SCHEMA_VERSION);

export const RECENT_MAP_DATA_CACHE_NAMES = [
  CACHE_STORAGE_NAMES.apiGeodata,
  CACHE_STORAGE_NAMES.apiCategorySearch,
  CACHE_STORAGE_NAMES.apiAutocomplete,
  CACHE_STORAGE_NAMES.apiWeather,
  CACHE_STORAGE_NAMES.apiPhotos,
  CACHE_STORAGE_NAMES.apiLandmarkCells,
  CACHE_STORAGE_NAMES.apiLandmarkModels,
] as const;

const RECENT_MAP_DATA_QUERY_KEY_ROOTS = new Set([
  "place",
  "weather",
  "isochrone",
  "sun-times",
  "geocode",
]);

const SERVICE_WORKER_MESSAGE_TYPE = "SET_RECENT_MAP_DATA_CACHE_ENABLED";
const CACHE_CHANGE_EVENT = "openmapx:recent-map-data-cache-change";
type CacheChangeReason = "preference" | "clear";
let cacheGeneration = 0;
const generationKey = STORAGE_KEYS.recentMapDataGeneration.key;

export function currentQueryCacheBuster(): string {
  const generation = localStorageAdapter.getString(generationKey);
  return generation ? `${QUERY_CACHE_BUSTER}:${generation}` : QUERY_CACHE_BUSTER;
}

export function getRecentMapDataCacheGeneration(): number {
  return cacheGeneration;
}

function notifyCacheChange(reason: CacheChangeReason): void {
  cacheGeneration += 1;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<CacheChangeReason>(CACHE_CHANGE_EVENT, { detail: reason }),
    );
  }
}

export function subscribeRecentMapDataCacheChanges(
  listener: (reason: CacheChangeReason) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const onChange = (event: Event) => listener((event as CustomEvent<CacheChangeReason>).detail);
  const onStorage = (event: StorageEvent) => {
    try {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
    } catch {
      // Re-read through the guarded adapter to disable retention.
    }
    if (event.key === generationKey || event.key === null) {
      cacheGeneration += 1;
      configureOfflineQueryRetention(isRecentMapDataCacheEnabled());
      listener("clear");
      return;
    }
    if (event.key !== RECENT_MAP_DATA_CACHE_ENABLED_KEY) return;
    cacheGeneration += 1;
    configureOfflineQueryRetention(isRecentMapDataCacheEnabled());
    listener("preference");
  };
  window.addEventListener(CACHE_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CACHE_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

async function postRecentMapDataCachePreference(enabled: boolean, clear = false): Promise<void> {
  const serviceWorker = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  const generation = cacheGeneration;
  const worker =
    serviceWorker?.controller ??
    (await serviceWorker?.getRegistration().catch(() => undefined))?.active;
  if (generation !== cacheGeneration) {
    if (!clear) return;
    // A delayed clear must never re-enable retention after a newer disable.
    enabled = enabled && isRecentMapDataCacheEnabled();
  }
  if (!worker) {
    // Registration can follow the page's startup effect. There are no active
    // writes to drain yet, and ready may never resolve on an unsupported page.
    void serviceWorker?.ready
      .then(({ active }) => {
        if (generation === cacheGeneration && enabled === isRecentMapDataCacheEnabled()) {
          active?.postMessage({ type: SERVICE_WORKER_MESSAGE_TYPE, enabled, clear });
        }
      })
      .catch(() => {});
    if (clear) {
      // A previous worker may have left URL timestamps even after unregistration.
      const { CacheExpiration } = await import("serwist");
      await Promise.all(
        RECENT_MAP_DATA_CACHE_NAMES.map((name) =>
          new CacheExpiration(name, { maxEntries: 1 }).delete(),
        ),
      );
    }
    return;
  }
  const message = { type: SERVICE_WORKER_MESSAGE_TYPE, enabled, clear };
  if (!clear) {
    worker.postMessage(message);
    return;
  }
  const channel = new MessageChannel();
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Map cache clear was not acknowledged")),
      30000,
    );
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      if (event.data?.ok === true) resolve();
      else reject(new Error("Worker could not clear map data"));
    };
    worker.postMessage(message, [channel.port2]);
  }).finally(() => channel.port1.close());
}

export function isRecentMapDataCacheEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return localStorageAdapter.getString(RECENT_MAP_DATA_CACHE_ENABLED_KEY) === "true";
}

export function disableRecentMapDataAfterDeletion(): Promise<void> {
  configureOfflineQueryRetention(false);
  notifyCacheChange("clear");
  return postRecentMapDataCachePreference(false, true);
}

export function syncRecentMapDataCachePreference(): void {
  void postRecentMapDataCachePreference(isRecentMapDataCacheEnabled()).catch(() => {});
}

export function isRecentMapDataQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  // directionsQueryKey includes the travel mode and closure flag at these positions.
  if (root === "directions") return canRememberDirections(queryKey[2], queryKey[6]);
  return typeof root === "string" && RECENT_MAP_DATA_QUERY_KEY_ROOTS.has(root);
}

export async function clearRecentMapDataCache(): Promise<void> {
  try {
    localStorageAdapter.setString(generationKey, crypto.randomUUID());
  } finally {
    await clearStoredMapData();
  }
}

async function clearStoredMapData(): Promise<void> {
  // Invalidate pending snapshots and reads before asynchronous storage deletion.
  notifyCacheChange("clear");
  await Promise.all([
    idbDelete(QUERY_CACHE_KEY),
    postRecentMapDataCachePreference(isRecentMapDataCacheEnabled(), true),
    typeof caches === "undefined"
      ? undefined
      : Promise.all(RECENT_MAP_DATA_CACHE_NAMES.map((name) => caches.delete(name))),
  ]);
}

export async function setRecentMapDataCacheEnabled(enabled: boolean): Promise<void> {
  if (typeof window === "undefined") return;

  if (enabled) {
    localStorageAdapter.setString(RECENT_MAP_DATA_CACHE_ENABLED_KEY, "true");
  } else {
    localStorageAdapter.remove(RECENT_MAP_DATA_CACHE_ENABLED_KEY);
  }

  // Keep in-memory retention in step with persistence: queries GC'd by the
  // short default policies can neither be persisted nor survive a restore.
  configureOfflineQueryRetention(enabled);
  notifyCacheChange("preference");
  if (enabled) await postRecentMapDataCachePreference(true);
  else {
    await clearRecentMapDataCache();
  }
}

export async function enforceRecentMapDataCachePreference(): Promise<void> {
  const enabled = isRecentMapDataCacheEnabled();
  configureOfflineQueryRetention(enabled);
  // Startup enforcement is best effort when browser storage is restricted.
  if (enabled) syncRecentMapDataCachePreference();
  else await clearStoredMapData().catch(() => {});
}

export async function getStoredQueryCacheBytes(): Promise<number> {
  const client = await idbGet<unknown>(QUERY_CACHE_KEY);
  if (client == null) return 0;
  try {
    const json = JSON.stringify(client);
    return typeof Blob !== "undefined" ? new Blob([json]).size : json.length;
  } catch {
    return 0;
  }
}
