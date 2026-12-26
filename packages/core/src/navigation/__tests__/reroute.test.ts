import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import {
  remainingWaypoints,
  shouldReroute,
  shouldRerouteForClosure,
  updateOffRouteScore,
  visitedRouteMeters,
} from "../reroute";
import { asRouteMatcher, snapPreparedRoute } from "../routeMatcher";

const opts = {
  thresholdMeters: 45,
  scoreThreshold: 10,
  backoffBaseMs: 3_000,
  backoffMaxMs: 120_000,
};

describe("updateOffRouteScore", () => {
  it("resets to 0 when back on route", () => {
    expect(updateOffRouteScore(8, false, true, false, 5, 5)).toBe(0);
  });

  it("adds 2 per fix while moving off route", () => {
    expect(updateOffRouteScore(0, true, true, false, 60, undefined)).toBe(2);
  });

  it("adds only 1 per fix while slow/stopped off route", () => {
    expect(updateOffRouteScore(0, true, false, false, 60, undefined)).toBe(1);
  });

  it("adds an extra point when heading the wrong way", () => {
    expect(updateOffRouteScore(0, true, true, true, 60, undefined)).toBe(3);
  });

  it("ignores stationary jitter (tiny deviation change while stopped)", () => {
    expect(updateOffRouteScore(4, true, false, false, 60.2, 60)).toBe(4);
  });
});

describe("shouldReroute", () => {
  it("is false below the score threshold", () => {
    expect(shouldReroute(9, null, opts.backoffBaseMs, 0, opts)).toBe(false);
  });

  it("is true at the threshold with no prior reroute", () => {
    expect(shouldReroute(10, null, opts.backoffBaseMs, 0, opts)).toBe(true);
  });

  it("respects the back-off window since the last reroute", () => {
    expect(shouldReroute(10, 1_000, 5_000, 4_000, opts)).toBe(false); // 3 s < 5 s
    expect(shouldReroute(10, 1_000, 5_000, 7_000, opts)).toBe(true); // 6 s > 5 s
  });
});

describe("shouldRerouteForClosure", () => {
  it("triggers when a new closure is ahead and backoff has cleared", () => {
    expect(shouldRerouteForClosure(true, null, 5_000, 0)).toBe(true);
  });

  it("does not trigger when there is no new closure ahead", () => {
    expect(shouldRerouteForClosure(false, null, 5_000, 0)).toBe(false);
  });

  it("respects the backoff window (same as off-route reroute)", () => {
    expect(shouldRerouteForClosure(true, 1_000, 5_000, 4_000)).toBe(false); // 3 s < 5 s
    expect(shouldRerouteForClosure(true, 1_000, 5_000, 7_000)).toBe(true); // 6 s > 5 s
  });

  it("does not trigger when backoff has cleared but there is no new closure", () => {
    // Already-known filtering is the caller's responsibility (engine-level): the
    // engine passes closureAhead=false when every closure in the list is in the
    // knownClosureIdsRef baseline. The pure function just sees no closure → false.
    expect(shouldRerouteForClosure(false, 0, 5_000, 10_000)).toBe(false);
  });
});

describe("visitedRouteMeters", () => {
  it("goes by the position where progress does not say what was visited", () => {
    expect(visitedRouteMeters({ alongMeters: 900, visitedMeters: 400 })).toBe(400);
    expect(visitedRouteMeters({ alongMeters: 900 })).toBe(900);
    expect(visitedRouteMeters(null)).toBe(0);
  });
});

describe("remainingWaypoints", () => {
  // Due-east line; 0.001° ≈ 111 m at the equator.
  const geometry: [number, number][] = [
    [0, 0],
    [0.001, 0],
    [0.002, 0],
    [0.003, 0],
  ];

  it("re-anchors the origin for a simple A→B route", () => {
    const wps = remainingWaypoints(
      geometry,
      [
        [0, 0],
        [0.003, 0],
      ],
      [0.0015, 0],
      150,
    );
    expect(wps).toEqual([
      [0.0015, 0],
      [0.003, 0],
    ]);
  });

  it("drops passed intermediate stops but always keeps the destination", () => {
    // Mids at ~111 m and ~222 m; we're ~150 m along → the first is behind us.
    const dest: [number, number][] = [
      [0, 0],
      [0.001, 0],
      [0.002, 0],
      [0.003, 0],
    ];
    const wps = remainingWaypoints(geometry, dest, [0.0015, 0], 150);
    expect(wps).toEqual([
      [0.0015, 0],
      [0.002, 0],
      [0.003, 0],
    ]);
  });
});

describe("remainingWaypoints ordered occurrences", () => {
  const origin: LngLat = [0, 0];
  const a: LngLat = [0.02, 0];
  const b: LngLat = [0.01, 0];
  const destination: LngLat = [0.03, 0];
  const from: LngLat = [0.0175, 0.002];
  const retraced = [origin, b, a, b, destination];
  const itinerary = [origin, a, b, destination];

  for (const prepared of [false, true]) {
    describe(prepared ? "prepared geometry" : "raw geometry", () => {
      it.each([
        [1500, [from, a, b, destination]],
        [2500, [from, b, destination]],
        [3500, [from, destination]],
        [10000, [from, destination]],
      ])("keeps itinerary occurrences at %im", (alongMeters, expected) => {
        const geometry = structuredClone(retraced);
        const waypoints = structuredClone(itinerary);
        expect(
          remainingWaypoints(
            prepared ? asRouteMatcher(geometry) : geometry,
            waypoints,
            from,
            alongMeters,
          ),
        ).toEqual(expected);
        expect(geometry).toEqual(retraced);
        expect(waypoints).toEqual(itinerary);
      });

      it("retains a later repeated stop after its earlier visit", () => {
        const geometry = [origin, a, b, a, destination];
        expect(
          remainingWaypoints(prepared ? asRouteMatcher(geometry) : geometry, geometry, from, 2500),
        ).toEqual([from, b, a, destination]);
        expect(
          remainingWaypoints(prepared ? asRouteMatcher(geometry) : geometry, geometry, from, 3500),
        ).toEqual([from, a, destination]);
      });

      it("preserves consecutive equal-coordinate stops ahead of progress", () => {
        expect(
          remainingWaypoints(
            prepared ? asRouteMatcher(retraced) : retraced,
            [origin, a, a, b, destination],
            from,
            1500,
          ),
        ).toEqual([from, a, a, b, destination]);
      });

      it("drops an intermediate stop exactly at its occurrence boundary", () => {
        const straight = [origin, b, a, destination];
        const boundary = snapPreparedRoute(asRouteMatcher(straight), b).alongMeters;
        expect(
          remainingWaypoints(
            prepared ? asRouteMatcher(straight) : straight,
            straight,
            from,
            boundary,
          ),
        ).toEqual([from, a, destination]);
      });
    });
  }
});
