import { type BBox, geoJsonBBox, type LngLat } from "@openmapx/core";
import { lineOnMap, pointNear, worldOffset } from "./routeOnMap";

const width = (box: BBox | null) => (box ? box[2] - box[0] : Infinity);

// MapLibre tiles the central world and one copy either side. An anchor
// near ±360 can push the far end of a long track outside all three.
function displayWidth(box: BBox | null) {
  return box && box[0] >= -540 && box[2] <= 540 ? width(box) : Infinity;
}

function project(geometry: GeoJSON.Geometry, anchor?: LngLat): GeoJSON.Geometry {
  switch (geometry.type) {
    case "Point":
      return { ...geometry, coordinates: pointNear(geometry.coordinates, anchor) };
    case "MultiPoint":
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((point) => pointNear(point, anchor)),
      };
    case "LineString":
      return { ...geometry, coordinates: lineOnMap(geometry.coordinates, anchor) };
    case "MultiLineString":
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((line) => lineOnMap(line, anchor)),
      };
    case "MultiPolygon":
      // Files cut at the date line can have one polygon on each side.
      // Move each part as a whole, including holes, never individual vertices.
      if (!anchor) return geometry;
      return {
        ...geometry,
        coordinates: geometry.coordinates.map((rings) => {
          const box = geoJsonBBox({ type: "Polygon", coordinates: rings });
          if (!box || width(box) >= 180) return rings;
          const offset = worldOffset((box[0] + box[2]) / 2, anchor[0]);
          if (!offset) return rings;
          return rings.map((ring) =>
            ring.map((point) =>
              point[0] === undefined ? point : point.with(0, point[0] + offset),
            ),
          );
        }),
      };
    case "GeometryCollection":
      return { ...geometry, geometries: geometry.geometries.map((g) => project(g, anchor)) };
    default:
      // A polygon can deliberately enclose the long way around.
      return geometry;
  }
}

/** Draw disconnected segments and waypoints together across the date line. */
export function importOnMap(geojson: GeoJSON.FeatureCollection) {
  const box = geoJsonBBox(geojson);
  if (!box || width(box) <= 180) return { geojson, box };

  function display(anchor?: LngLat) {
    const features = geojson.features.map((feature) => ({
      ...feature,
      geometry: project(feature.geometry, anchor),
    }));
    const data = { ...geojson, features };
    return { geojson: data, box: geoJsonBBox(data) };
  }

  // A local crossing fits on one side. For wider files compare both copies
  // with no common anchor. Prefer unshifted tracks for equal spans.
  const east = display([180, 0]);
  if (displayWidth(east.box) < 180) return east;
  const west = display([-180, 0]);
  if (displayWidth(west.box) < 180) return west;
  const closer = displayWidth(west.box) < displayWidth(east.box) ? west : east;
  const separate = display();
  if (displayWidth(closer.box) < displayWidth(separate.box)) return closer;
  // For a track winding around the globe several times, keep all its points.
  return Number.isFinite(displayWidth(separate.box)) ? separate : { geojson, box };
}
