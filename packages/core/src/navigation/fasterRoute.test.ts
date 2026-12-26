import { describe, expect, it } from "vitest";
import type { Route } from "../types/routing";
import {
  compareWithRouteAhead,
  FASTER_ROUTE_DEFAULTS,
  type FasterRouteOptions,
  pointAheadAwayFrom,
  selectFasterRoute,
} from "./fasterRoute";

// A straight west-east line at the equator; 0.001 deg lon is ~111 m, so these
// coordinates give round, easy-to-reason-about distances.
const lon = (m: number): number => m / 111_320;

const routeOf = (coords: [number, number][], duration: number): Route =>
  ({
    distance: 0,
    duration,
    geometry: coords,
    legs: [],
    steps: [],
    mode: "driving",
  }) as Route;

/** Current route: straight along the equator from 0 to 20 km. */
const current = routeOf(
  [
    [0, 0],
    [lon(10_000), 0],
    [lon(20_000), 0],
  ],
  1800,
);

/** Candidate that stays on the line (same corridor), just quicker. */
const sameCorridor = (duration: number) =>
  routeOf(
    [
      [lon(5_000), 0],
      [lon(20_000), 0],
    ],
    duration,
  );

/** Candidate that leaves the corridor after driving `divergeAfterM`. */
const divergent = (duration: number, divergeAfterM: number) =>
  routeOf(
    [
      [lon(5_000), 0],
      [lon(5_000 + divergeAfterM), 0],
      [lon(5_000 + divergeAfterM + 1_000), 0.009],
      [lon(20_000), 0],
    ],
    duration,
  );

const opts = (speedMps: number, travelledMeters = 0) => ({
  ...FASTER_ROUTE_DEFAULTS,
  speedMps,
  travelledMeters,
});

/** Both steps of a check, as the navigation screen runs them. */
function evaluateFasterRoute(
  followed: Route,
  alongMeters: number,
  remainingSeconds: number,
  candidates: Route[],
  options: FasterRouteOptions,
) {
  const { refreshed, divergent } = compareWithRouteAhead(followed, alongMeters, candidates);
  return { refreshed, faster: selectFasterRoute(divergent, remainingSeconds, options) };
}

