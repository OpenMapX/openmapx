import { expect, it } from "vitest";
import { placeListBounds } from "./placeListBounds";

it("keeps all places visible regardless of list order", () => {
  const places = [
    { lng: 170, lat: -2 },
    { lng: -170, lat: 50 },
    { lng: 30, lat: 48 },
    { lng: -140, lat: 0 },
  ];
  expect(placeListBounds(places)).toEqual([30, -2, 220, 50]);
  expect(placeListBounds(places.toReversed())).toEqual([30, -2, 220, 50]);
});

it("keeps ordinary bounds for a tie and treats both names of the date line as one longitude", () => {
  const at = (lng: number) => ({ lng, lat: 5 });
  expect(placeListBounds([-120, 0, 120].map(at))).toEqual([-120, 5, 120, 5]);
  expect(placeListBounds([-180, 180].map(at))).toEqual([180, 5, 180, 5]);
  expect(placeListBounds([])).toBeNull();
});
