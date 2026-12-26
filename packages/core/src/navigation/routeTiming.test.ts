import { describe, expect, it } from "vitest";
import type { LngLat } from "../types/geometry";
import type { Route } from "../types/routing";
import { cumulativeDistances, distanceAtVertex } from "./deadReckon";
import { routeTimingFrom, withRouteTiming } from "./routeTiming";
import type { NavProgress } from "./types";

const A: LngLat = [7, 50];
const B: LngLat = [7, 50.01];
const C: LngLat = [7, 50.02];
const D: LngLat = [7, 50.03];

/** A route through `points` whose step to each next point takes the given seconds. */
function routeOf(points: LngLat[], seconds: number[]): Route {
  const cum = cumulativeDistances(points);
  return {
    mode: "driving",
    geometry: points,
    legs: [],
    distance: distanceAtVertex(cum, points.length - 1),
    duration: seconds.reduce((sum, value) => sum + value, 0),
    steps: seconds.map((duration, i) => ({
      instruction: "Continue",
      distance: distanceAtVertex(cum, i + 1) - distanceAtVertex(cum, i),
      duration,
      coordinates: points.slice(i, i + 2),
    })),
  };
}

const followed = routeOf([A, B, C, D], [100, 100, 100]);
const atB = distanceAtVertex(cumulativeDistances(followed.geometry), 1);

const progressAt = (alongMeters: number, durationRemaining: number) =>
  ({
    alongMeters,
    currentStepIndex: 1,
    distanceRemaining: 1234,
    durationRemaining,
    etaEpochMs: 1_000_000 + durationRemaining * 1000,
  }) as NavProgress;

describe("withRouteTiming", () => {
  // Asked for at B: the first stretch from there now takes 400 seconds.
  const timing = routeTimingFrom(routeOf([B, C, D], [400, 100]), atB);

  it("takes the remaining time and the arrival from the newer answer", () => {
    expect(withRouteTiming(progressAt(atB, 200), followed, timing)).toMatchObject({
      durationRemaining: 500,
      etaEpochMs: 1_500_000,
      currentStepIndex: 1,
      distanceRemaining: 1234,
    });
  });

  it("leaves a delay behind once its stretch has been driven", () => {
    const halfway = withRouteTiming(progressAt(atB * 1.5, 150), followed, timing);
    expect(halfway.durationRemaining).toBeCloseTo(300, 0);
    const after = withRouteTiming(progressAt(atB * 2, 100), followed, timing);
    expect(after.durationRemaining).toBeCloseTo(100, 0);
  });

  it("keeps only the times of the answer", () => {
    expect(timing.remaining.map(([, seconds]) => Math.round(seconds))).toEqual([500, 100, 0]);
  });

  it("counts down evenly by an answer that names no steps", () => {
    const plain = routeTimingFrom({ ...routeOf([B, C, D], [400, 100]), steps: [] }, atB);
    const remaining = [1, 2, 3].map(
      (share) => withRouteTiming(progressAt(atB * share, 200), followed, plain).durationRemaining,
    );
    expect(remaining.map(Math.round)).toEqual([500, 250, 0]);
  });

  it("ends at the destination", () => {
    const end = withRouteTiming(progressAt(atB * 3, 0), followed, timing);
    expect(end.durationRemaining).toBeCloseTo(0, 5);
  });
});
