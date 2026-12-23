import { describe, expect, it } from "vitest";
import {
  clampViewportBoundingBox,
  coverageOverlaps,
  normalizeViewportBoundingBox,
  parsePositiveRadius,
  parseViewportBounds,
  parseWgs84BoundingBox,
  parseWgs84Point,
  parseWgs84PointList,
} from "../geospatial";

describe("shared geospatial input validation", () => {
  it.each([
    ["non-finite longitude", Number.POSITIVE_INFINITY, 0],
    ["longitude below range", -180.01, 0],
    ["longitude above range", 180.01, 0],
    ["latitude below range", 0, -90.01],
    ["latitude above range", 0, 90.01],
  ])("rejects a point with %s", (_label, lng, lat) => {
    expect(parseWgs84Point(lng, lat)).toBeNull();
  });

  it("accepts numeric strings but can constrain latitude for radius calculations", () => {
    expect(parseWgs84Point("13.4", "52.5")).toEqual([13.4, 52.5]);
    expect(parseWgs84Point(0, 89, { maxAbsLatitude: 85 })).toBeNull();
  });

  it.each([
    ["reversed latitude", { west: 10, south: 5, east: 11, north: 4 }],
    ["reversed longitude", { west: 11, south: 4, east: 10, north: 5 }],
    ["out-of-range coordinate", { west: -181, south: 4, east: 10, north: 5 }],
    ["excessive latitude span", { west: 0, south: 0, east: 5, north: 31 }],
    ["excessive longitude span", { west: 0, south: 0, east: 61, north: 5 }],
    ["excessive area", { west: 0, south: 0, east: 40, north: 25 }],
  ])("rejects a bbox with %s", (_label, bbox) => {
    expect(
      parseWgs84BoundingBox(bbox, {
        maxLatitudeSpan: 30,
        maxLongitudeSpan: 60,
        maxArea: 900,
      }),
    ).toBeNull();
  });

  it("returns a canonical west/south/east/north tuple", () => {
    expect(
      parseWgs84BoundingBox(
        { west: "13.3", south: "52.4", east: "13.5", north: "52.6" },
        { maxLatitudeSpan: 30, maxLongitudeSpan: 60, maxArea: 900 },
      ),
    ).toEqual([13.3, 52.4, 13.5, 52.6]);
  });

  it("validates positive bounded radii", () => {
    expect(parsePositiveRadius(undefined, { defaultValue: 500, max: 2_000 })).toBe(500);
    expect(parsePositiveRadius(-1, { defaultValue: 500, max: 2_000 })).toBeNull();
    expect(parsePositiveRadius(2_001, { defaultValue: 500, max: 2_000 })).toBeNull();
    expect(parsePositiveRadius("2000", { defaultValue: 500, max: 2_000 })).toBe(2_000);
  });

  it("validates every point and enforces operation-specific list bounds", () => {
    expect(
      parseWgs84PointList(
        [
          [13.4, 52.5],
          [13.5, 52.6],
        ],
        { min: 2, max: 3 },
      ),
    ).toEqual([
      [13.4, 52.5],
      [13.5, 52.6],
    ]);
    expect(parseWgs84PointList([[13.4, 52.5]], { min: 2, max: 3 })).toBeNull();
    expect(
      parseWgs84PointList(
        [
          [13.4, 52.5],
          [13.5, 52.6],
          [13.6, 52.7],
          [13.7, 52.8],
        ],
        { min: 2, max: 3 },
      ),
    ).toBeNull();
    expect(
      parseWgs84PointList(
        [
          [13.4, 52.5],
          [Number.NaN, 52.6],
        ],
        { min: 2, max: 3 },
      ),
    ).toBeNull();
  });
});

