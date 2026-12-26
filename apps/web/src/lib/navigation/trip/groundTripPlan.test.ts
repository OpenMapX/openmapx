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
const routeWithLegs = (legs: number) =>
  ({
    geometry: [
      [8.05, 50],
      [8.31, 50],
    ],
    legs: Array.from({ length: legs }, () => ({})),
  }) as unknown as Route;
const native = {
  navigationAuthority: "native" as const,
  destinationWaypoints: [],
  routeOptions: {} as never,
  journey,
  parkingLeg: false,
  route: routeWithLegs(3),
  mode: "driving" as const,
};

describe("groundTripPlan", () => {
  it("uses the page's own trip in the browser", () => {
    const destinationWaypoints: [number, number][] = [
      [1, 1],
      [2, 2],
    ];
    const routeOptions = { avoidTolls: false } as never;
    const plan = groundTripPlan(
      { ...native, navigationAuthority: "browser", destinationWaypoints, routeOptions },
      true,
    );
    expect(plan?.waypoints).toBe(destinationWaypoints);
    expect(plan?.options).toBe(routeOptions);
  });

  it("reads the stops, entrances and options of an app trip from its journey", () => {
    expect(groundTripPlan(native, true)).toEqual({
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

  it("leaves out the stops a rerouted app trip has passed", () => {
    expect(groundTripPlan({ ...native, route: routeWithLegs(1) }, false)?.waypoints).toEqual([
      [8.05, 50],
      [8.3, 50],
    ]);
  });

  it("keeps every stop when the legs do not say how many are ahead", () => {
    const { legs: _, ...route } = routeWithLegs(1);
    expect(groundTripPlan({ ...native, route: route as Route }, false)?.waypoints).toHaveLength(4);
  });

  it("ends a trip led to a car park there", () => {
    expect(
      groundTripPlan({ ...native, parkingLeg: true, route: routeWithLegs(2) }, false)?.waypoints,
    ).toEqual([
      [8.05, 50],
      [8.21, 50],
      [8.31, 50],
    ]);
  });

  it("knows nothing before the app has sent the trip", () => {
    expect(groundTripPlan({ ...native, journey: null }, false)).toBeNull();
    expect(groundTripPlan({ ...native, route: null }, false)).toBeNull();
  });
});
