import type { OfflineMapPackageManifest } from "@openmapx/core";
import { buildRuntimeAttributionHtml } from "@openmapx/core/attribution";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { BasemapEnv } from "@/integration-api/runtime/env";
import {
  MAPTILER_ATTRIBUTION,
  OPENFREEMAP_ATTRIBUTION,
  OPENMAPTILES_ATTRIBUTION,
  OSM_ATTRIBUTION,
} from "./baseMapAttributions";
import { resolveOfflinePackageStyle } from "./offlineAreas/packageStyle";
import { buildScriptFontFaces } from "./scriptFontFaces";

export { MAPTILER_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION, OPENMAPTILES_ATTRIBUTION, OSM_ATTRIBUTION };

/**
 * Render a base-map credit as an HTML anchor, keeping the leading "© " outside
 * the link to match the form `useMapAttributions` registers — so the substring
 * dedup collapses identical credits regardless of which path emitted them.
 */
function creditHtml(attr: Attribution): string {
  return buildRuntimeAttributionHtml(attr);
}

function apiRoute(env: BasemapEnv, path: string): string {
  const base = env.apiUrl.replace(/\/$/, "");
  return base ? `${base}${path}` : path;
}

export function maptilerStyleUrl(style = "bright-v2", env: BasemapEnv): string {
  return apiRoute(env, `/api/maptiler/maps/${encodeURIComponent(style)}/style.json`);
}

/**
 * Fetch the MapTiler style JSON and blank out any baked-in source
 * `attribution` strings. The upstream tilejson ships a bundled
 * "© MapTiler © OSM" anchor with `target="_blank"` (and no `rel`), which
 * MapLibre's substring dedup cannot collapse against the per-Attribution
 * anchors `BaseAttributions` registers (they include `rel="noopener
 * noreferrer"`). Stripping the bundled value lets `useMapAttributions` be
 * the single source of truth for credits, the same way `loadOpenMapXStyle`
 * already does for the self-hosted style.
 */