describe("clampViewportBoundingBox", () => {
  const limits = { maxLatitudeSpan: 30, maxLongitudeSpan: 60, maxArea: 900 };

  it("clamps a world-scale viewport around its centre instead of rejecting it", () => {
    const box = clampViewportBoundingBox({ west: -540, south: -85, east: 540, north: 85 }, limits);
    expect(box).not.toBeNull();
    const [w, s, e, n] = box as [number, number, number, number];
    expect(e - w).toBeCloseTo(Math.sqrt(900 * 2));
    expect(n - s).toBeCloseTo(Math.sqrt(900 / 2));
    expect((w + e) / 2).toBeCloseTo(0);
    expect((s + n) / 2).toBeCloseTo(0);
  });

  it.each([
    [170, -170],
    [170, -160],
    [165, -175],
  ])("treats a crossing from %s to %s like the same unwrapped viewport", (west, east) => {
    const box = { west, south: 0, east, north: 1 };
    const clamped = clampViewportBoundingBox(box, limits);
    expect(clamped).toEqual(clampViewportBoundingBox({ ...box, east: east + 360 }, limits));
    expect(clamped?.some((value) => Math.abs(value) === 180)).toBe(true);
  });

  it("wraps world-copy longitudes and keeps the wider side of an antimeridian crossing", () => {
    const box = clampViewportBoundingBox({ west: 170, south: -45, east: 200, north: -35 }, limits);
    expect(box).toEqual([-180, -45, -160, -35]);
  });

  it("shrinks an oversized area proportionally and keeps in-limit boxes untouched", () => {
    expect(clampViewportBoundingBox({ west: 5, south: 47, east: 15, north: 55 }, limits)).toEqual([
      5, 47, 15, 55,
    ]);
    const europe = clampViewportBoundingBox({ west: -20, south: 35, east: 40, north: 70 }, limits);
    expect(europe).not.toBeNull();
    const [w, s, e, n] = europe as [number, number, number, number];
    expect((e - w) * (n - s)).toBeLessThanOrEqual(900.0001);
    expect((w + e) / 2).toBeCloseTo(10);
    expect((s + n) / 2).toBeCloseTo(52.5);
  });

  it("rejects non-finite input only", () => {
    expect(clampViewportBoundingBox({ west: "x", south: 1, east: 2, north: 3 }, limits)).toBeNull();
  });
});

describe("normalizeViewportBoundingBox", () => {
  it("returns an ordered WGS84 viewport exactly as given", () => {
    expect(
      normalizeViewportBoundingBox({ west: "6.07", south: "50.769", east: "6.098", north: 50.786 }),
    ).toEqual([6.07, 50.769, 6.098, 50.786]);
  });

  it("gives a reversed box the extent it really covers", () => {
    const box = normalizeViewportBoundingBox({ west: 5, south: 1, east: 4.9, north: 0 });
    expect(box).toEqual([-180, 0, 4.9, 1]);
  });

  it("shifts a world copy back and keeps the whole world", () => {
    const copy = normalizeViewportBoundingBox({ west: 366, south: 50, east: 367, north: 51 });
    expect(copy?.map((edge) => Math.round(edge))).toEqual([6, 50, 7, 51]);
    expect(normalizeViewportBoundingBox({ west: -540, south: -95, east: 540, north: 95 })).toEqual([
      -180, -90, 180, 90,
    ]);
  });

  it("rejects a missing edge and an empty box", () => {
    expect(normalizeViewportBoundingBox({ west: 5, south: 1, east: 6 })).toBeNull();
    expect(normalizeViewportBoundingBox({ west: 5, south: 1, east: 5, north: 2 })).toBeNull();
    expect(normalizeViewportBoundingBox({ west: 5, south: 2, east: 6, north: 2 })).toBeNull();
  });
});

it("keeps crossing and world-copy viewport longitudes separate from WGS84 points", () => {
  for (const east of [-170, 190]) {
    expect(parseViewportBounds({ west: 170, south: 0, east, north: 1 })).toEqual([170, 0, east, 1]);
  }
  for (const west of ["", "3km", "0x12", "Infinity"]) {
    expect(parseViewportBounds({ west, south: 0, east: 1, north: 1 })).toBeNull();
  }
  expect(parseWgs84Point(" +1.25e1 ", "-.5")).toEqual([12.5, -0.5]);
  expect(parseWgs84Point(0, 91, { maxAbsLatitude: 120 })).toBeNull();
});

it("selects transit providers on overlap but not edge or corner contact", () => {
  expect(coverageOverlaps([0, 0, 1, 1], [1, 0.5, 2, 2])).toBe(false);
  expect(coverageOverlaps([0, 0, 1, 1], [1, 1, 2, 2])).toBe(false);
  expect(coverageOverlaps([0, 0, 1, 1], [-1, -1, 0.1, 0.1])).toBe(true);
});
