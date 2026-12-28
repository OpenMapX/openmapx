// Build pipeline note:
// We bundle this file with esbuild (`pnpm build:sw`) instead of using
// `withSerwist` in next.config.ts. Why:
//   * `withSerwist` has not been validated against Next 16 + Turbopack here,
//     and the standalone-output copy step in `pnpm build` is custom too.
//   * Custom esbuild also gives us a single, hand-managed sw.js — handy for
//     reasoning about cache behavior without an injected build manifest.
// Trade-off: precaching is hand-rolled. We use a custom `install` event to
// pre-cache the offline page + manifest into APP_SHELL_CACHE, which is enough
// for the goals (offline fallback, installable). The build's own files are kept
// only for people with downloaded areas (see `lib/offlineApp.ts`); runtime
// caches handle everything else lazily.
import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import {
  CacheFirst,
  ExpirationPlugin,
  NetworkFirst,
  type RouteHandlerCallback,
  type RouteHandlerCallbackOptions,
  type RuntimeCaching,
  Serwist,
  StaleWhileRevalidate,
  type Strategy,
} from "serwist";
import {
  KEEP_OFFLINE_APP_MESSAGE,
  keepOfflineApp,
  matchOfflineApp,
  OFFLINE_APP_DOCUMENT_URL,
  removeOfflineApp,
} from "./lib/offlineApp";
import {
  clearCacheExpirations,
  clearRecentMapExpirations,
  RECENT_MAP_DATA_CACHE_NAMES,
} from "./lib/recentMapExpirations";
import { createNavigationRuntimeRoute } from "./lib/serviceWorkerNavigation";
import {
  APP_SHELL_CACHE_PREFIX,
  INTEGRATION_FILES_CACHE,
  isBundledScriptFontPath,
  isIntegrationFilePath,
  isManagedVectorAsset,
  isMapLibreRuntimeAssetPath,
  isNetworkOnlyApiPath,
  isOfflinePackageArchivePath,
  isOnlineStyleReachabilityProbe,
  isPublicAssetPath,
  isStalePrecacheName,
  isStorableAppFile,
  LEGACY_DEFAULT_CACHES,
  LEGACY_PROVIDER_CACHES,
  MAPLIBRE_RUNTIME_CACHE,
  navigationFirstRuntimeCaching,
  offlineGlyphCacheNameForVersion,
  offlineGlyphVersionFromPath,
  responseAllowsStorage,
  SCRIPT_FONT_CACHE,
  STATIC_OFFLINE_FALLBACK_URL,
  STYLE_ASSETS_CACHE_PREFIX,
  VECTOR_TILE_CACHE,
} from "./lib/swCaches";

declare const self: ServiceWorkerGlobalScope;

// Replaced at build time by scripts/build-sw.mjs (esbuild `define`) with a
// per-build id. Weaving it into the app-shell cache name below makes sw.js's
// bytes change every deploy, so the browser detects a new worker and
// SwUpdateNotice can surface the "update available" prompt — without it the
// custom esbuild output is identical across builds and updates never fire.
declare const __SW_BUILD_ID__: string;
declare const __SW_BUILD_FILES__: readonly string[];
declare const __MAPLIBRE_VERSION__: string;

const OFFLINE_URL = STATIC_OFFLINE_FALLBACK_URL;
const APP_SHELL_CACHE = `${APP_SHELL_CACHE_PREFIX}${__SW_BUILD_ID__}`;
// Map-style assets (style JSON / sprite / TileJSON) are versioned by build id
// too, so a deploy that changes the self-hosted style serves the new one on the
// next load instead of the worker's stale copy. Old style caches are pruned on
// activate.
const STYLE_CACHE = `${STYLE_ASSETS_CACHE_PREFIX}${__SW_BUILD_ID__}`;
// Only a distinct, credential-free offline document is retained. The requested
// navigation (including `/`) is never stored or looked up in Cache Storage.
const BUNDLED_MAP_ASSETS = [
  "/styles/openmapx-streets.json",
  "/styles/openmapx-dark.json",
  "/styles/sprite.json",
  "/styles/sprite.png",
] as const;
const MAPLIBRE_RUNTIME_ASSETS = [
  `/runtime/maplibre-gl/${__MAPLIBRE_VERSION__}/maplibre-gl-worker.mjs`,
  `/runtime/maplibre-gl/${__MAPLIBRE_VERSION__}/maplibre-gl-shared.mjs`,
] as const;
const OPTIONAL_BUNDLED_MAP_ASSETS = ["/styles/sprite@2x.json", "/styles/sprite@2x.png"] as const;
const APP_SHELL_URLS = [OFFLINE_URL, "/manifest.webmanifest", ...BUNDLED_MAP_ASSETS];

