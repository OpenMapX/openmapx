import { describe, expect, it } from "vitest";
import {
  classifyMobilityRules,
  normalizeAndClipMobilityGeometry,
} from "../src/mobility-context-geometry.js";

const bbox = { west: 0, south: 0, east: 10, north: 10 };

describe("mobility context geometry", () => {
  it("clips polygons deterministically while preserving holes", () => {
    const geometry = normalizeAndClipMobilityGeometry(
      {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [-2, -2],
              [12, -2],
              [12, 12],
              [-2, 12],
              [-2, -2],
            ],
            [
              [2, 2],
              [4, 2],
              [4, 4],
              [2, 4],
              [2, 2],
            ],
          ],
        ],
      },
      bbox,
    );
    expect(geometry?.type).toBe("MultiPolygon");
    expect(geometry?.coordinates[0]).toHaveLength(2);
    expect(geometry?.coordinates[0]?.[0]).toEqual([
      [0, 10],
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]);
  });

  it("rejects malformed geometry without affecting other features", () => {
    expect(
      normalizeAndClipMobilityGeometry(
        {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, "bad"],
              [1, 1],
              [0, 0],
            ],
          ],
        },
        bbox,
      ),
    ).toBeNull();
  });

  it("applies restriction precedence before explicit slow zones", () => {
    expect(
      classifyMobilityRules([
        {
          rideStartAllowed: true,
          rideEndAllowed: false,
          rideThroughAllowed: true,
          stationParking: true,
          maximumSpeedKph: 10,
        },
      ]),
    ).toEqual({ zoneClass: "no_parking", maximumSpeedKph: 10 });
    expect(
      classifyMobilityRules([
        {
          rideStartAllowed: true,
          rideEndAllowed: true,
          rideThroughAllowed: true,
          maximumSpeedKph: 10,
        },
      ]),
    ).toEqual({ zoneClass: "slow_zone", maximumSpeedKph: 10 });
  });
});

it("intersects a diagonal with the top edge before clamping to the corner", () => {
  // The segment crosses x=0 above the box at (0,12), then y=10 at (2,10).
  const geometry = normalizeAndClipMobilityGeometry(
    {
      type: "Polygon",
      coordinates: [
        [
          [-2, 14],
          [6, 6],
          [6, 14],
          [-2, 14],
        ],
      ],
    },
    bbox,
  );
  expect(geometry?.coordinates[0]).toContainEqual([2, 10]);
  expect(geometry?.coordinates[0]).not.toContainEqual([0, 10]);
});

it("does not promote a hole to a service area or return a zone inside its own exclusion", () => {
  const ring = [
    [-1, -1],
    [11, -1],
    [11, 11],
    [-1, 11],
    [-1, -1],
  ];
  const outer = [
    [-2, -2],
    [12, -2],
    [12, 12],
    [-2, 12],
    [-2, -2],
  ];
  for (const shell of [outer, [[1, "bad"]]]) {
    expect(
      normalizeAndClipMobilityGeometry({ type: "Polygon", coordinates: [shell, ring] }, bbox),
    ).toBeNull();
  }
});