describe("a faster route check", () => {
  it("treats a corridor-following candidate as an ETA refresh, not a switch", () => {
    const r = evaluateFasterRoute(current, 5_000, 1500, [sameCorridor(1400)], opts(30));
    expect(r.refreshed?.duration).toBe(1400);
    expect(r.faster).toBeNull();
  });

  it("takes the time of the road driven, not that of a road beside it", () => {
    const beside = (duration: number, metres: number) =>
      routeOf(
        [
          [lon(5_000), 0],
          [lon(5_100), lon(metres)],
          [lon(19_900), lon(metres)],
          [lon(20_000), 0],
        ],
        duration,
      );
    const service = beside(1200, 40);
    expect(compareWithRouteAhead(current, 5_000, [service])).toEqual({
      refreshed: null,
      divergent: [],
    });
    expect(
      compareWithRouteAhead(current, 5_000, [service, beside(1300, 10), sameCorridor(1400)])
        .refreshed?.duration,
    ).toBe(1400);
  });

  it("takes no time from a bypass that has all its points on the road driven", () => {
    const winding = routeOf(
      [
        [0, 0],
        [lon(1_000), 0],
        [lon(1_050), lon(40)],
        [lon(1_350), lon(40)],
        [lon(1_400), 0],
        [lon(5_000), 0],
      ],
      1200,
    );
    const bypass = routeOf(
      [
        [0, 0],
        [lon(1_000), 0],
        [lon(1_400), 0],
        [lon(5_000), 0],
      ],
      300,
    );
    const compare = (...candidates: Route[]) => compareWithRouteAhead(winding, 0, candidates);
    expect(compare(bypass)).toEqual({ refreshed: null, divergent: [] });
    expect(compare(bypass, { ...winding, duration: 1100 }).refreshed?.duration).toBe(1100);
  });

  it("proposes a divergent candidate that saves enough time", () => {
    // Baseline 4500 s, candidate 3600 s -> saves 900 s (20%). Diverges 2 km
    // ahead; at 30 m/s the lead requirement is 1800 m.
    const r = evaluateFasterRoute(current, 5_000, 4500, [divergent(3600, 2_000)], opts(30));
    expect(r.faster).not.toBeNull();
    expect(r.faster?.savedSeconds).toBe(900);
    expect(r.faster?.divergenceMeters).toBeCloseTo(2_000, -2);
  });

  it("rejects a saving under the absolute floor", () => {
    // 240 s saved on a 1000 s remainder: clears the 15% ratio floor, but not 300 s.
    const r = evaluateFasterRoute(current, 5_000, 1000, [divergent(760, 2_000)], opts(30));
    expect(r.faster).toBeNull();
  });

  it("rejects a saving under the ratio floor", () => {
    // 360 s saved (over the 300 s floor) on a 5400 s remainder = 6.7%.
    const r = evaluateFasterRoute(current, 5_000, 5400, [divergent(5040, 2_000)], opts(30));
    expect(r.faster).toBeNull();
  });

  it("rejects a divergence the driver cannot reach in time", () => {
    // Diverges 300 m ahead; at 30 m/s the requirement is 1800 m.
    const r = evaluateFasterRoute(current, 5_000, 4500, [divergent(3600, 300)], opts(30));
    expect(r.faster).toBeNull();
  });

  it("applies the distance floor when stationary in traffic", () => {
    // Stopped: speed-derived lead is 0, so the 200 m floor governs. 300 m clears it.
    const r = evaluateFasterRoute(current, 5_000, 4500, [divergent(3600, 300)], opts(0));
    expect(r.faster).not.toBeNull();
  });

  it("counts the way driven since the candidates were asked for", () => {
    // The candidate leaves 2 km ahead of where it was asked for. 300 m later,
    // less than the 1800 m of lead are left.
    const r = evaluateFasterRoute(current, 5_000, 4500, [divergent(3600, 2_000)], opts(30, 300));
    expect(r.faster).toBeNull();
  });

  it("measures the lead to the junction, not to the first point past it", () => {
    // 300 m to the turn-off, about 1.7 km to the next vertex, 1200 m of lead.
    const r = evaluateFasterRoute(current, 5_000, 4500, [divergent(3600, 300)], opts(20));
    expect(r.faster).toBeNull();
  });

  it("compares divergent candidates with the active route ETA", () => {
    // A fresh same-corridor answer must not make the active route look like the
    // fastest newly fetched candidate. The active route still has 4500 s left,
    // so the divergent candidate saves 900 s and qualifies.
    const r = evaluateFasterRoute(
      current,
      5_000,
      4500,
      [sameCorridor(3800), divergent(3600, 2_000)],
      opts(30),
    );
    expect(r.refreshed?.duration).toBe(3800);
    expect(r.faster?.savedSeconds).toBe(900);
  });

  it("picks the fastest of several divergent candidates", () => {
    const r = evaluateFasterRoute(
      current,
      5_000,
      4500,
      [divergent(3600, 2_000), divergent(3000, 2_000)],
      opts(30),
    );
    expect(r.faster?.route.duration).toBe(3000);
  });

  it("returns nothing for an empty candidate list", () => {
    const r = evaluateFasterRoute(current, 5_000, 4500, [], opts(30));
    expect(r).toEqual({ refreshed: null, faster: null });
  });

  it("does not throw on a degenerate current geometry", () => {
    const degenerate = routeOf([[0, 0]], 100);
    expect(() =>
      evaluateFasterRoute(degenerate, 0, 100, [sameCorridor(90)], opts(10)),
    ).not.toThrow();
  });
});