/** Keep only responses the server allows to be stored (`no-store` answers stay out). */
const storableOnly = {
  cacheWillUpdate: async ({ response }: { response: Response }) =>
    responseAllowsStorage(response) ? response : null,
};
/** Files of the app. What their cache lacks comes from the kept copy, which has to open by itself. */
const appFiles = {
  cacheWillUpdate: async ({ response }: { response: Response }) =>
    isStorableAppFile(response) ? response : null,
  cachedResponseWillBeUsed: async ({
    cachedResponse,
    request,
  }: {
    cachedResponse?: Response;
    request: Request;
  }) =>
    cachedResponse && isStorableAppFile(cachedResponse) ? cachedResponse : matchOfflineApp(request),
};
const RECENT_MAP_DATA_CACHE_PREFERENCE_CACHE = CACHE_STORAGE_NAMES.preferences;
const RECENT_MAP_DATA_CACHE_PREFERENCE_URL = "/__openmapx/recent-map-data-cache-enabled";

let recentMapDataCacheEnabled: boolean | null = null;

let preferenceGeneration = 0;
let preferenceWrites = Promise.resolve();
const pendingWrites = new Set<Promise<void>>();

async function readRecentMapDataCachePreference(): Promise<boolean> {
  if (recentMapDataCacheEnabled !== null) return recentMapDataCacheEnabled;
  const generation = preferenceGeneration;
  const response = await caches.match(RECENT_MAP_DATA_CACHE_PREFERENCE_URL, {
    cacheName: RECENT_MAP_DATA_CACHE_PREFERENCE_CACHE,
  });
  const enabled = (await response?.text()) === "true";
  if (generation !== preferenceGeneration) return false;
  recentMapDataCacheEnabled = enabled;
  return enabled;
}

function writeRecentMapDataCachePreference(enabled: boolean, clear: boolean): Promise<void> {
  const generation = ++preferenceGeneration;
  // Bypass caching during changes, including while an older clear drains.
  recentMapDataCacheEnabled = false;
  const write = preferenceWrites.then(async () => {
    if (!enabled) await caches.delete(RECENT_MAP_DATA_CACHE_PREFERENCE_CACHE);
    if (clear || !enabled) {
      await Promise.allSettled(pendingWrites);
      await Promise.all([
        clearRecentMapExpirations(),
        ...RECENT_MAP_DATA_CACHE_NAMES.map((name) => caches.delete(name)),
      ]);
    }
    if (enabled) {
      const cache = await caches.open(RECENT_MAP_DATA_CACHE_PREFERENCE_CACHE);
      await cache.put(RECENT_MAP_DATA_CACHE_PREFERENCE_URL, new Response("true"));
    }
    if (generation === preferenceGeneration) recentMapDataCacheEnabled = enabled;
  });
  preferenceWrites = write.catch(() => {});
  return write;
}

/** Package font assets are small, explicit Cache Storage entries. */
async function matchOfflineGlyph(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const version =
    url.searchParams.get("offlineGlyphs") ?? offlineGlyphVersionFromPath(url.pathname);
  if (!version || !/^[A-Za-z0-9_-]{1,256}$/.test(version)) return null;
  const cache = await caches.open(offlineGlyphCacheNameForVersion(version));
  if (!url.searchParams.has("offlineGlyphs")) {
    url.searchParams.set("offlineGlyphs", version);
  }
  const exact = await cache.match(new Request(url.toString(), request), { ignoreSearch: false });
  if (exact) return exact;

  // Glyphs are pinned under a same-origin manifest path so changing
  // NEXT_PUBLIC_API_URL does not strand an otherwise valid offline package.
  url.protocol = self.location.protocol;
  url.host = self.location.host;
  return (await cache.match(url.toString(), { ignoreSearch: false })) ?? null;
}

function withRecentMapDataCache(strategy: Strategy): RouteHandlerCallback {
  return async (options: RouteHandlerCallbackOptions) => {
    const generation = preferenceGeneration;
    if (!(await readRecentMapDataCachePreference()) || generation !== preferenceGeneration) {
      return fetch(options.request);
    }

    const [response, done] = strategy.handleAll(options);
    pendingWrites.add(done);
    const release = () => pendingWrites.delete(done);
    void done.then(release, release);
    return response;
  };
}

const bundledStyleFallbackStrategy = new StaleWhileRevalidate({
  cacheName: STYLE_CACHE,
  plugins: [
    storableOnly,
    new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 }),
  ],
});

