import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";

export const MAPLIBRE_RUNTIME_CACHE = CACHE_STORAGE_NAMES.maplibreRuntimes;
export const INTEGRATION_FILES_CACHE = CACHE_STORAGE_NAMES.integrationFiles;
export const SCRIPT_FONT_CACHE = CACHE_STORAGE_NAMES.scriptFonts;

export const MAP_TILE_CACHE = CACHE_STORAGE_NAMES.mapTiles;
export const STREET_LEVEL_IMAGERY_TILE_CACHE = CACHE_STORAGE_NAMES.streetLevelImageryTiles;
export const VECTOR_TILE_CACHE = CACHE_STORAGE_NAMES.vectorTiles;

/** The tile caches the worker fills and "Clear cached tiles" empties. */
export const CLEARABLE_TILE_CACHES = [
  MAP_TILE_CACHE,
  STREET_LEVEL_IMAGERY_TILE_CACHE,
  VECTOR_TILE_CACHE,
] as const;

export const STATIC_OFFLINE_FALLBACK_URL = "/offline";

/** Navigation responses are never cache candidates, regardless of their URL. */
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
 * Resolve a navigation from the network or the separately cached static
 * offline page. The requested URL is deliberately never passed to Cache
 * Storage, preventing both document replay and query-insensitive token lookup.
 */
export async function handleNetworkOnlyNavigation({
  request,
  networkOnly,
  matchOffline,
}: {
  request: Request;
  networkOnly(request: Request): Promise<Response>;
  matchOffline(
    url: typeof STATIC_OFFLINE_FALLBACK_URL,
    options: { ignoreSearch: false },
  ): Promise<Response | undefined>;
}): Promise<Response> {
  try {
    return await networkOnly(request);
  } catch (error) {
    const fallback = await matchOffline(STATIC_OFFLINE_FALLBACK_URL, { ignoreSearch: false });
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

/**
 * Names of the app-shell precaches that currently exist. Client code cannot
 * name the build-versioned cache directly because the build id is defined only
 * in the worker bundle, so callers that need to refresh shell entries enumerate
 * them.
 */
export async function appShellCacheNames(): Promise<string[]> {
  if (typeof caches === "undefined") return [];
  return (await caches.keys()).filter(isAppShellCacheName);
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
  "/api/maptiler/{wildcard}",
  "/api/offline/packages/glyphs/{version}/catalog.json",
  "/api/offline/packages/glyphs/{version}/{fontstack}/{range}.pbf",
  "/api/tiles/cycling-routes/{z}/{x}/{y}.png",
  "/api/tiles/cyclosm/{z}/{x}/{y}.png",
  "/api/traffic/flow/{z}/{x}/{y}.png",
  "/api/integrations/street-level-imagery-mapillary/tiles/{z}/{x}/{y}",
  "/api/integrations/street-level-imagery-panoramax/tiles/{z}/{x}/{y}",
  "/api/integrations/geocoding/autocomplete",
  "/api/integrations/geocoding/geocode",
  "/api/integrations/geocoding/geocode/country",
  "/api/integrations/geocoding/geocode/reverse",
  "/api/integrations/routing/directions",
  "/api/integrations/routing/directions/optimize",
  "/api/integrations/weather/current",
  "/api/integrations/weather/forecast",
  "/api/integrations/photos/search",
  "/api/integrations/landmark-models/coverage",
  "/api/integrations/landmark-models/cells/{x}/{y}",
  "/api/integrations/landmark-models/models/{provider}/{sha256}.glb",
  "/api/integration-files/{id}/{digest}/{wildcard}",
  "/api/places/{id}",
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

export function isPublicCacheableApiPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/maptiler/") ||
    /^\/api\/offline\/packages\/glyphs\/[^/]+\/(?:catalog\.json|.+)$/.test(pathname) ||
    /^\/api\/tiles\/(?:cycling-routes|cyclosm|terrain)\/[^/]+\/[^/]+\/[^/]+\.png$/.test(pathname) ||
    /^\/api\/traffic\/flow\/[^/]+\/[^/]+\/[^/]+\.png$/.test(pathname) ||
    /^\/api\/integrations\/street-level-imagery-(?:mapillary|panoramax)\/tiles\/[^/]+\/[^/]+\/[^/]+$/.test(
      pathname,
    ) ||
    /^\/api\/integrations\/geocoding\/(?:autocomplete|geocode(?:\/country|\/reverse)?)$/.test(
      pathname,
    ) ||
    /^\/api\/integrations\/routing\/directions(?:\/optimize)?$/.test(pathname) ||
    /^\/api\/integrations\/weather\/(?:current|forecast)$/.test(pathname) ||
    pathname === "/api/integrations/photos/search" ||
    isLandmarkModelsApiPath(pathname) ||
    isIntegrationFilePath(pathname) ||
    (pathname !== "/api/places/search" && /^\/api\/places\/[^/]+$/.test(pathname))
  );
}

/** Every API path is network-only unless it passed the public-data allowlist. */
export function isNetworkOnlyApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/") && !isPublicCacheableApiPath(pathname);
}

/**
 * The web app's own live answers: the update status the maintenance page reads
 * while the API is down, and the health probe. A stored answer would show an
 * earlier update's state.
 */
export function isNetworkOnlyAppPath(pathname: string): boolean {
  return pathname === "/update-status" || pathname === "/healthz";
}

/** Only these modes cannot request live traffic. Unknown options fail closed. */
export function canRememberDirections(mode: unknown, avoidClosures: unknown): boolean {
  return (mode === "walking" || mode === "cycling") && avoidClosures === false;
}

export function isDirectionsApiPath(pathname: string): boolean {
  return /^\/api\/integrations\/routing\/directions(?:\/optimize)?$/.test(pathname);
}

/**
 * Whether a response may enter Cache Storage. Serwist stores any 200 by
 * default; a server that marks a response `no-store` or `private` (a depart-now
 * car route with live traffic, for one) has said it must not be kept.
 */
export function responseAllowsStorage(response: Response): boolean {
  if (response.status !== 200) return false;
  const directives = (response.headers.get("Cache-Control") ?? "")
    .split(",")
    .map((directive) => directive.trim().toLowerCase().split("=")[0]);
  return !directives.includes("no-store") && !directives.includes("private");
}
