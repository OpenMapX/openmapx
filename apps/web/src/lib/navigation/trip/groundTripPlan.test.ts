import type { JourneyIntent, Route } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { groundTripPlan } from "./groundTripPlan";

const stops = [
  { lng: 8, lat: 50, label: "Home" },
  { lng: 8.1, lat: 50, label: "Bakery" },
  { lng: 8.2, lat: 50, place: { placeId: "osm:node/1", routingEntrance: [8.21, 50] } },
  { lng: 8.3, lat: 50, label: "Museum" },
] as JourneyIntent["waypoints"];
const journey: JourneyIntent = {
  version: 2,
  mode: "driving",
  waypoints: stops,
  avoidTolls: true,
  avoidFerries: true,
};
// A route without legs, which a routing service may leave out.
const route = {
  geometry: [
    [8.05, 50],
    [8.31, 50],
  ],
} as unknown as Route;
const trip = {
  journey,
  parkingLeg: false,
  route,
  stopCount: 3,
  mode: "driving" as const,
};

describe("groundTripPlan", () => {
  it("reads the stops, entrances and options from the journey of the trip", () => {
    expect(groundTripPlan(trip, true)).toEqual({
      waypoints: [
        [8.05, 50],
        [8.1, 50],
        [8.21, 50],
        [8.3, 50],
      ],
      options: expect.objectContaining({
        avoidHighways: false,
        avoidTolls: true,
        avoidFerries: true,
        avoidClosures: true,
      }),
    });
  });

  it("leaves out the stops a rerouted trip has passed", () => {
    expect(groundTripPlan({ ...trip, stopCount: 1 }, false)?.waypoints).toEqual([
      [8.05, 50],
      [8.3, 50],
    ]);
  });

  it("ends a trip led to a car park there", () => {
    expect(groundTripPlan({ ...trip, parkingLeg: true, stopCount: 2 }, false)?.waypoints).toEqual([
      [8.05, 50],
      [8.21, 50],
      [8.31, 50],
    ]);
  });

  it("knows nothing before the trip is known", () => {
    expect(groundTripPlan({ ...trip, journey: null }, false)).toBeNull();
    expect(groundTripPlan({ ...trip, route: null }, false)).toBeNull();
  });
});