// Keep multiple versioned pairs because an already-open client or an offline
// page/runtime-cache entry can outlive the build-scoped app-shell cache. Each
// version is two files (~500 KiB total); 32 entries retain up to 16 MapLibre
// releases while keeping storage bounded. `last-used` also registers pairs
// written by a prior worker the first time they are read.
const maplibreRuntimeStrategy = new CacheFirst({
  cacheName: MAPLIBRE_RUNTIME_CACHE,
  plugins: [storableOnly, new ExpirationPlugin({ maxEntries: 32, maxAgeFrom: "last-used" })],
});

// Installed integration files are addressed by the digest of all of an
// integration's files, so an answer never changes and is fetched once. Every
// extension update leaves the previous digest's entries behind; the entry
// limit with least-recently-used expiry drops those as the current ones are
// used, and an entry unused for 30 days expires, as the privacy page says of
// cached JavaScript. A 404 (a superseded or unknown digest), the route's
// uncompressed `no-store` fallback after a failed compression and an opaque
// answer are never stored.
const integrationFilesStrategy = new CacheFirst({
  cacheName: INTEGRATION_FILES_CACHE,
  plugins: [
    storableOnly,
    new ExpirationPlugin({
      maxEntries: 512,
      maxAgeSeconds: 30 * 24 * 60 * 60,
      maxAgeFrom: "last-used",
      purgeOnQuotaError: true,
    }),
  ],
});

