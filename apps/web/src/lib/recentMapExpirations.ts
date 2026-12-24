import { CACHE_STORAGE_NAMES, SERWIST_EXPIRATION_DATABASE } from "@openmapx/core/storage-keys";

export const RECENT_MAP_DATA_CACHE_NAMES = [
  CACHE_STORAGE_NAMES.apiGeodata,
  CACHE_STORAGE_NAMES.apiCategorySearch,
  CACHE_STORAGE_NAMES.apiAutocomplete,
  CACHE_STORAGE_NAMES.apiWeather,
  CACHE_STORAGE_NAMES.apiPhotos,
  CACHE_STORAGE_NAMES.apiLandmarkCells,
  CACHE_STORAGE_NAMES.apiLandmarkModels,
] as const;

// Serwist's CacheExpiration.delete() finishes at cursor exhaustion, before
// IndexedDB commits. Use its cacheName index and wait for the whole transaction.
export function clearCacheExpirations(cacheNames: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SERWIST_EXPIRATION_DATABASE);
    let missing = false;
    request.onupgradeneeded = () => {
      // Leave creation of the database and its schema to Serwist.
      missing = true;
      request.transaction?.abort();
    };
    request.onerror = (event) => {
      event.preventDefault();
      if (missing && request.error?.name === "AbortError") resolve();
      else reject(request.error);
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction("cache-entries", "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Cache expiration cleanup aborted"));
        const index = tx.objectStore("cache-entries").index("cacheName");
        for (const name of cacheNames) {
          const rows = index.openCursor(name);
          rows.onsuccess = () => {
            const cursor = rows.result;
            if (!cursor) return;
            cursor.delete();
            cursor.continue();
          };
        }
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function clearRecentMapExpirations(): Promise<void> {
  return clearCacheExpirations(RECENT_MAP_DATA_CACHE_NAMES);
}
