import { computeProgress, type LngLat } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { trackDuration, trackRoute, trackWay } from "./trackRoute";

const plan = { mode: "walking", duration: 3_600, endLabel: "End of the track" } as const;
const way = (...lines: GeoJSON.Position[][]) => trackWay({ name: "Hike", lines });

describe("trackWay", () => {
  it("leads through every line to the end of the track", () => {
    const whole = way(
      [
        [8, 50, 100],
        [8, 50.01, 110],
        [8, 50.01, 110],
      ],
      [
        [8, 50.011],
        [8, 50.02],
      ],
    );
    expect(whole?.geometry).toEqual([
      [8, 50],
      [8, 50.01],
      [8, 50.011],
      [8, 50.02],
    ]);
    expect(whole?.distance).toBeCloseTo(2_224, 0);
  });

  it("does not make up a way between parts that lie far apart", () => {
    const first = [
      [8, 50],
      [8, 50.01],
    ];
    const second = [
      [8, 50.11],
      [8, 50.12],
    ];
    expect(way(first, second)).toBeNull();
    // Two points of one line may be as far apart as they like.
    expect(way([...first, ...second])).not.toBeNull();
  });

  it("is none for a point or for a few steps, which would end where they start", () => {
    expect(way([[8, 50]])).toBeNull();
    expect(
      way([
        [8, 50],
        [8, 50],
      ]),
    ).toBeNull();
    expect(
      way([
        [8, 50],
        [8, 50.0001],
        [8, 50],
      ]),
    ).toBeNull();
    // The gap between two short lines does not make a track of them.
    expect(
      way(
        [
          [8, 50],
          [8, 50.0001],
        ],
        [
          [8, 50.004],
          [8, 50.0041],
        ],
      ),
    ).toBeNull();
  });
});

describe("trackRoute", () => {
  it("has its end after the whole round where a track returns to its start", () => {
    const start: LngLat = [8, 50];
    const round = way([start, [8.01, 50], [8.01, 50.01], start]);
    if (!round) throw new Error("no way");
    const route = trackRoute(round, plan);
    expect(route.steps.map(({ instruction }) => instruction)).toEqual(["", "End of the track"]);
    const { currentStepIndex, distanceToNextManeuver } = computeProgress(route, 0);
    expect(currentStepIndex).toBe(0);
    expect(distanceToNextManeuver).toBeCloseTo(route.distance, 3);
  });
});

describe("trackDuration", () => {
  const hours = (...args: Parameters<typeof trackDuration>) => trackDuration(...args) / 3_600;

  it("follows the standard for hiking signposts on foot", () => {
    expect(hours("walking", 8_000, undefined)).toBe(2);
    // 2 h ahead and 3 h up and down.
    expect(hours("walking", 8_000, { totalAscent: 600, totalDescent: 500 })).toBe(4);
  });

  it("counts only the climbs by bike", () => {
    expect(hours("cycling", 32_000, { totalAscent: 500, totalDescent: 500 })).toBe(2.5);
  });
});
