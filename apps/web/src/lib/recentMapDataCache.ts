"use client";

import { CACHE_STORAGE_NAMES, configureOfflineQueryRetention, STORAGE_KEYS } from "@openmapx/core";
import { idbDelete, idbGet } from "./idbStore";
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
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key !== null && event.key !== RECENT_MAP_DATA_CACHE_ENABLED_KEY) return;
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

function postRecentMapDataCachePreference(enabled: boolean): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;

  const message = { type: SERVICE_WORKER_MESSAGE_TYPE, enabled };
  navigator.serviceWorker.controller?.postMessage(message);

  void navigator.serviceWorker.ready
    .then((registration) => {
      registration.active?.postMessage(message);
      registration.waiting?.postMessage(message);
      registration.installing?.postMessage(message);
    })
    .catch(() => {
      // Service worker support is optional for this preference.
    });
}

export function isRecentMapDataCacheEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY) === "true";
}

export function syncRecentMapDataCachePreference(): void {
  postRecentMapDataCachePreference(isRecentMapDataCacheEnabled());
}

export function isRecentMapDataQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  // directionsQueryKey includes the travel mode and closure flag at these positions.
  if (root === "directions") return canRememberDirections(queryKey[2], queryKey[6]);
  return typeof root === "string" && RECENT_MAP_DATA_QUERY_KEY_ROOTS.has(root);
}

export async function clearRecentMapDataCache(): Promise<void> {
  // Invalidate pending snapshots and reads before asynchronous storage deletion.
  notifyCacheChange("clear");
  await idbDelete(QUERY_CACHE_KEY);

  if (typeof caches !== "undefined") {
    await Promise.all(RECENT_MAP_DATA_CACHE_NAMES.map((name) => caches.delete(name)));
  }

  postRecentMapDataCachePreference(isRecentMapDataCacheEnabled());
}

export async function setRecentMapDataCacheEnabled(enabled: boolean): Promise<void> {
  if (typeof window === "undefined") return;

  if (enabled) {
    window.localStorage.setItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY, "true");
  } else {
    window.localStorage.removeItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY);
  }

  // Keep in-memory retention in step with persistence: queries GC'd by the
  // short default policies can neither be persisted nor survive a restore.
  configureOfflineQueryRetention(enabled);
  notifyCacheChange("preference");
  postRecentMapDataCachePreference(enabled);

  if (!enabled) {
    await clearRecentMapDataCache();
  }
}

export async function enforceRecentMapDataCachePreference(): Promise<void> {
  const enabled = isRecentMapDataCacheEnabled();
  configureOfflineQueryRetention(enabled);
  postRecentMapDataCachePreference(enabled);

  if (!enabled) {
    await clearRecentMapDataCache();
  }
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
