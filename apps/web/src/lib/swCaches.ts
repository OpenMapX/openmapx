import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";

export const MAPLIBRE_RUNTIME_CACHE = CACHE_STORAGE_NAMES.maplibreRuntimes;
export const INTEGRATION_FILES_CACHE = CACHE_STORAGE_NAMES.integrationFiles;
export const SCRIPT_FONT_CACHE = CACHE_STORAGE_NAMES.scriptFonts;

export const MAP_TILE_CACHE = CACHE_STORAGE_NAMES.mapTiles;
export const STREET_LEVEL_IMAGERY_TILE_CACHE = CACHE_STORAGE_NAMES.streetLevelImageryTiles;
export const VECTOR_TILE_CACHE = `${CACHE_STORAGE_NAMES.vectorTiles}-managed-v2`;

// Never read legacy provider entries, including records that predate no-store.
// Explicit offline packages have their own storage and stay intact.
export const LEGACY_PROVIDER_CACHES = [
  MAP_TILE_CACHE,
  STREET_LEVEL_IMAGERY_TILE_CACHE,
  CACHE_STORAGE_NAMES.vectorTiles,
  CACHE_STORAGE_NAMES.apiGeodata,
  CACHE_STORAGE_NAMES.apiCategorySearch,
  CACHE_STORAGE_NAMES.apiAutocomplete,
  CACHE_STORAGE_NAMES.apiWeather,
  CACHE_STORAGE_NAMES.apiPhotos,
];

/**
 * Caches of Serwist's bundled default rules, which earlier workers used. They
 * could hold the data of any page opened by a link, whatever the server said
 * about storing it.
 */
export const LEGACY_DEFAULT_CACHES = [
  "pages-rsc-prefetch",
  "pages-rsc",
  "pages",
  "others",
  "apis",
  "cross-origin",
  "next-data",
  "next-image",
  "next-static-js-assets",
  "static-data-assets",
  "static-js-assets",
  "static-style-assets",
  "static-image-assets",
  "static-font-assets",
  "static-audio-assets",
  "static-video-assets",
  "google-fonts-webfonts",
  "google-fonts-stylesheets",
] as const;

/** The app's own images and icon font, which every build copies from `public/`. */
export function isPublicAssetPath(pathname: string): boolean {
  return /^\/(?:(?:attribution|fonts|globe|icons)\/[A-Za-z0-9._/-]{1,128}|osm-logo\.svg|mapillary-logo\.png|favicon\.ico)$/.test(
    pathname,
  );
}

export function isManagedVectorAsset(url: URL, origin: string): boolean {
  return (
    url.origin === origin &&
    !url.search &&
    /^\/tiles\/(?:data\/(?:openmapx|world|street_detail)\/\d+\/\d+\/\d+|fonts\/[^/]+\/\d+-\d+)\.pbf$/.test(
      url.pathname,
    )
  );
}

/** The tile caches the worker fills and "Clear cached tiles" empties. */
export const CLEARABLE_TILE_CACHES = [
  MAP_TILE_CACHE,
  STREET_LEVEL_IMAGERY_TILE_CACHE,
  VECTOR_TILE_CACHE,
] as const;

export const STATIC_OFFLINE_FALLBACK_URL = "/offline";

/**
 * Navigation responses are never cache candidates, regardless of their URL.
 * The data Next.js fetches for a page opened by a link is the same content; no
 * worker route matches it, so the browser requests it as if there were no worker.
 */
export function navigationCachePolicy(request: Pick<Request, "mode" | "url">) {
  if (request.mode !== "navigate") return null;
  return {
    strategy: "network-only",
    fallback: { url: STATIC_OFFLINE_FALLBACK_URL, ignoreSearch: false },
  } as const;
}

/** Construct runtime routing so document authority cannot be shadowed by an asset route. */
export function navigationFirstRuntimeCaching<T>(navigation: T, others: readonly T[]): T[] {
  return [navigation, ...others];
}

/**
 * Resolve a navigation from the network, or without a connection from one of
 * two separately cached documents: the map page's own address opens the kept
 * copy of the app (see `offlineApp.ts`), every other one the static offline
 * page. The requested URL is deliberately never passed to Cache Storage,
 * preventing both document replay and query-insensitive token lookup.
 */
export async function handleNetworkOnlyNavigation({
  request,
  networkOnly,
  matchOfflineApp,
  matchOffline,
}: {
  request: Request;
  networkOnly(request: Request): Promise<Response>;
  matchOfflineApp(): Promise<Response | undefined>;
  matchOffline(
    url: typeof STATIC_OFFLINE_FALLBACK_URL,
    options: { ignoreSearch: false },
  ): Promise<Response | undefined>;
}): Promise<Response> {
  try {
    return await networkOnly(request);
  } catch (error) {
    const fallback =
      (new URL(request.url).pathname === "/" ? await matchOfflineApp() : undefined) ??
      (await matchOffline(STATIC_OFFLINE_FALLBACK_URL, { ignoreSearch: false }));
    if (fallback) return fallback;
    throw error;
  }
}

/**
 * Prefix of the worker's build-versioned precache of public shell files (the
 * offline page, manifest and bundled styles), fetched without credentials and
 * written only when a worker version installs.
 */