describe("a faster route check — shortcuts that hug the corridor", () => {
  // A route that overshoots to 12 km, doubles back to 6 km, then runs to 20 km.
  // Every point of it lies on the same straight line, which is exactly what a
  // missed-turn reroute or a service-road loop looks like: a candidate cutting
  // it out is nowhere more than a few metres off the corridor laterally.
  const doublesBack = routeOf(
    [
      [0, 0],
      [lon(12_000), 0],
      [lon(6_000), 0],
      [lon(20_000), 0],
    ],
    3600,
  );

  /** Straight through, skipping the doubling-back. */
  const shortcut = (duration: number) =>
    routeOf(
      [
        [0, 0],
        [lon(4_000), 0],
        [lon(8_000), 0],
        [lon(20_000), 0],
      ],
      duration,
    );

  it("offers the shortcut, branching where the skip begins", () => {
    const r = evaluateFasterRoute(doublesBack, 0, 3600, [shortcut(2400)], opts(30));
    expect(r.faster).not.toBeNull();
    expect(r.faster?.savedSeconds).toBe(1200);
    // The corridor turns back at 12 km, so that is the true branch. The skip is
    // only visible at the 20 km vertex — the first whose corridor projection
    // jumps — so the branch is reported at the 8 km vertex before it. Under-
    // stating it is the safe direction: it can only make the lead-time gate
    // stricter, never propose a turn the driver has already passed.
    expect(r.faster?.divergenceMeters).toBeCloseTo(8_000, -2);
    expect(r.faster?.divergenceMeters ?? 0).toBeLessThan(12_000);

    expect(r.refreshed).toBeNull();
  });

  it("takes no time from a candidate that skips the end of a road driven twice", () => {
    const outAndBack = routeOf(
      [
        [0, 0],
        [lon(5_000), 0],
        [lon(10_000), 0],
        [lon(5_000), 0],
      ],
      1200,
    );
    const straightThere = routeOf(
      [
        [0, 0],
        [lon(5_000), 0],
      ],
      400,
    );
    const r = evaluateFasterRoute(outAndBack, 0, 1200, [straightThere], opts(30));
    expect(r).toEqual({ refreshed: null, faster: null });
  });

  it.each([
    ["a little ahead of", 4_501],
    ["a little behind", 4_499.95],
  ])("takes the time of a road driven twice when the answer starts %s the driver", (_, start) => {
    const outAndBack = (from: number, duration: number) =>
      routeOf(
        [
          [lon(from), 0],
          [lon(10_000), 0],
          [0, 0],
        ],
        duration,
      );
    const r = evaluateFasterRoute(
      outAndBack(0, 1200),
      4_500,
      930,
      [outAndBack(start, 1000)],
      opts(30),
    );
    expect(r.refreshed?.duration).toBe(1000);
    expect(r.faster).toBeNull();
  });

  it("takes no time from a candidate that drives a stretch twice", () => {
    const r = evaluateFasterRoute(current, 0, 1800, [doublesBack], opts(30));
    expect(r).toEqual({ refreshed: null, faster: null });
  });

  it("still treats a genuinely coincident candidate as the same corridor", () => {
    const identical = routeOf(
      [
        [0, 0],
        [lon(12_000), 0],
        [lon(6_000), 0],
        [lon(20_000), 0],
      ],
      3400,
    );
    const r = evaluateFasterRoute(doublesBack, 0, 3600, [identical], opts(30));
    expect(r.refreshed?.duration).toBe(3400);
    expect(r.faster).toBeNull();
  });
});

describe("pointAheadAwayFrom", () => {
  const winding = routeOf(
    [
      [0, 0],
      [lon(2_000), -0.02],
      [lon(5_000), 0],
      [lon(8_000), -0.005],
      [lon(10_000), -0.01],
      [lon(20_000), 0],
    ],
    1800,
  );
  const straight = routeOf(
    [
      [0, 0],
      [lon(20_000), 0],
    ],
    1500,
  );

  it("finds the point ahead that is furthest from the other route", () => {
    expect(pointAheadAwayFrom(winding, 6_000, straight)).toEqual([lon(10_000), -0.01]);
  });

  it("finds none where both follow the same road", () => {
    expect(pointAheadAwayFrom(current, 5_000, sameCorridor(1400))).toBeNull();
  });
});
