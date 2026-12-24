import type { LngLat } from "@openmapx/core";
import { expect, it } from "vitest";
import { routeGaps } from "./routeGaps";

const start: LngLat = [13, 52];
const end: LngLat = [13.5, 52];
const none = { start: null, end: null };

it("measures how far a route begins and ends from its places", () => {
  const gaps = routeGaps([start, end], [13, 52.01], [13.6, 52]);
  expect(gaps.start?.metres).toBeCloseTo(1112, -1);
  expect(gaps.start?.line).toEqual([[13, 52.01], start]);
  expect(gaps.end?.metres).toBeCloseTo(6846, -2);
  expect(gaps.end?.line).toEqual([end, [13.6, 52]]);
});

it("speaks up from 300 metres", () => {
  expect(routeGaps([start, end], start, [13.5, 52.0026]).end).toBeNull();
  expect(routeGaps([start, end], start, [13.5, 52.0028]).end).not.toBeNull();
});

it("leaves out what is not planned yet", () => {
  expect(routeGaps([start, end], null, null)).toEqual(none);
  expect(routeGaps(undefined, start, end)).toEqual(none);
  expect(routeGaps([], start, end)).toEqual(none);
});
