import { haversineDistance, type LngLat, type OfflineMapPackageManifest } from "@openmapx/core";
import { getDefaultOfflinePackageResolver, type OfflinePackageResolver } from "./packageResolver";

type Coverage = OfflineMapPackageManifest["coverage"];

/**
 * The downloaded area to open the map on without a connection: the closest one.
 * None when `view` lies in an area already; anywhere else the map is empty.
 */
export function offlineStartArea(
  { center, zoom }: { center: LngLat; zoom: number },
  resolver:
    | Pick<OfflinePackageResolver, "compatiblePackageIds" | "get" | "packageForCoordinate">
    | undefined = getDefaultOfflinePackageResolver(),
): Coverage | undefined {
  const shown = resolver?.packageForCoordinate(center)?.manifest.coverage;
  if (shown) return zoom < shown.minZoom ? shown : undefined;
  const distance = ({ bbox: { west, south, east, north } }: Coverage) =>
    haversineDistance(center, [(west + east) / 2, (south + north) / 2]);
  return resolver
    ?.compatiblePackageIds()
    .flatMap((id) => resolver.get(id)?.manifest.coverage ?? [])
    .sort((a, b) => distance(a) - distance(b))[0];
}
