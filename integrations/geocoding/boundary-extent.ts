import { type AreaGeometry, type BBox, geoJsonBBox } from "@openmapx/core";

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
export function boundaryExtent(boundary: AreaGeometry): BBox | undefined {
  const polygons = boundary.type === "Polygon" ? [boundary.coordinates] : boundary.coordinates;
  const [largest, ...others] = polygons
    .map((coordinates) => geoJsonBBox({ type: "Polygon", coordinates }))
    .filter((box) => box !== null)
    .sort((a, b) => size(b) - size(a));
  if (!largest) return undefined;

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
