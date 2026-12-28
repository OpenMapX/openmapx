import {
  type LngLat,
  OFFLINE_PACKAGE_MAX_AREA_SQUARE_DEGREES,
  type OfflinePackageBbox,
} from "@openmapx/core";

/** Below this, in degrees, two edges are the same one. */
const EDGE_TOLERANCE = 1e-6;

export interface PickedArea {
  /** What to download, within one turn of the globe. Null where the server's map covers none of it. */
  bbox: OfflinePackageBbox | null;
  /** Whether that is less than what was picked. */
  partial: boolean;
  tooLarge: boolean;
}

/** The part of a picked area that the server can prepare: it refuses one that leaves its map. */
export function pickArea(
  picked: OfflinePackageBbox,
  coverage: OfflinePackageBbox | undefined,
): PickedArea {
  if (!coverage) return { bbox: picked, partial: false, tooLarge: isTooLarge(picked) };
  // A map that shows the 180th meridian counts its longitudes on past it.
  const turn =
    360 * Math.round((coverage.west + coverage.east - picked.west - picked.east) / (2 * 360));
  const allAround = picked.east - picked.west >= 360;
  const bbox = {
    west: allAround ? coverage.west : Math.max(picked.west + turn, coverage.west),
    south: Math.max(picked.south, coverage.south),
    east: allAround ? coverage.east : Math.min(picked.east + turn, coverage.east),
    north: Math.min(picked.north, coverage.north),
  };
  if (bbox.west >= bbox.east || bbox.south >= bbox.north)
    return { bbox: null, partial: false, tooLarge: false };
  const smaller = (part: number, whole: number) => part < whole - EDGE_TOLERANCE;
  return {
    bbox,
    partial:
      smaller(bbox.east - bbox.west, picked.east - picked.west) ||
      smaller(bbox.north - bbox.south, picked.north - picked.south),
    tooLarge: isTooLarge(bbox),
  };
}

function isTooLarge({ west, south, east, north }: OfflinePackageBbox): boolean {
  return (east - west) * (north - south) > OFFLINE_PACKAGE_MAX_AREA_SQUARE_DEGREES;
}

/** Far enough out to start with a town and its surroundings instead of a few streets. */
const MAX_START_ZOOM = 10;

/** Where the picker opens: around the last map view, or on the server's map if that lies elsewhere. */
export function pickerStart(
  view: { center: LngLat; zoom: number },
  coverage: OfflinePackageBbox | undefined,
): { center: LngLat; zoom: number } | { bounds: [LngLat, LngLat] } {
  const [lng, lat] = view.center;
  if (
    coverage &&
    (lng < coverage.west || lng > coverage.east || lat < coverage.south || lat > coverage.north)
  )
    return {
      bounds: [
        [coverage.west, coverage.south],
        [coverage.east, coverage.north],
      ],
    };
  return { center: view.center, zoom: Math.min(view.zoom, MAX_START_ZOOM) };
}
