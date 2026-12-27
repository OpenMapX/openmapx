/**
 * Runtime environment configuration for the web app.
 *
 * Server components read process.env directly at request time — no issues.
 * Client components CANNOT read process.env reliably in Docker builds because
 * Next.js inlines NEXT_PUBLIC_* at build time and the minifier dead-code-
 * eliminates fallback branches.
 *
 * Instead, the root layout (server component) calls loadClientEnv() once per
 * request and passes the result to an EnvProvider context.  Client components
 * read from the context via the useEnv() hook.
 */

import type { MapConfig } from "@openmapx/core/map-config";

export interface ClientEnv {
  imagery?: MapConfig["imagery"];
  localQueriesOnly?: boolean;
  /** Why no base map is certain to load: none is set up, or the server did not confirm one. */
  basemapUnavailable?: "unconfigured" | "unconfirmed";
  legacyTileOverride?: boolean;
  basemapProvider?: "selfhosted" | "openfreemap" | "maptiler";
  basemapFallback?: {
    provider: "openfreemap" | "maptiler";
    coverage: NonNullable<MapConfig["fallbackCoverage"]>;
    revision: string;
  };
  apiUrl: string;
  mapStyleUrl: string;
  tilesUrl: string;
  styleProvider: "maptiler" | "openmapx";
  trafficTileUrlTemplate: string;
  trafficMinZoom?: number;
  cyclOsmTileUrlTemplate: string;
  terrainDemTilejsonUrl: string;
  terrainDemTileUrlTemplate: string;
  terrainDemEncoding: "mapbox" | "terrarium";
  terrainContourMode: "vector" | "generated";
  terrainContourTilejsonUrl: string;
  terrainAttributionName: string;
  terrainAttributionUrl: string;
  /** Martin vector-tile server base (Traefik-proxied at `/martin`); first consumer is overlay-traffic-flow. */
  martinBaseUrl: string;
  /** Street detail TileJSON for the 3D view (relative to the page), or "" when the tileserver does not serve it. */
  streetDetailTilesUrl: string;
}

/** What a basemap style, its credits and its hosted fallback are built from. */
export type BasemapEnv = Pick<
  ClientEnv,
  "apiUrl" | "basemapFallback" | "basemapProvider" | "mapStyleUrl" | "styleProvider" | "tilesUrl"
>;

export function basemapEnvOf(env: ClientEnv): BasemapEnv {
  const { apiUrl, basemapFallback, basemapProvider, mapStyleUrl, styleProvider, tilesUrl } = env;
  return { apiUrl, basemapFallback, basemapProvider, mapStyleUrl, styleProvider, tilesUrl };
}

const LOCAL_TILES_URL = "/tiles/data/openmapx.json";
const LOCAL_STYLE_URL = "/tiles";

/**
 * Build the client environment config from runtime.
 * Must only be called from server components (where process.env is real).
 */
export function buildClientEnv(
  mapConfig?: MapConfig,
  runtime: Readonly<Record<string, string | undefined>> = process.env,
): ClientEnv {
  // Reading through the object prevents Next's NEXT_PUBLIC build-time substitution.
  const rawZoom = runtime.NEXT_PUBLIC_TRAFFIC_MIN_ZOOM;
  const trafficMinZoom =
    rawZoom && /^\d+$/.test(rawZoom) && Number(rawZoom) <= 24 ? Number(rawZoom) : undefined;
  const apiBase = (runtime.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");
  const localQueriesOnly = mapConfig?.localQueriesOnly !== false;
  const online =
    !localQueriesOnly &&
    mapConfig?.onlineVectors &&
    mapConfig.hostedBasemapProvider === "openfreemap";
  // A legacy URL is not a provider grant. Keep managed paths and never send
  // a local installation to a different recipient if a custom URL is suspended.
  const legacyTiles = runtime.NEXT_PUBLIC_TILES_URL?.trim();
  const local =
    mapConfig?.selfHostedTilesUrl || (legacyTiles === "/tiles/data/world.json" ? legacyTiles : "");
  const hosted = online && !local && !legacyTiles;
  const tilesUrl = hosted ? "" : local || LOCAL_TILES_URL;
  const fallbackCoverage =
    online &&
    tilesUrl === LOCAL_TILES_URL &&
    tilesUrl === mapConfig?.selfHostedTilesUrl &&
    (!legacyTiles || legacyTiles === tilesUrl)
      ? mapConfig?.fallbackCoverage
      : undefined;

  return {
    ...(trafficMinZoom === undefined ? {} : { trafficMinZoom }),
    apiUrl: apiBase,
    localQueriesOnly,
    legacyTileOverride: Boolean(legacyTiles && legacyTiles !== mapConfig?.selfHostedTilesUrl),
    imagery: localQueriesOnly ? localImagery(mapConfig?.imagery) : mapConfig?.imagery,
    basemapUnavailable: hosted || local ? undefined : mapConfig ? "unconfigured" : "unconfirmed",
    mapStyleUrl: hosted ? "" : LOCAL_STYLE_URL,
    tilesUrl,
    basemapProvider: hosted ? "openfreemap" : "selfhosted",
    // This snapshot only selects tiles. The uncached revision check supplies
    // a fresh expiry in the API's clock before each hosted request group.
    ...(fallbackCoverage?.length &&
    mapConfig?.fallbackRevision &&
    (mapConfig.fallbackExpiresAt ?? 0) > 0
      ? {
          basemapFallback: {
            provider: "openfreemap",
            coverage: fallbackCoverage,
            revision: mapConfig.fallbackRevision,
          },
        }
      : {}),
    styleProvider: "openmapx",
    trafficTileUrlTemplate: localQueriesOnly ? "" : `${apiBase}/api/traffic/flow/{z}/{x}/{y}.png`,
    cyclOsmTileUrlTemplate: "",
    terrainDemTilejsonUrl: "",
    terrainDemTileUrlTemplate: "",
    terrainDemEncoding: "mapbox",
    terrainContourMode: "vector",
    terrainContourTilejsonUrl: "",
    terrainAttributionName: "",
    terrainAttributionUrl: "",
    martinBaseUrl: `${apiBase}/martin`,
    streetDetailTilesUrl: mapConfig?.streetDetailTilesUrl ?? "",
  };
}

function localImagery(imagery: ClientEnv["imagery"]): ClientEnv["imagery"] {
  return imagery?.available && imagery.endpoint === "maptiler" ? undefined : imagery;
}

/**
 * The same configuration without anything a hosted provider serves, for when
 * the API can no longer confirm that hosted access is still allowed. What this
 * installation serves itself does not depend on that answer and stays.
 */
export function withdrawHostedSources(env: ClientEnv): ClientEnv {
  const { basemapFallback: _withdrawn, ...local } = env;
  return {
    ...local,
    localQueriesOnly: true,
    imagery: localImagery(env.imagery),
    trafficTileUrlTemplate: "",
    ...(env.basemapProvider === "selfhosted"
      ? {}
      : {
          basemapUnavailable: "unconfirmed" as const,
          mapStyleUrl: LOCAL_STYLE_URL,
          tilesUrl: LOCAL_TILES_URL,
          basemapProvider: "selfhosted" as const,
        }),
  };
}