// The rules below name everything the worker may store. A request that matches
// none of them is left to the browser. Do not add Serwist's `defaultCache`: it
// stores every other same-origin answer, including the data of private pages,
// without reading `Cache-Control`.
const serwist = new Serwist({
  precacheEntries: [],
  // Replace earlier workers that would still replay restricted responses.
  skipWaiting: true,
  clientsClaim: true,
  // Navigation preload is DISABLED on purpose. With it enabled, Firefox (incl.
  // Firefox Android) surfaces the *failed* preload network request as the
  // navigation result when offline — even though this SW answers from cache via
  // respondWith — so an installed PWA shows the browser's "Unable to connect" /
  // "Address not found" page on cold launch instead of the cached app. It only
  // bites top-level navigations (launch/reload), which is why warm in-app use
  // works but a cold reopen doesn't, and why reloading doesn't help. Chromium
  // handles preload correctly (Brave/Chrome launch offline fine), but for
  // offline parity on Firefox we forgo the preload optimization entirely.
  // See https://github.com/GoogleChrome/workbox/issues/3134.
  navigationPreload: false,
  runtimeCaching: navigationFirstRuntimeCaching<RuntimeCaching>(
    // This must remain first: a navigation URL can syntactically resemble a
    // style, PBF, or public API asset, but document authority always wins.
    createNavigationRuntimeRoute({ appShellCacheName: APP_SHELL_CACHE }),
    [
      // PMTiles archives are streamed into OPFS/IndexedDB by the page. A full
      // archive in Cache Storage would silently double offline-map disk use.
      // Marked TileJSON probes must also bypass cached responses or they cannot
      // distinguish current backend reachability from a stale runtime entry.
      // Keep this after the navigation boundary and before every cache-backed
      // subresource route.
      {
        matcher: ({ url }: { url: URL }) =>
          isOfflinePackageArchivePath(url.pathname) || isOnlineStyleReachabilityProbe(url),
        handler: ({ request }: { request: Request }) => fetch(request),
      },

      // API responses are network-only by default. Only the small public-data
      // allowlist in swCaches may fall through to a cache-backed route below.
      // This direction is intentional: a new session/admin/service route cannot
      // become cacheable merely because someone forgot to update this worker.
      // Non-GET requests are never cache candidates even when their pathname
      // shares a public GET.
      {
        matcher: ({ request, url }: { request: Request; url: URL }) =>
          (url.pathname.startsWith("/api/") &&
            (request.method !== "GET" || isNetworkOnlyApiPath(url.pathname))) ||
          (url.origin !== self.location.origin &&
            !isIntegrationFilePath(url.pathname) &&
            !offlineGlyphVersionFromPath(url.pathname)),
        handler: ({ request }: { request: Request }) => fetch(request, { cache: "no-store" }),
      },

      // Next.js static assets — CacheFirst (immutable, build-hash versioned)
      {
        matcher: ({ url }: { url: URL }) =>
          url.origin === self.location.origin && url.pathname.startsWith("/_next/static/"),
        handler: new CacheFirst({
          cacheName: CACHE_STORAGE_NAMES.staticAssets,
          plugins: [
            new ExpirationPlugin({ maxEntries: 500, maxAgeSeconds: 30 * 24 * 60 * 60 }),
            appFiles,
          ],
        }),
      },

      // MapLibre's ESM worker and its shared module are copied from the installed
      // package under a versioned path. Match every valid version so an older
      // client can keep using its retained pair after a new worker activates.
      {
        matcher: ({ url }: { url: URL }) =>
          url.origin === self.location.origin && isMapLibreRuntimeAssetPath(url.pathname),
        handler: maplibreRuntimeStrategy,
      },

      // Installed integration bundles, assets and messages. Any origin, like
      // the API routes above: with a separate API origin the bundle import and
      // the message fetch are CORS requests, whose readable answers are cached
      // as they are.
      {
        matcher: ({ request, url }: { request: Request; url: URL }) =>
          request.method === "GET" && isIntegrationFilePath(url.pathname),
        handler: integrationFilesStrategy,
      },

      // Package font assets are small and explicitly versioned by the package.
      // The archive itself is read by the page-side PMTiles protocol and never
      // enters Cache Storage.
      {
        matcher: ({ url }: { url: URL }) =>
          url.searchParams.has("offlineGlyphs") ||
          offlineGlyphVersionFromPath(url.pathname) !== undefined,
        handler: async ({ request }: { request: Request }) =>
          (await matchOfflineGlyph(request)) ?? fetch(request),
      },

      // Self-hosted Noto Sans script fallback WOFF2 files referenced by MapLibre
      // `font-faces` (versioned with `?v=` in scriptFontFaces.ts). Kept in a
      // dedicated CacheFirst bucket so other files do not evict them.
      {
        matcher: ({ url }: { url: URL }) =>
          url.origin === self.location.origin && isBundledScriptFontPath(url.pathname),
        handler: new CacheFirst({
          cacheName: SCRIPT_FONT_CACHE,
          plugins: [
            storableOnly,
            new ExpirationPlugin({ maxEntries: 32, maxAgeSeconds: 365 * 24 * 60 * 60 }),
          ],
        }),
      },

      // 3D landmarks. Coverage is global; cells and models reveal which places a
      // user looked at, so they follow the recent-map-data preference.
      {
        matcher: ({ url }: { url: URL }) =>
          url.pathname === "/api/integrations/landmark-models/coverage",
        handler: new NetworkFirst({
          cacheName: CACHE_STORAGE_NAMES.apiLandmarkCoverage,
          plugins: [storableOnly, new ExpirationPlugin({ maxEntries: 1 })],
        }),
      },
      {
        matcher: ({ url }: { url: URL }) =>
          /^\/api\/integrations\/landmark-models\/cells\//.test(url.pathname),
        handler: withRecentMapDataCache(
          new CacheFirst({
            cacheName: CACHE_STORAGE_NAMES.apiLandmarkCells,
            plugins: [
              storableOnly,
              new ExpirationPlugin({
                maxEntries: 300,
                maxAgeSeconds: 7 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              }),
            ],
          }),
        ),
      },
      {
        matcher: ({ url }: { url: URL }) =>
          /^\/api\/integrations\/landmark-models\/models\//.test(url.pathname),
        handler: withRecentMapDataCache(
          new CacheFirst({
            cacheName: CACHE_STORAGE_NAMES.apiLandmarkModels,
            plugins: [
              storableOnly,
              new ExpirationPlugin({
                maxEntries: 400,
                maxAgeSeconds: 30 * 24 * 60 * 60,
                purgeOnQuotaError: true,
              }),
            ],
          }),
        ),
      },

      // Self-hosted map style assets — runtime SWR. Package font requests carry
      // an `offlineGlyphs` query and are handled by the explicit route above.
      {
        matcher: ({ url }: { url: URL }) =>
          url.origin === self.location.origin && url.pathname.startsWith("/styles/"),
        handler: async (options) => {
          const bundled = await (await caches.open(APP_SHELL_CACHE)).match(options.request, {
            ignoreSearch: true,
          });
          if (bundled) return bundled;
          return bundledStyleFallbackStrategy.handle(options);
        },
      },

      // Only local managed datasets and local glyphs enter this namespace.
      {
        matcher: ({ url }: { url: URL }) => isManagedVectorAsset(url, self.location.origin),
        handler: new CacheFirst({
          cacheName: VECTOR_TILE_CACHE,
          plugins: [
            storableOnly,
            new ExpirationPlugin({ maxEntries: 5000, maxAgeSeconds: 30 * 24 * 60 * 60 }),
          ],
        }),
      },
      {
        matcher: ({ url }: { url: URL }) =>
          url.pathname.startsWith("/tiles/") || /\.pbf$/i.test(url.pathname),
        handler: ({ request }: { request: Request }) => fetch(request, { cache: "no-store" }),
      },

      {
        matcher: ({ url }: { url: URL }) =>
          url.origin === self.location.origin && isPublicAssetPath(url.pathname),
        handler: new StaleWhileRevalidate({
          cacheName: CACHE_STORAGE_NAMES.publicAssets,
          plugins: [
            new ExpirationPlugin({
              maxEntries: 64,
              maxAgeSeconds: 30 * 24 * 60 * 60,
              maxAgeFrom: "last-used",
            }),
            appFiles,
          ],
        }),
      },
    ],
  ),
});

