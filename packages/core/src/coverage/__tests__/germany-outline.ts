import type { CoveragePolygon } from "../regions";

/**
 * A coarse outline of Germany, in the shape of a Geofabrik `.poly`. Prague
 * lies inside Germany's bounding box but outside this outline.
 */
export const GERMANY_OUTLINE: CoveragePolygon = {
  outer: [
    [
      [8.6, 54.9],
      [11.0, 54.5],
      [14.2, 53.9],
      [14.4, 53.3],
      [14.7, 52.1],
      [15.0, 51.1],
      [14.3, 50.9],
      [12.5, 50.4],
      [12.1, 50.3],
      [13.8, 48.8],
      [13.0, 47.5],
      [10.2, 47.3],
      [7.6, 47.6],
      [8.2, 48.97],
      [6.4, 49.5],
      [6.1, 50.7],
      [5.9, 51.0],
      [6.2, 51.9],
      [7.0, 52.3],
      [7.1, 53.3],
      [8.6, 54.9],
    ],
  ],
  exclusions: [],
};
