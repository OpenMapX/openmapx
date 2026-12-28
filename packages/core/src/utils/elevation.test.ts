import { describe, expect, it } from "vitest";
import { downsampleLTTB, measureTrack } from "./elevation";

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
    expect(profile?.stats).toMatchObject({
      totalAscent: 200,
      totalDescent: 180,
      maxElevation: 300,
      minElevation: 100,
    });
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
        [9, 51, 510],
        [9, 51 + STEP, 520],
      ],
    ]);
    expect(distance).toBeCloseTo(222, 0);
    expect(
      profile?.points.map(({ distance, elevation }) => [Math.round(distance), elevation]),
    ).toEqual([
      [0, 100],
      [111, 110],
      [111, 510],
      [222, 520],
    ]);
    expect(profile?.stats).toMatchObject({ totalAscent: 20, averageGrade: 9, maxGrade: 9 });
  });

  it("has the same heights from the end to the start", () => {
    // 65 m in 5 m steps: averaged anew from its end, its two stretches would swap their lengths.
    const recording = Array.from({ length: 14 }, (_, i) => [8, 50 + i * 0.000045, 100 + i]);
    const lines = [
      recording,
      [
        [9, 51, 510],
        [9, 51 + STEP, 520],
      ],
    ];
    const there = measureTrack(lines);
    const back = measureTrack(lines, true);
    expect(back.distance).toBe(there.distance);
    expect(back.profile?.points[0]).toEqual({
      distance: 0,
      elevation: 520,
      lngLat: [9, 51 + STEP],
    });
    expect(back.profile?.points.map((point) => point.elevation)).toEqual(
      there.profile?.points.map((point) => point.elevation).reverse(),
    );
    const { totalAscent, totalDescent, averageGrade } = there.profile?.stats ?? {};
    expect(totalAscent).toBeGreaterThan(0);
    expect(back.profile?.stats).toMatchObject({
      totalAscent: totalDescent,
      totalDescent: totalAscent,
      averageGrade: 0,
    });
    expect(averageGrade).toBeGreaterThan(0);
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

describe("downsampleLTTB", () => {
  it.each([1, 300, 599])("keeps a peak at sample %i", (peak) => {
    const points = Array.from({ length: 601 }, (_, i) => ({
      distance: i * 30,
      elevation: i === peak ? 500 : 100,
      lngLat: [8, 50 + i / 1000] as [number, number],
    }));
    const sampled = downsampleLTTB(points, 100);
    expect(sampled).toHaveLength(100);
    expect(new Set(sampled).size).toBe(100);
    expect(sampled).toContain(points[peak]);
  });
});
