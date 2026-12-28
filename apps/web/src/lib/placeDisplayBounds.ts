import {
  type AreaGeometry,
  areaRadius,
  type BBox,
  bboxAroundPoint,
  geoJsonBBox,
  type Place,
} from "@openmapx/core";

/** Parts of an area with a wider gap between them, in degrees, are not shown together. */
const MAX_GAP = 5;

const size = ([west, south, east, north]: BBox) => (east - west) * (north - south);

const isNear = (a: BBox, b: BBox) =>
  Math.max(a[0] - b[2], b[0] - a[2], a[1] - b[3], b[1] - a[3]) <= MAX_GAP;

const enclosing = (a: BBox, b: BBox): BBox => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];

/**
 * The extent to show for an area: its largest part and everything around it.
 * A box around all of France or New Zealand is as wide as the world, since both
 * have islands on the other side of it.
 */
export function boundaryDisplayBounds(
  boundary: AreaGeometry | null,
  boundingBox?: BBox,
): BBox | undefined {
  if (!boundary) return boundingBox;
  if (boundary.type === "Polygon") return boundingBox ?? geoJsonBBox(boundary) ?? undefined;
  const [largest, ...others] = boundary.coordinates
    .map((coordinates) => geoJsonBBox({ type: "Polygon", coordinates }))
    .filter((box) => box !== null)
    .sort((a, b) => size(b) - size(a));
  if (!largest) return boundingBox;

  let extent = largest;
  let rest = others;
  let grown: boolean;
  // Each part taken in can bring another one near, as in a chain of islands.
  do {
    grown = false;
    const far: BBox[] = [];
    for (const box of rest) {
      if (isNear(extent, box)) {
        extent = enclosing(extent, box);
        grown = true;
      } else far.push(box);
    }
    rest = far;
  } while (grown);
  return extent;
}

/** Search frames the location together with the provider's extent. For a country, wait for the outline. */
export function searchDisplayBounds(place: Place): BBox | undefined {
  const { coordinates, boundingBox, category, rawCategory, id } = place;
  if (category === "region" && rawCategory?.endsWith("country")) return undefined;
  if (boundingBox) {
    // The extent and the position can come from different providers.
    const [lng, lat] = coordinates;
    const [west, south, east, north] = boundingBox;
    return [Math.min(west, lng), Math.min(south, lat), Math.max(east, lng), Math.max(north, lat)];
  }
  if (category !== "region" || !(id.startsWith("osm:node/") || id.startsWith("coordinate:")))
    return undefined;
  const radius = areaRadius({ type: category, rawCategory });
  if (radius === undefined) return undefined;
  const { west, south, east, north } = bboxAroundPoint(coordinates, radius);
  return [west, south, east, north];
}