// Precache the offline page + manifest at install time so a cold-start while
// offline still renders something useful. We don't use Serwist's precacheEntries
// because the custom esbuild build pipeline doesn't inject the build manifest.
//
// Required shell/style assets fail installation as a unit. Optional high-DPI
// sprites are fetched independently because not every build supplies them.
self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(APP_SHELL_CACHE).then(async (cache) => {
        await Promise.all(
          APP_SHELL_URLS.map(async (url) => {
            const response = await fetch(url, { cache: "reload", credentials: "omit" });
            if (!response.ok) throw new Error(`required app-shell asset unavailable: ${url}`);
            await cache.put(url, response);
          }),
        );
        await Promise.allSettled(
          OPTIONAL_BUNDLED_MAP_ASSETS.map(async (url) => {
            const response = await fetch(url, { cache: "reload", credentials: "omit" });
            if (response.ok) await cache.put(url, response);
          }),
        );
      }),
      Promise.all(
        MAPLIBRE_RUNTIME_ASSETS.map(async (url) => {
          const [responsePromise, donePromise] = maplibreRuntimeStrategy.handleAll({
            event,
            request: new Request(url),
          });
          const response = await responsePromise;
          await donePromise;
          if (!response?.ok) throw new Error(`required MapLibre runtime asset unavailable: ${url}`);
        }),
      ),
    ]),
  );
});

let offlineAppWork = Promise.resolve();

// Allow the page to trigger skipWaiting — gates SW updates behind a user
// confirmation in the UI.
self.addEventListener("message", (event) => {
  // Service-worker message events are same-origin-scoped by the platform, but
  // verify explicitly: ignore anything whose origin isn't this SW's origin.
  if (event.origin && event.origin !== self.location.origin) return;

  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }

  if (event.data?.type === "SET_RECENT_MAP_DATA_CACHE_ENABLED") {
    const port = event.ports[0];
    event.waitUntil(
      writeRecentMapDataCachePreference(
        event.data.enabled === true,
        event.data.clear === true,
      ).then(
        () => port?.postMessage({ ok: true }),
        () => port?.postMessage({ ok: false }),
      ),
    );
  }

  if (event.data?.type === KEEP_OFFLINE_APP_MESSAGE) {
    const { keep, language } = event.data;
    const port = event.ports[0];
    // One at a time: every open page asks. What fails is tried again when the
    // next page opens, and an older copy stays until then.
    offlineAppWork = offlineAppWork
      .then(() =>
        keep === true
          ? keepOfflineApp({ buildId: __SW_BUILD_ID__, files: __SW_BUILD_FILES__, language })
          : removeOfflineApp(),
      )
      .catch(() => {})
      .then(() => matchOfflineApp(OFFLINE_APP_DOCUMENT_URL))
      .then((page) => port?.postMessage({ kept: page !== undefined }))
      .catch(() => {});
    event.waitUntil(offlineAppWork);
  }
});

// On activation: turn navigation preload OFF and clean up older app-shell
// caches. Serwist only ever *enables* preload, so a registration that an
// earlier SW switched on would otherwise stay on for this origin even after we
// set `navigationPreload: false` above — actively disable it so Firefox stops
// breaking offline cold launches. See the config note + workbox#3134.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.disable();
      }
      const keys = await caches.keys();
      await Promise.all(
        [...LEGACY_PROVIDER_CACHES, ...LEGACY_DEFAULT_CACHES].map((name) => caches.delete(name)),
      );
      await Promise.all(
        keys
          .filter((k) => isStalePrecacheName(k, { appShell: APP_SHELL_CACHE, style: STYLE_CACHE }))
          .map((k) => caches.delete(k)),
      );
      // The expiration records name the addresses that were stored.
      await clearCacheExpirations(LEGACY_DEFAULT_CACHES);
    })(),
  );
});

serwist.addEventListeners();
