import { describe, expect, it } from "vitest";
import { measureTrack } from "./elevation";

/** About 111 m of latitude per step. */
const STEP = 0.001;

describe("measureTrack", () => {
  it("measures the length and the climbs of a planned track", () => {
    const { distance, profile } = measureTrack([
      [100, 150, 200, 260, 300, 240, 180, 120].map((height, i) => [8, 50 + i * STEP, height]),
    ]);
    expect(distance).toBeCloseTo(778, 0);
    expect(profile?.points).toHaveLength(8);
    expect(profile?.points.at(-1)).toEqual({
      distance: expect.closeTo(778, 0),
      elevation: 120,
      lngLat: [8, 50.007],
    });
    expect(profile?.stats.totalAscent).toBeGreaterThan(100);
  });

  it("does not add up the noise of a recording", () => {
    // Level ground walked at 1.1 m a second, its height read as 99 or 101 m.
    const line = Array.from({ length: 2000 }, (_, i) => [8, 50 + i / 100_000, 100 + (-1) ** i]);
    expect(measureTrack([line]).profile?.stats.totalAscent).toBeLessThan(10);
  });

  it("leaves out the way between two lines", () => {
    const { distance, profile } = measureTrack([
      [
        [8, 50, 100],
        [8, 50 + STEP, 110],
      ],
      [
        [9, 51, 110],
        [9, 51 + STEP, 120],
      ],
    ]);
    expect(distance).toBeCloseTo(222, 0);
    expect(profile?.points.map((point) => Math.round(point.distance))).toEqual([0, 111, 222]);
  });

  it.each([
    ["no heights", undefined],
    ["the same height everywhere", 0],
  ])("has no profile for a track with %s", (_name, height) => {
    const line = [0, 1, 2].map((i) => [
      8,
      50 + i * STEP,
      ...(height === undefined ? [] : [height]),
    ]);
    expect(measureTrack([line])).toEqual({
      distance: expect.closeTo(222, 0),
      profile: null,
    });
  });
});
