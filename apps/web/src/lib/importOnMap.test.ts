import { featureCollection, geometryCollection, lineString, point, polygon } from "@turf/helpers";
import { expect, it } from "vitest";
import { importOnMap } from "./importOnMap";

it("keeps a date line crossing short even in a file with a track at Greenwich", () => {
  const local = lineString([
    [-1, 52],
    [1, 52],
  ]);
  const path = lineString([
    [179, 2, 4],
    [-179, 3, 5],
  ]);
  const feature = geometryCollection([path.geometry, local.geometry]);
  const { geojson } = importOnMap(featureCollection([feature]));
  expect(geojson.features[0]?.geometry).toEqual({
    type: "GeometryCollection",
    geometries: [
      lineString([
        [179, 2, 4],
        [181, 3, 5],
      ]).geometry,
      local.geometry,
    ],
  });
});

it("chooses the closer copy for waypoints in a file that also crosses Greenwich", () => {
  const local = lineString([
    [-1, 52],
    [1, 52],
  ]);
  const path = lineString([
    [179, 2],
    [-179, 3],
  ]);
  const feature = geometryCollection([path.geometry, local.geometry, point([-179, 3]).geometry]);
  const { box } = importOnMap(featureCollection([feature]));
  if (!box) throw new Error("Missing bounds");
  expect(box[2] - box[0]).toBe(182);
});

it("draws the track next to a western polygon without moving the polygon", () => {
  const path = lineString([
    [179, 2],
    [-179, 3],
  ]);
  const area = polygon([
    [
      [-179, 0],
      [-178, 0],
      [-178, 1],
      [-179, 0],
    ],
  ]);
  const source = featureCollection([geometryCollection([path.geometry, area.geometry])]);
  const { box } = importOnMap(source);
  expect(box).toEqual([-181, 0, -178, 3]);
});

it("does not fold a track that travels through Greenwich or change a polygon's interior", () => {
  const path = lineString([
    [-175, 0],
    [0, 0],
    [170, 0],
  ]);
  const area = polygon([
    [
      [-179, 0],
      [179, 0],
      [179, 1],
      [-179, 0],
    ],
  ]);
  const source = featureCollection([geometryCollection([path.geometry, area.geometry])]);
  const { geojson, box } = importOnMap(source);
  expect(geojson).toEqual(source);
  expect(box).toEqual([-179, 0, 179, 1]);
});
