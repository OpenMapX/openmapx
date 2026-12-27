import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import { isStorableAppFile } from "./swCaches";

/**
 * The copy of the app that opens the map without a connection. The worker keeps
 * it while this browser has downloaded areas: the map page, requested without
 * cookies so that it holds nothing of an account, and every file of the build
 * the page belongs to. Each build and language has a cache of its own, and the
 * page is stored last, so a cache that has the page is complete.
 */
export const KEEP_OFFLINE_APP_MESSAGE = "KEEP_OFFLINE_APP";

/** Not an address of the app, so no request can ask for the stored page. */
export const OFFLINE_APP_DOCUMENT_URL = "/__openmapx/map";

/** Tells the phone app, which waits for a page to connect, that this one did not come from the server. */
const STORED_COPY_ATTRIBUTE = "data-openmapx-stored-copy";

/** The page carries the operator's map settings, which can change without a new build. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Leaves connections for what the open page itself loads. */
const PARALLEL_DOWNLOADS = 4;

async function offlineAppCacheNames(cacheStorage: Pick<CacheStorage, "keys">): Promise<string[]> {
  return (await cacheStorage.keys()).filter((name) =>
    name.startsWith(CACHE_STORAGE_NAMES.offlineAppPrefix),
  );
}

export async function matchOfflineApp(
  request: Request | string,
  cacheStorage: Pick<CacheStorage, "keys" | "open"> = caches,
): Promise<Response | undefined> {
  for (const name of await offlineAppCacheNames(cacheStorage)) {
    const response = await (await cacheStorage.open(name)).match(request);
    if (response) return response;
  }
  return undefined;
}

export async function removeOfflineApp(except?: string): Promise<void> {
  const names = await offlineAppCacheNames(caches);
  await Promise.all(names.filter((name) => name !== except).map((name) => caches.delete(name)));
}

/** Other copies that never got their page, for example because a new build came first. */
async function removeIncompleteOfflineApps(except: string): Promise<void> {
  for (const name of await offlineAppCacheNames(caches)) {
    if (name === except) continue;
    const page = await (await caches.open(name)).match(OFFLINE_APP_DOCUMENT_URL);
    if (!page) await caches.delete(name);
  }
}

export async function keepOfflineApp({
  buildId,
  files,
  language,
}: {
  buildId: string;
  files: readonly string[];
  language: string;
}): Promise<void> {
  const name = `${CACHE_STORAGE_NAMES.offlineAppPrefix}${buildId}-${language}`;
  await removeIncompleteOfflineApps(name);
  const cache = await caches.open(name);
  const kept = await cache.match(OFFLINE_APP_DOCUMENT_URL);
  const age = Date.now() - Date.parse(kept?.headers.get("Date") ?? "");
  if (!(age < MAX_AGE_MS)) {
    const page = await requestMapPage(language, new Set(files));
    await downloadFiles(cache, files);
    await cache.put(OFFLINE_APP_DOCUMENT_URL, page);
  }
  await removeOfflineApp(name);
}

/** Adds the files the cache lacks. After a failure nothing is still being downloaded. */
async function downloadFiles(cache: Cache, files: readonly string[]): Promise<void> {
  const missing = [...files];
  const download = async () => {
    for (let file = missing.pop(); file; file = missing.pop()) {
      if (await cache.match(file)) continue;
      const response = await fetch(file, { credentials: "omit" });
      if (!isStorableAppFile(response)) throw new Error(`app file unavailable: ${file}`);
      await cache.put(file, response);
    }
  };
  const downloads = Array.from({ length: PARALLEL_DOWNLOADS }, () =>
    download().catch((error) => {
      missing.length = 0;
      throw error;
    }),
  );
  await Promise.allSettled(downloads);
  await Promise.all(downloads);
}

async function requestMapPage(language: string, files: ReadonlySet<string>): Promise<Response> {
  const page = await fetch("/", {
    cache: "no-store",
    credentials: "omit",
    headers: { "Accept-Language": language },
  });
  if (!page.ok || page.redirected) throw new Error("map page unavailable without a session");
  // Right after a deployment the server can be ahead of this worker, whose
  // successor then keeps the copy.
  const html = await page.text();
  const used = html.match(/\/_next\/static\/[\w./~-]+\.(?:css|js)\b/g);
  if (!used?.every((file) => files.has(file))) throw new Error("map page of another build");
  // The body is decoded and no longer as long as the server said.
  const headers = new Headers(page.headers);
  headers.delete("Content-Encoding");
  headers.delete("Content-Length");
  return new Response(html.replace(/<html\b/, `$& ${STORED_COPY_ATTRIBUTE}`), { headers });
}
