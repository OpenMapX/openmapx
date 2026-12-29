import type { BBox } from "@openmapx/core";

/** Longitude in the copy of the map nearest the reference point. */
export function longitudeNear(lng: number, reference: number): number {
  return lng + 360 * Math.round((reference - lng) / 360);
}

/** Frame a set of places regardless of their order or which side of the date line they are on. */
export function placeListBounds(places: readonly { lat: number; lng: number }[]): BBox | null {
  if (!places.length) return null;
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const { lng, lat } of places) {
    west = Math.min(west, lng);
    east = Math.max(east, lng);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }
  // Shared routes can already have been laid out in a particular copy of the map.
  if (east - west <= 180 || west < -180 || east > 180) return [west, south, east, north];

  // Leave the largest gap between consecutive longitudes outside the view.
  // Start with the gap across the date line so a tie keeps the ordinary bounds.
  let gap = west + 360 - east;
  let previous = west;
  for (const lng of places.map((p) => p.lng).sort((a, b) => a - b)) {
    if (lng - previous > gap) {
      gap = lng - previous;
      west = lng;
      east = previous + 360;
    }
    previous = lng;
  }
  return [west, south, east, north];
}
