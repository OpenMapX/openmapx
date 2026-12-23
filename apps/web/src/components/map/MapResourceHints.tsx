import maplibrePackage from "maplibre-gl/package.json";
import { mapLibreWorkerUrl } from "@/lib/maplibreWorkerUrl";
import { openMapXStyleUrl } from "@/lib/mapStyleAssets";
import { loadClientEnv } from "@/lib/serverClientEnv";

/**
 * Starts the downloads the map waits for together with the page's scripts,
 * rather than after those have run.
 */
export async function MapResourceHints() {
  const env = await loadClientEnv();
  const hostedTiles = env.basemapProvider === "openfreemap" && !env.tilesUrl;

  return (
    <>
      <link
        rel="preload"
        as="fetch"
        crossOrigin="anonymous"
        href={openMapXStyleUrl("light")}
        media="(prefers-color-scheme: light)"
      />
      <link
        rel="preload"
        as="fetch"
        crossOrigin="anonymous"
        href={openMapXStyleUrl("dark")}
        media="(prefers-color-scheme: dark)"
      />
      {/* Preloading a worker as such is not supported everywhere. As plain data it
          reaches the HTTP cache, which the worker is then started from. */}
      <link
        rel="preload"
        as="fetch"
        crossOrigin="anonymous"
        fetchPriority="low"
        href={mapLibreWorkerUrl(maplibrePackage.version)}
      />
      {hostedTiles && (
        <link rel="preconnect" crossOrigin="anonymous" href="https://tiles.openfreemap.org" />
      )}
    </>
  );
}
