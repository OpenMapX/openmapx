import type { BBox } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { boundaryDisplayBounds } from "./placeDisplayBounds";

const square = ([west, south, east, north]: BBox) => [
  [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ],
];
const extentOf = (...parts: BBox[]) =>
  boundaryDisplayBounds({ type: "MultiPolygon", coordinates: parts.map(square) });

describe("boundaryDisplayBounds", () => {
  it("leaves out islands on the other side of the world", () => {
    const mainland: BBox = [-5, 42, 8, 51];
    const corsica: BBox = [8.5, 41, 9.5, 43];
    const polynesia: BBox = [-150, -18, -149, -17];
    expect(extentOf(polynesia, corsica, mainland)).toEqual([-5, 41, 9.5, 51]);
  });

  it("follows a chain of islands", () => {
    const [hawaii, maui, oahu]: BBox[] = [
      [-156, 19, -154, 21],
      [-160.5, 21, -160, 21.5],
      [-165, 22, -164.5, 22.5],
    ];
    expect(extentOf(oahu as BBox, maui as BBox, hawaii as BBox)).toEqual([-165, 19, -154, 22.5]);
  });

  it("does not reach across the 180th meridian", () => {
    expect(extentOf([166, -47, 179, -34], [-177, -45, -176, -43])).toEqual([166, -47, 179, -34]);
  });

  it("takes a single polygon as it is and answers nothing for an empty one", () => {
    expect(boundaryDisplayBounds({ type: "Polygon", coordinates: square([6, 50, 7, 51]) })).toEqual(
      [6, 50, 7, 51],
    );
    expect(boundaryDisplayBounds({ type: "Polygon", coordinates: [[]] })).toBeUndefined();
  });
});
