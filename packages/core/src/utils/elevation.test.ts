import { describe, expect, it } from "vitest";
import {
  buildElevationProfile,
  buildElevationProfileFromApi,
  computeElevationStats,
  computeGrades,
  downsampleLTTB,
  measureTrack,
} from "./elevation";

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

  it("preserves exact sample addition order across neighboring stretches", () => {
    const { profile } = measureTrack([
      [
        [0, 0, 1.4],
        [0, 0.0003, 0.2],
        [0, 0.0004, -0.1],
        [0, 0.001, 0],
      ],
    ]);
    expect(profile).not.toBeNull();
    expect(profile?.points[0]?.elevation).toBe((1.4 + 0.2 + -0.1) / 3);
    expect(profile?.stats.maxElevation).toBe(0);
    expect(profile?.stats.totalDescent).toBe(0);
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

  it("handles small inputs and targetCount < 3", () => {
    const points = [0, 1, 2, 3, 4].map((i) => ({
      distance: i * 100,
      elevation: 100 + i * 10,
      lngLat: [8, 50 + i * STEP] as [number, number],
    }));
    expect(downsampleLTTB(points, 5)).toBe(points);
    expect(downsampleLTTB(points, 2)).toEqual([points[0], points[4]]);
  });
});

describe("computeElevationStats", () => {
  it("does not smooth inputs with 3 or fewer points and smooths longer inputs without mutating them", () => {
    expect(computeElevationStats([])).toEqual({
      totalAscent: 0,
      totalDescent: 0,
      maxElevation: 0,
      minElevation: 0,
      averageGrade: 0,
      maxGrade: 0,
    });

    const three = [
      { distance: 0, elevation: 100, lngLat: [8, 50] as [number, number] },
      { distance: 100, elevation: 130, lngLat: [8, 50.001] as [number, number] },
      { distance: 200, elevation: 100, lngLat: [8, 50.002] as [number, number] },
    ];
    expect(computeElevationStats(three)).toEqual({
      totalAscent: 30,
      totalDescent: 30,
      maxElevation: 130,
      minElevation: 100,
      averageGrade: 15,
      maxGrade: 30,
    });

    // 4 points triggers the 3-point moving average: [115, 110, 110, 100]
    const four = [
      ...three,
      { distance: 300, elevation: 100, lngLat: [8, 50.003] as [number, number] },
    ];
    const snapshot = four.map((p) => ({ ...p }));
    expect(computeElevationStats(four)).toEqual({
      totalAscent: 0,
      totalDescent: 15,
      maxElevation: 115,
      minElevation: 100,
      averageGrade: 0,
      maxGrade: 10,
    });
    expect(four).toEqual(snapshot);
  });
});

describe("buildElevationProfile and buildElevationProfileFromApi", () => {
  it("interpolates identically across duplicate vertices, bounds, and unsorted apiPoints", () => {
    const geometry: [number, number][] = [
      [8, 50],
      [8, 50.01],
      [8, 50.01],
      [8, 50.02],
    ];
    const sorted = [
      { distance: -50, elevation: 100 },
      { distance: 0, elevation: 110 },
      { distance: 500, elevation: 120 },
      { distance: 1500, elevation: 130 },
      { distance: 5000, elevation: 140 },
    ];
    const unsorted = [3, 1, 4, 0, 2].map((index) => sorted[index]).filter((p) => p !== undefined);

    const fromSorted = buildElevationProfileFromApi(geometry, sorted);
    const fromUnsorted = buildElevationProfileFromApi(geometry, unsorted);
    expect(fromUnsorted.points[0]?.lngLat).toEqual(fromSorted.points[3]?.lngLat);
    expect(fromUnsorted.points[1]?.lngLat).toEqual(fromSorted.points[1]?.lngLat);
    expect(fromUnsorted.points[2]?.lngLat).toEqual(fromSorted.points[4]?.lngLat);
    expect(fromUnsorted.points[3]?.lngLat).toEqual(fromSorted.points[0]?.lngLat);
    expect(fromUnsorted.points[4]?.lngLat).toEqual(fromSorted.points[2]?.lngLat);

    const inline = buildElevationProfile(geometry, [100, 120, 140], 1000);
    expect(inline.points).toHaveLength(3);
    expect(inline.points[0]?.lngLat).toEqual([8, 50]);
    expect(inline.points[2]?.lngLat[1]).toBeGreaterThan(50.015);
    expect(buildElevationProfile([], [100, 120], 1000).points).toEqual([]);
  });
});

describe("computeGrades", () => {
  it("preserves empty-input and zero-distance behavior", () => {
    expect(computeGrades([])).toEqual([0]);
    expect(
      computeGrades([
        { distance: 0, elevation: 100, lngLat: [8, 50] },
        { distance: 0, elevation: 120, lngLat: [8, 50] },
        { distance: 200, elevation: 130, lngLat: [8, 50.002] },
      ]),
    ).toEqual([0, 0, 5]);
  });
});
