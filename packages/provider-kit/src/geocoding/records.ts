import type { BBox } from "@openmapx/core";
import { latLngOrNull } from "@openmapx/core/coordinates";
import { ProviderPayloadError } from "@openmapx/integration-framework/provider-execution";

/** A WGS84 `[lng, lat]` pair in range, or null. */
export function lngLatOrNull(lng: unknown, lat: unknown): [number, number] | null {
  const position = latLngOrNull(lat, lng);
  return position ? [position.lng, position.lat] : null;
}

/**
 * A `[west, south, east, north]` extent in range, or undefined. One of an area on
 * both sides of the 180th meridian spans the whole world and says nothing of it.
 */
export function boundingBoxOf(extent: readonly unknown[] = []): BBox | undefined {
  const [west, south, east, north] = extent;
  const southWest = lngLatOrNull(west, south);
  const northEast = lngLatOrNull(east, north);
  if (!southWest || !northEast) return undefined;
  const [width, height] = [northEast[0] - southWest[0], northEast[1] - southWest[1]];
  return width >= 0 && width <= 180 && height >= 0 ? [...southWest, ...northEast] : undefined;
}

/**
 * The geocoder records that can be shown: coordinates in range and a
 * non-empty label. Others are dropped; when records came back but none can be
 * shown, the payload is invalid.
 */
export function usableGeocoderRecords<T>(
  records: readonly T[],
  read: (record: T) => { coordinates: [number, number] | null; label: string | null | undefined },
  what: string,
): Array<{ record: T; coordinates: [number, number] }> {
  const usable = records.flatMap((record) => {
    const { coordinates, label } = read(record);
    return coordinates && label?.trim() ? [{ record, coordinates }] : [];
  });
  if (records.length > 0 && usable.length === 0) {
    throw new ProviderPayloadError(`${what}: no usable records`);
  }
  return usable;
}
