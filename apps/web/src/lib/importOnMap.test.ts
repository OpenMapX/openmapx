import { featureCollection, geometryCollection, lineString, point, polygon } from "@turf/helpers";
import { expect, it } from "vitest";
import { importOnMap } from "./importOnMap";

it.each([1, -1])("keeps long tracks inside the tiled world copies (direction %i)", (sign) => {
  const track = lineString([
    [-0.4 * sign, 51.47],
    [60 * sign, 55],
    [139.78 * sign, 35.55],
    [-160 * sign, 45],
    [-122.38 * sign, 37.62],
  ]);
  const { box } = importOnMap(featureCollection([track]));
  if (!box) throw new Error("Missing bounds");
  expect(box[0]).toBeGreaterThanOrEqual(-540);
  expect(box[2]).toBeLessThanOrEqual(540);
  expect(box[2] - box[0]).toBeCloseTo(238.02);
});

it("frames each half of a split polygon together without stretching its rings", () => {
  const split: GeoJSON.MultiPolygon = {
    type: "MultiPolygon",
    coordinates: [
      [
        [
          [179, 0],
          [180, 0],
          [180, 2],
          [179, 0],
        ],
      ],
      [
        [
          [-180, 0],
          [-179, 0],
          [-180, 2],
          [-180, 0],
        ],
      ],
    ],
  };
  // KML MultiGeometry converts to a collection of separate polygons.
  const parts = split.coordinates.map((rings) => polygon(rings));
  expect(importOnMap(featureCollection(parts)).box).toEqual([179, 0, 181, 2]);
  const collection = geometryCollection(parts.map((part) => part.geometry));
  expect(importOnMap(featureCollection([collection])).box).toEqual([179, 0, 181, 2]);
  const data = featureCollection([geometryCollection([split])]);
  const { box, geojson } = importOnMap(data);
  expect(box).toEqual([179, 0, 181, 2]);
  expect(geojson.features[0]?.geometry).toMatchObject({
    geometries: [
      {
        coordinates: [
          split.coordinates[0],
          [
            [
              [180, 0],
              [181, 0],
              [180, 2],
              [180, 0],
            ],
          ],
        ],
      },
    ],
  });
  expect(split.coordinates[1]?.[0]?.[0]).toEqual([-180, 0]);
});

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

it("draws the track next to a western polygon without changing the source", () => {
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
  expect(box).toEqual([179, 0, 182, 3]);
  expect(area.geometry.coordinates[0]?.[0]).toEqual([-179, 0]);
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