export async function loadMaptilerStyle(
  style: string,
  env: BasemapEnv,
): Promise<Record<string, unknown>> {
  const url = maptilerStyleUrl(style, env);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load MapTiler style "${style}": HTTP ${res.status}`);
  }
  const styleJson = (await res.json()) as { sources?: Record<string, { attribution?: string }> };
  if (styleJson.sources) {
    for (const src of Object.values(styleJson.sources)) {
      if (src && typeof src === "object" && "attribution" in src) {
        src.attribution = "";
      }
    }
  }
  return styleJson as Record<string, unknown>;
}

/**
 * Base-map credits as HTML for `<MapCredits>` on an embedded map that does NOT
 * mount `BaseAttributions`/`useMapAttributions` — the offline area picker, the
 * offline preview, and the place / street-level mini-map. Both
 * `loadMaptilerStyle` and `loadOpenMapXStyle` blank the style's own source
 * `attribution`, so these strings are the single source of truth for credits on
 * those maps. Credits (see {@link baseMapVectorCredits}): OSM (data) +
 * OpenMapTiles (our OSM-Bright-derived style — CC-BY 4.0 design + the schema)
 * always, plus the active hosted vector provider. Rendered from the
 * shared {@link OSM_ATTRIBUTION} et al. so the metadata can't drift from the
 * main map's.
 */
export function baseMapCreditsHtml(env: BasemapEnv): string[] {
  return baseMapVectorCredits(env).map(creditHtml);
}

/**
 * The vector base-map credits owed for our style, in display order:
 * - OpenStreetMap — the underlying data (ODbL).
 * - OpenMapTiles — our style derives from OSM Bright, whose design is CC-BY 4.0
 *   and requires a visible "© OpenMapTiles" credit; the tile schema is theirs too.
 * - MapTiler — only when the deployment renders MapTiler's hosted `v3-openmaptiles`
 *   tiles. Credit OpenFreeMap for both hosted and downloaded vectors.
 */
export function baseMapVectorCredits(env: BasemapEnv): Attribution[] {
  const credits = [OSM_ATTRIBUTION, OPENMAPTILES_ATTRIBUTION];
  if (env.tilesUrl === "/tiles/data/world.json") credits.push(OPENFREEMAP_ATTRIBUTION);
  else if (!usesSelfHostedTiles(env)) {
    credits.push(
      env.basemapProvider === "openfreemap" ? OPENFREEMAP_ATTRIBUTION : MAPTILER_ATTRIBUTION,
    );
  }
  return credits;
}

export function offlineMapCredits(
  packages: readonly { manifest: Pick<OfflineMapPackageManifest, "attribution"> }[],
): Attribution[] {
  const credits = [OSM_ATTRIBUTION, OPENMAPTILES_ATTRIBUTION];
  const notices = new Set(packages.flatMap((p) => p.manifest.attribution));
  notices.delete(OSM_ATTRIBUTION.name);
  notices.delete(OPENMAPTILES_ATTRIBUTION.name);
  if (notices.delete(OPENFREEMAP_ATTRIBUTION.name)) credits.push(OPENFREEMAP_ATTRIBUTION);
  // Archive strings are literal notices. Never interpret markup or use
  // a substring as proof that a different credit covers it.
  for (const name of notices) credits.push({ sourceId: "offline-package", name });
  return credits;
}

/** Which OpenMapX style variant to load — keyed on the resolved colour scheme. */
export type MapStyleVariant = "light" | "dark";

/**
 * Whether the deployment serves its own (OpenMapTiles) vector tiles rather than
 * a hosted provider's. Local tiles omit hosted-vector credits; OSM and
 * OpenMapTiles are credited separately in all cases.
 */
export function usesSelfHostedTiles(env: BasemapEnv): boolean {
  return Boolean(env.tilesUrl);
}

export function hostedVectorTileJson(env: BasemapEnv, provider: BasemapEnv["basemapProvider"]) {
  return provider === "openfreemap"
    ? "https://tiles.openfreemap.org/planet"
    : apiRoute(env, "/api/maptiler/tiles/v3-openmaptiles/tiles.json");
}

export async function loadOpenMapXStyle(
  env: BasemapEnv,
  variant: MapStyleVariant = "light",
  offlinePackages?: readonly {
    packageId: string;
    manifest: OfflineMapPackageManifest;
  }[],
): Promise<Record<string, unknown>> {
  const file = variant === "dark" ? "openmapx-dark.json" : "openmapx-streets.json";
  const res = await fetch(`/styles/${file}`);
  if (!res.ok) {
    throw new Error(`Failed to load OpenMapX style "${variant}": HTTP ${res.status}`);
  }
  const style = await res.json();

  style.sources.openmaptiles.url = env.tilesUrl || hostedVectorTileJson(env, env.basemapProvider);
  // Attribution is contributed via `useMapAttributions` (per-Attribution
  // side-channel sources) so MapLibre's substring dedup works cleanly across
  // layers. The upstream MapTiler tilejson bakes a bundled "© MapTiler © OSM"
  // string into its `attribution` field — explicitly set this to empty so
  // MapLibre's source spec wins over the tilejson value and doesn't
  // re-introduce the bundled string. See useMapAttributions.ts.
  style.sources.openmaptiles.attribution = "";

  style.sprite = `${window.location.origin}/styles/sprite`;

  const glyphBase = env.mapStyleUrl
    ? `${env.mapStyleUrl.replace(/\/$/, "")}/fonts`
    : usesSelfHostedTiles(env)
      ? "/tiles/fonts"
      : env.basemapProvider === "openfreemap"
        ? "https://tiles.openfreemap.org/fonts"
        : apiRoute(env, "/api/maptiler/fonts");
  style.glyphs = `${glyphBase}/{fontstack}/{range}.pbf`;
  style["font-faces"] = buildScriptFontFaces(window.location.origin);

  return offlinePackages
    ? resolveOfflinePackageStyle(style, offlinePackages, { apiBaseUrl: env.apiUrl })
    : style;
}
