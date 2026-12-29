import { type BBox, geoJsonBBox, type LngLat } from "@openmapx/core";
import { lineOnMap, pointNear } from "./routeOnMap";

const width = (box: BBox | null) => (box ? box[2] - box[0] : Infinity);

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
  // with no common anchor, since each polygon stays in its original position.
  const east = display([180, 0]);
  if (width(east.box) < 180) return east;
  const west = display([-180, 0]);
  if (width(west.box) < 180) return west;
  const closer = width(west.box) < width(east.box) ? west : east;
  const separate = display();
  return width(closer.box) < width(separate.box) ? closer : separate;
}
