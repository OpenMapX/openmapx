import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { assert, expect, it } from "vitest";
import { mergeTransitRefresh } from "./transitRefresh";

function legAt(itinerary: TripItinerary, index: number) {
  const leg = itinerary.legs[index];
  assert.isDefined(leg);
  return leg;
}

const current = {
  legs: [
    {
      mode: "walking",
      from: { name: "Home", lng: 0, lat: 0 },
      to: { name: "Stop", stopId: "a", lng: 0.002, lat: 0 },
      geometry: {
        type: "LineString",
        coordinates: [
          [0.001, 0.001],
          [0.002, 0],
        ],
      },
      steps: [{ instruction: "LEFT", distanceMeters: 200 }],
    },
    { mode: "bus", tripId: "selected", from: { stopId: "a" }, to: { stopId: "b" } },
  ],
} as TripItinerary;
it("keeps a repaired active walking path during live timetable refresh", () => {
  const next = structuredClone(current);
  legAt(next, 0).geometry.coordinates = [
    [0, 0],
    [0.002, 0],
  ];
  const merged = mergeTransitRefresh(current, next, 0, 1);
  expect(merged?.itinerary.legs[0]?.geometry).toBe(legAt(current, 0).geometry);
  expect(merged?.resetWalk).toBe(false);
});
it("resets the walk gate when a refreshed platform changes the walking target", () => {
  const next = structuredClone(current);
  legAt(next, 0).to.lng = 0.003;
  const merged = mergeTransitRefresh(current, next, 0, 1);
  expect(merged?.resetWalk).toBe(true);
  expect(merged?.itinerary.legs[0]?.to.lng).toBe(0.003);
});
it("tells when the active ride runs after all, and not for any other update", () => {
  const cancelled = structuredClone(current);
  legAt(cancelled, 1).cancelled = true;
  const reinstated = (from: TripItinerary, to: TripItinerary, legIndex: number) =>
    mergeTransitRefresh(from, to, legIndex, 0)?.reinstated;
  expect(reinstated(cancelled, current, 1)).toBe(true);
  expect(reinstated(cancelled, current, 0)).toBe(false);
  expect(reinstated(current, cancelled, 1)).toBe(false);
  expect(reinstated(cancelled, cancelled, 1)).toBe(false);
  expect(reinstated(current, structuredClone(current), 1)).toBe(false);
});
it("does not accept a different selected vehicle", () => {
  const next = structuredClone(current);
  legAt(next, 1).tripId = "other";
  expect(mergeTransitRefresh(current, next, 0, 0)).toBeNull();
});