export const APP_SHELL_CACHE_PREFIX = CACHE_STORAGE_NAMES.appShellPrefix;
export const STYLE_ASSETS_CACHE_PREFIX = CACHE_STORAGE_NAMES.styleAssetsPrefix;

export function isAppShellCacheName(name: string): boolean {
  return name.startsWith(APP_SHELL_CACHE_PREFIX);
}

/** Return whether a build-versioned service-worker cache belongs to an older build. */
export function isStalePrecacheName(
  name: string,
  current: { appShell: string; style: string },
): boolean {
  if (isAppShellCacheName(name)) return name !== current.appShell;
  if (name.startsWith(STYLE_ASSETS_CACHE_PREFIX)) return name !== current.style;
  return false;
}

export function isMapLibreRuntimeAssetPath(pathname: string): boolean {
  return /^\/runtime\/maplibre-gl\/[A-Za-z0-9._+-]{1,128}\/maplibre-gl-(?:worker|shared)\.mjs$/.test(
    pathname,
  );
}

export function isBundledScriptFontPath(pathname: string): boolean {
  return /^\/fonts\/scripts\/[A-Za-z0-9._-]{1,128}\.woff2$/.test(pathname);
}

export function offlineGlyphCacheNameForVersion(version: string): string {
  return `${CACHE_STORAGE_NAMES.offlinePackageGlyphsPrefix}${version.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function offlineGlyphVersionFromPath(pathname: string): string | undefined {
  const match = /^\/api\/offline\/packages\/glyphs\/([A-Za-z0-9_-]{1,256})(?:\/|$)/.exec(pathname);
  return match?.[1];
}

/** Package archives live in OPFS/IndexedDB and must never be duplicated in Cache Storage. */
export function isOfflinePackageArchivePath(pathname: string): boolean {
  return /^\/api\/offline\/packages\/omp2-[0-9a-f]{64}\/archive$/.test(pathname);
}

/** A marked probe must bypass runtime caches so it measures current online reachability. */
export function isOnlineStyleReachabilityProbe(url: URL): boolean {
  return url.searchParams.get("openmapxReachability") === "1";
}

/**
 * GET routes whose response is intentionally safe to share across users.
 *
 * The companion test resolves every entry against the committed OpenAPI
 * document and requires `x-openmapx-auth: public`. Adding a cached API route is
 * therefore an explicit security review, while adding any ordinary API route
 * is network-only without touching the service worker.
 */
export const PUBLIC_CACHEABLE_API_PATH_TEMPLATES = [
  "/api/offline/packages/glyphs/{version}/catalog.json",
  "/api/offline/packages/glyphs/{version}/{fontstack}/{range}.pbf",
  "/api/integrations/landmark-models/coverage",
  "/api/integrations/landmark-models/cells/{x}/{y}",
  "/api/integrations/landmark-models/models/{provider}/{sha256}.glb",
  "/api/integrations/overlay-sun-time/timezones",
  "/api/integration-files/{id}/{digest}/{wildcard}",
] as const;

/**
 * An integration's web bundle, asset or message file under the digest of its
 * current files. The digest changes with any file, so an answer for one
 * digest never changes.
 */
export function isIntegrationFilePath(pathname: string): boolean {
  return /^\/api\/integration-files\/[a-z0-9][a-z0-9-]*\/[0-9a-f]{64}\/.+$/.test(pathname);
}

/** Landmark coverage, z12 cells and content-addressed models. */
export function isLandmarkModelsApiPath(pathname: string): boolean {
  return /^\/api\/integrations\/landmark-models\/(?:coverage|cells\/\d+\/\d+|models\/[a-z0-9-]+\/[0-9a-f]{64}\.glb)$/.test(
    pathname,
  );
}

/**
 * The packaged time zone outlines, the same file for every user. No worker rule
 * stores them: the browser keeps them for as long as their answer allows.
 */
export function isTimeZoneOutlinesPath(pathname: string): boolean {
  return pathname === "/api/integrations/overlay-sun-time/timezones";
}

export function isPublicCacheableApiPath(pathname: string): boolean {
  return (
    offlineGlyphVersionFromPath(pathname) !== undefined ||
    isLandmarkModelsApiPath(pathname) ||
    isTimeZoneOutlinesPath(pathname) ||
    isIntegrationFilePath(pathname)
  );
}

/** Every API path is network-only unless it passed the public-data allowlist. */
export function isNetworkOnlyApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/") && !isPublicCacheableApiPath(pathname);
}

/**
 * Whether a response may enter Cache Storage. Serwist stores any 200 by
 * default; a server that marks a response `no-store` or `private` (a depart-now
 * car route with live traffic, for one) has said it must not be kept.
 */
export function responseAllowsStorage(response: Response): boolean {
  if (response.status !== 200 || response.redirected || response.type === "opaque") return false;
  const directives = (response.headers.get("Cache-Control") ?? "")
    .split(",")
    .map((directive) => directive.trim().toLowerCase().split("=")[0]);
  return !directives.includes("no-store") && !directives.includes("private");
}

/** Whether a response is a file of the app to keep. A proxy can answer with a page of its own. */
export function isStorableAppFile(response: Response): boolean {
  return (
    responseAllowsStorage(response) &&
    !response.headers.get("Content-Type")?.startsWith("text/html")
  );
}
