import type { OfflineMapPackageManifest } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import type { OfflinePackageBbox } from "@/lib/offlineAreas";

/**
 * Frame an offline package extent. Camera framing needs neither a parsed
 * stylesheet nor loaded tiles, so it can run as soon as the map exists.
 */
export function fitPackageBbox(
  map: Pick<maplibregl.Map, "fitBounds">,
  bbox: OfflinePackageBbox,
  options: maplibregl.FitBoundsOptions,
): void {
  map.fitBounds(
    [
      [bbox.west, bbox.south],
      [bbox.east, bbox.north],
    ],
    options,
  );
}

/** Show an area as a whole, or as much of it as fits from where its map begins. */
export function showPackage(
  map: Pick<maplibregl.Map, "fitBounds" | "getZoom" | "setZoom">,
  { bbox, minZoom }: OfflineMapPackageManifest["coverage"],
): void {
  fitPackageBbox(map, bbox, { padding: 20, duration: 0 });
  if (map.getZoom() < minZoom) map.setZoom(minZoom);
}
