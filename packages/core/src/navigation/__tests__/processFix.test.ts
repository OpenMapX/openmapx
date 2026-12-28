import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import type { Route, RouteLeg } from "../../types/routing";
import { cumulativeDistances, distanceAtVertex, positionAt } from "../deadReckon";
import { navOptionsForMode } from "../options";
import { processFix } from "../processFix";
import { remainingWaypoints, visitedRouteMeters } from "../reroute";
import { prepareRouteMatcher } from "../routeMatcher";
import { simulatePositions } from "../simulatePositions";
import type { FixInput, NavTickResult, NavTickState } from "../types";
import { MAX_SPOKEN_CUES } from "../voiceCue";

const geometry: [number, number][] = [
  [0, 0],
  [0.002, 0],
  [0.004, 0],
];

const route = {
  distance: 444,
  duration: 60,
  geometry,
  legs: [],
  mode: "driving",
  steps: [
    { instruction: "Head east", distance: 222, duration: 30, coordinates: geometry.slice(0, 2) },
    { instruction: "Arrive", distance: 222, duration: 30, coordinates: geometry.slice(1, 3) },
  ],
} as unknown as Route;

const opts = navOptionsForMode("driving");
const emptyState: NavTickState = {
  offRouteScore: 0,
  lastRerouteAtMs: null,
  rerouteBackoffMs: 0,
  spokenCues: [],
};

describe("processFix speed fallback", () => {
  const longGeometry: [number, number][] = [
    [0, 0],
    [0.1, 0],
  ];
  const cum = cumulativeDistances(longGeometry);
  const longRoute = {
    ...route,
    geometry: longGeometry,
    distance: distanceAtVertex(cum, 1),
    steps: [],
  };

  function driver() {
    let state = emptyState;
    return (alongMeters: number, timestampMs: number, extra: Partial<FixInput> = {}) => {
      const result = processFix(
        longRoute,
        {
          coords: positionAt(longGeometry, cum, alongMeters).point,
          timestampMs,
          accuracy: 20,
          speed: null,
          ...extra,
        },
        state,
        opts,
      );
      state = result.nextState;
      return result.progress?.speedMps;
    };
  }

  it("estimates steady motorway speed through alternating position noise", () => {
    const fix = driver();
    for (let i = 0; i < 24; i++) {
      const speed = fix(3000 + 30 * i + (i % 2 ? 20 : -20), i * 1000);
      if (i >= 8) {
        expect(speed).toBeGreaterThan(24);
        expect(speed).toBeLessThan(36);
      }
    }
  });

  it("downweights an accepted but inaccurate position jump", () => {
    const fix = driver();
    for (let i = 0; i < 10; i++) fix(3000 + 30 * i, i * 1000, { accuracy: 5 });
    const speed = fix(3500, 10_000, { accuracy: 200 });
    expect(speed).toBeGreaterThan(25);
    expect(speed).toBeLessThan(35);
    expect(fix(3330, 11_000, { accuracy: 5 })).toBeCloseTo(30, 0);
  });

  it("takes a reported stop immediately instead of filtering it", () => {
    const fix = driver();
    fix(3000, 1000, { speed: 30 });
    expect(fix(3030, 2000, { speed: 0 })).toBe(0);
  });

  it("does not invent motion when reported stops alternate with missing speed", () => {
    const fix = driver();
    for (let i = 0; i < 24; i++) {
      const speed = fix(3000 + (i % 2 ? 20 : -20), i * 1000, { speed: i % 2 ? null : 0 });
      expect(speed).toBeLessThan(2);
    }
  });

  it.each([5, 20])(
    "preserves a reported stop through missing speed at %s m accuracy",
    (accuracy) => {
      const fix = driver();
      for (let i = 0; i < 12; i++) fix(3000 + 30 * i, i * 1000, { speed: 30, accuracy });
      fix(3360, 12_000, { speed: 0, accuracy });
      for (let i = 13; i <= 24; i++) expect(fix(3360, i * 1000, { accuracy })).toBeLessThan(2);
    },
  );

  it("lets position evidence replace an old reported stop when moving again", () => {
    const fix = driver();
    fix(3000, 0, { speed: 0 });
    let speed: number | undefined;
    for (let i = 1; i <= 10; i++) speed = fix(3000 + 30 * i, i * 1000);
    expect(speed).toBeGreaterThan(25);
    expect(speed).toBeLessThan(35);
  });

  it("settles to a stop when reported speed is unavailable", () => {
    const fix = driver();
    for (let i = 0; i <= 10; i++) fix(3000 + 30 * i, i * 1000);
    let speed: number | undefined;
    for (let i = 11; i <= 23; i++) speed = fix(3300, i * 1000);
    expect(speed).toBeLessThan(1.5);
  });

  it("uses real fixes to resume after coasting", () => {
    const fix = driver();
    fix(3000, 1000, { speed: 30 });
    fix(3030, 2000);
    fix(3300, 5000, { speed: 25, coasted: true });
    expect(fix(3150, 6000)).toBeCloseTo(30, 3);
  });

  it.each([1000, 500])(
    "does not let a fix at %s replace the latest speed evidence",
    (timestamp) => {
      const fix = driver();
      fix(3000, 0);
      fix(3030, 1000);
      fix(3200, timestamp);
      expect(fix(3060, 2000)).toBeCloseTo(30, 3);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "falls back for non-finite reported speed %s",
    (speed) => {
      const fix = driver();
      fix(3000, 0);
      expect(fix(3030, 1000, { speed })).toBeCloseTo(30, 3);
    },
  );
});

describe("processFix", () => {
  it("keeps maneuver distance and gate timing on the same geometry despite provider distance drift", () => {
    const physical: Route = {
      ...route,
      distance: 2640,
      duration: 120,
      geometry: [
        [0, 0],
        [0.00899320363724538, 0],
        [0.01798640727449076, 0],
      ],
      steps: [
        {
          instruction: "Continue",
          distance: 1320,
          duration: 60,
          coordinates: [
            [0, 0],
            [0.00899320363724538, 0],
          ],
        },
        {
          instruction: "Keep left",
          distance: 1320,
          duration: 60,
          coordinates: [
            [0.00899320363724538, 0],
            [0.01798640727449076, 0],
          ],
          maneuver: { type: "fork", modifier: "left" },
        },
      ],
    };
    let state = { ...emptyState };
    for (const [index, meters] of [300, 500, 700, 900, 970, 1000, 1050].entries()) {
      const r = processFix(
        physical,
        {
          coords: [(0.00899320363724538 * meters) / 1000, 0],
          accuracy: 3,
          speed: 25,
          heading: 90,
          timestampMs: index * 1000,
        },
        state,
        opts,
      );
      state = r.nextState;
      expect(r.progress?.currentStepIndex).toBe(meters <= 1000 ? 0 : 1);
      if (meters < 1000) expect(r.progress?.distanceToNextManeuver).toBeCloseTo(1000 - meters, 1);
      expect(r.needsReroute).toBe(false);
    }
  });
  it("rejects fixes worse than the accuracy cap", () => {
    const r = processFix(
      route,
      { coords: [0.001, 0], accuracy: 999, timestampMs: 0 },
      emptyState,
      opts,
    );
    expect(r.progress).toBeNull();
    expect(r.accuracyRejected).toBe(true);
  });

  it("rejects a fix with a non-finite coordinate (would poison the snap)", () => {
    const r = processFix(
      route,
      { coords: [Number.NaN, 0], accuracy: 5, timestampMs: 0 },
      emptyState,
      opts,
    );
    expect(r.progress).toBeNull();
    expect(r.accuracyRejected).toBe(true);
  });

  it("projects progress, bearing, speed and segment across on-route fixes", () => {
    const r = processFix(
      route,
      { coords: [0.001, 0], accuracy: 5, timestampMs: 1000, speed: 12.5 },
      emptyState,
      opts,
    );
    expect(r.progress).not.toBeNull();
    expect(r.progress?.currentStepIndex).toBe(0);
    expect(r.offRoute).toBe(false);
    expect(r.progress?.etaEpochMs).toBeGreaterThan(1000);
    // Route runs due east, so the travel bearing should be ~90°.
    expect(r.progress?.bearing).toBeCloseTo(90, 0);
    expect(r.accuracyRejected).toBe(false);
    expect(r.progress?.speedMps).toBe(12.5);
    expect(r.progress?.segmentIndex).toBe(0);
    const next = processFix(
      route,
      { coords: [0.003, 0], accuracy: 5, timestampMs: 2000 },
      r.nextState,
      opts,
    );
    expect(next.progress?.segmentIndex).toBe(1);
  });

  it("estimates speed from along-route progress when GPS speed is absent", () => {
    const first = processFix(
      route,
      { coords: [0.001, 0], accuracy: 5, timestampMs: 1000 },
      emptyState,
      opts,
    );
    // ~111 m further east, 1 s later → ~111 m/s.
    const second = processFix(
      route,
      { coords: [0.002, 0], accuracy: 5, timestampMs: 2000 },
      first.nextState,
      opts,
    );
    expect(second.progress?.speedMps).toBeGreaterThan(100);
    expect(second.progress?.speedMps).toBeLessThan(125);
  });

  it("flags reroute after sustained off-route fixes", () => {
    let state: NavTickState = emptyState;
    let last: NavTickResult | undefined;
    const rerouteFlags: boolean[] = [];
    for (const fix of simulatePositions(geometry, {
      stepMeters: 50,
      offsetMeters: 200,
      accuracy: 5,
    })) {
      last = processFix(route, fix, state, opts);
      state = last.nextState;
      rerouteFlags.push(last.needsReroute);
    }
    expect(last?.offRoute).toBe(true);
    expect(state.lastRerouteAtMs).not.toBeNull();
    expect(rerouteFlags.some(Boolean)).toBe(true);
  });

  it("tells where the traveller really is only while off the route", () => {
    const at = (coords: LngLat, timestampMs: number, state = emptyState) =>
      processFix(route, { coords, accuracy: 5, speed: 10, timestampMs }, state, opts);
    const first = at([0.001, 0.0001], 0);
    expect(first.progress).not.toHaveProperty("strayed");

    const beside = at([0.001, 0.002], 1_000, first.nextState);
    expect(beside.progress).toMatchObject({
      snapped: [0.001, expect.closeTo(0)],
      strayed: { coords: [0.001, 0.002] },
    });
    // North, as from the last position to this one, and not east like the road.
    expect(beside.progress?.strayed?.heading).toBeCloseTo(0);

    const back = at([0.0011, 0], 2_000, beside.nextState);
    expect(back.progress).not.toHaveProperty("strayed");
  });

  it("suppresses voice cues while off the route (phantom distance)", () => {
    // ~222 m north of the start: off the route, but it snaps to the start so the
    // distance-to-maneuver would otherwise be in voice-cue range.
    const r = processFix(
      route,
      { coords: [0, 0.002], accuracy: 5, timestampMs: 0 },
      emptyState,
      opts,
    );
    expect(r.offRoute).toBe(true);
    expect(r.voiceCue).toBeNull();
  });

  it("remembers the latest cues only, as many as a stored trip may hold", () => {
    const spokenCues = Array.from({ length: MAX_SPOKEN_CUES }, (_, i) => `earlier-${i}`);
    const { voiceCue, nextState } = processFix(
      route,
      { coords: [0.00193, 0], accuracy: 5, timestampMs: 0 },
      { ...emptyState, spokenCues },
      opts,
    );
    expect(voiceCue).not.toBeNull();
    expect(nextState.spokenCues).toEqual([...spokenCues.slice(1), voiceCue?.key]);
  });

  it("holds the step through a brief jump past the maneuver, advancing only after the exit", () => {
    // Approach the maneuver at the end of step 0 (~222 m).
    const f1 = processFix(
      route,
      { coords: [0.00193, 0], accuracy: 5, timestampMs: 0 },
      emptyState,
      opts,
    );
    expect(f1.progress?.currentStepIndex).toBe(0);
    // ~2 m past it — within the 5 m exit window: must NOT flip to step 1 yet.
    const f2 = processFix(
      route,
      { coords: [0.00202, 0], accuracy: 5, timestampMs: 1000 },
      f1.nextState,
      opts,
    );
    expect(f2.progress?.currentStepIndex).toBe(0);
    // ~10 m past it — beyond the exit: now advance.
    const f3 = processFix(
      route,
      { coords: [0.0021, 0], accuracy: 5, timestampMs: 2000 },
      f2.nextState,
      opts,
    );
    expect(f3.progress?.currentStepIndex).toBe(1);
  });

  describe.each([true, false])("destination proximity with steps=%s", (withSteps) => {
    const arrivalRoute = { ...route, steps: withSteps ? route.steps : [] };

    it("waits for a real fix after coasting reaches the destination", () => {
      const coasted = processFix(
        arrivalRoute,
        { coords: [0.004, 0], accuracy: 1, timestampMs: 30_000, coasted: true },
        emptyState,
        opts,
      );
      expect(coasted.progress?.distanceRemaining).toBe(0);
      expect(coasted.arrived).toBe(false);

      const real = processFix(
        arrivalRoute,
        { coords: [0.004, 0], accuracy: 5, timestampMs: 31_000 },
        coasted.nextState,
        opts,
      );
      expect(real.arrived).toBe(true);
    });

    it.each([
      { name: "on a parallel road", coords: [0.004, 0.01] as [number, number] },
      { name: "beyond the destination", coords: [0.014, 0] as [number, number] },
      {
        name: "outside arrival range but inside reroute range",
        coords: [0.004, 0.00036] as [number, number],
      },
    ])("does not arrive $name when projected onto the endpoint", ({ coords }) => {
      const result = processFix(
        arrivalRoute,
        { coords, accuracy: 5, timestampMs: 5000 },
        emptyState,
        opts,
      );
      expect(result.progress?.distanceRemaining).toBe(0);
      expect(result.arrived).toBe(false);
    });

    it("arrives with a small lateral offset inside the arrival threshold", () => {
      const result = processFix(
        arrivalRoute,
        { coords: [0.004, 0.00018], accuracy: 5, timestampMs: 5000 },
        emptyState,
        opts,
      );
      expect(result.arrived).toBe(true);
    });
  });

  it("arrives within the threshold on a route whose final step has 0 distance", () => {
    // Real Valhalla/OSRM routes end with a 0-distance 'arrive' maneuver.
    const geom: [number, number][] = [
      [0, 0],
      [0.0018, 0], // ~200 m east
    ];
    const arriveRoute = {
      distance: 200,
      duration: 30,
      geometry: geom,
      legs: [],
      mode: "driving",
      steps: [
        { instruction: "Head east", distance: 200, duration: 30, coordinates: geom },
        { instruction: "Arrive", distance: 0, duration: 0, coordinates: [geom[1], geom[1]] },
      ],
    } as unknown as Route;
    // ~198 m along → ~2 m from the destination, well inside the 35 m threshold.
    const r = processFix(
      arriveRoute,
      { coords: [0.00178, 0], accuracy: 5, timestampMs: 1000 },
      emptyState,
      opts,
    );
    expect(r.arrived).toBe(true);
  });
});

// A route with geometry but no steps — a limited provider, a malformed
// response, or a restored offline session can all produce `steps: []` on an
// otherwise valid route. Arrival must key off destination distance alone
// (there is no step-advance gate to reach), and the maneuver-announcement
// path must never surface the resulting undefined step.
describe("processFix on a route with no steps (geometry-only)", () => {
  const noStepsGeometry: [number, number][] = [
    [0, 0],
    [0.00899320363724538, 0], // ~1000 m east
  ];
  const noStepsRoute = {
    distance: 1000,
    duration: 100,
    geometry: noStepsGeometry,
    legs: [],
    mode: "driving",
    steps: [],
  } as unknown as Route;

  it("reports full progress and does not arrive at the start", () => {
    const r = processFix(
      noStepsRoute,
      { coords: [0, 0], accuracy: 5, timestampMs: 1_000_000 },
      emptyState,
      opts,
    );
    expect(r.progress).not.toBeNull();
    expect(r.progress?.currentStepIndex).toBe(0);
    expect(r.progress?.distanceRemaining).toBeCloseTo(1000, 0);
    expect(r.progress?.durationRemaining).toBeCloseTo(100, 0);
    expect(r.progress?.snapped).toBeDefined();
    expect(r.progress?.alongMeters).toBeCloseTo(0, 0);
    expect(r.progress?.deviationMeters).toBeCloseTo(0, 3);
    expect(r.progress?.segmentIndex).toBe(0);
    expect(r.progress?.etaEpochMs).toBeCloseTo(1_100_000, 0);
    expect(r.offRoute).toBe(false);
    expect(r.needsReroute).toBe(false);
    expect(r.arrived).toBe(false);
    expect(r.voiceCue).toBeNull();
  });

  it("keeps reporting progress without arriving or announcing a maneuver mid-route", () => {
    // ~700 m along → 300 m remaining, inside the driving voice cue's "far"
    // trigger (400 m): without the missing-step guard this would surface a
    // cue carrying an undefined step.
    const r = processFix(
      noStepsRoute,
      { coords: [0.006295242546071764, 0], accuracy: 5, timestampMs: 1000 },
      emptyState,
      opts,
    );
    expect(r.progress?.distanceRemaining).toBeCloseTo(300, 0);
    expect(r.arrived).toBe(false);
    expect(r.voiceCue).toBeNull();
  });

  it("arrives once within the arrival threshold of the destination", () => {
    // ~980 m along → 20 m remaining, inside the 35 m driving arrival threshold.
    const r = processFix(
      noStepsRoute,
      { coords: [0.00881333956450047, 0], accuracy: 5, timestampMs: 2000 },
      emptyState,
      opts,
    );
    expect(r.progress?.distanceRemaining).toBeCloseTo(20, 0);
    expect(r.arrived).toBe(true);
    expect(r.voiceCue).toBeNull();
  });
});

// The final manoeuvre starts the last travelling step; real engines then append
// a 0-distance "arrive" step. The step gate commits to a step only once the
// position is `stepGateExitMeters` past its manoeuvre, so arrival must not wait
// for that when the final stretch is shorter, or the traveller stops on it.
describe("processFix arrival after the final manoeuvre", () => {
  /** East 200 m, turn left, then `finalMeters` north to the destination. */
  function cornerRoute(northDegrees: number, finalMeters: number): Route {
    const g: [number, number][] = [
      [0, 0],
      [0.0018, 0],
      [0.0018, northDegrees],
    ];
    return {
      distance: 200 + finalMeters,
      duration: 30,
      geometry: g,
      legs: [],
      mode: "driving",
      steps: [
        { instruction: "Head east", distance: 200, duration: 28, coordinates: [g[0], g[1]] },
        {
          instruction: "Turn left",
          distance: finalMeters,
          duration: 2,
          coordinates: [g[1], g[2]],
          maneuver: { type: "turn", modifier: "left" },
        },
        {
          instruction: "Arrive",
          distance: 0,
          duration: 0,
          coordinates: [g[2], g[2]],
          maneuver: { type: "arrive" },
        },
      ],
    } as unknown as Route;
  }

  /** Feeds the fixes in order, carrying state, and returns each fix's `arrived`. */
  function arrivals(
    route: Route,
    coords: [number, number][],
    mode: "driving" | "walking" = "driving",
  ): boolean[] {
    const modeOpts = navOptionsForMode(mode);
    let state: NavTickState = emptyState;
    return coords.map((c, i) => {
      const r = processFix(
        route,
        { coords: c, accuracy: 5, speed: 0, timestampMs: i * 1000 },
        state,
        modeOpts,
      );
      state = r.nextState;
      return r.arrived;
    });
  }

  it("arrives on a final stretch shorter than the driving exit margin", () => {
    // 3 m after the turn; the gate would need 5 m.
    const route = cornerRoute(0.000027, 3);
    expect(
      arrivals(route, [
        [0.00135, 0],
        [0.0017, 0],
        [0.00179, 0], // ~1 m before the turn: not yet
        [0.0018, 0.000009], // 1 m past the turn
        [0.0018, 0.000027], // at the destination
      ]),
    ).toEqual([false, false, false, true, true]);
  });

  it("arrives on a walking final stretch shorter than the walking exit margin", () => {
    // 2 m after the turn; the walking gate would need 3 m.
    const route = cornerRoute(0.000018, 2);
    expect(
      arrivals(
        route,
        [
          [0.0017, 0],
          [0.00179, 0],
          [0.0018, 0.000009],
          [0.0018, 0.000018],
        ],
        "walking",
      ),
    ).toEqual([false, false, true, true]);
  });

  it("arrives when stopped just past the final turn inside the arrival radius", () => {
    // Destination 30 m after the turn; the traveller stops 2 m past it, 28 m
    // from the destination (driving radius 35 m) and short of the 5 m exit.
    const route = cornerRoute(0.00027, 30);
    expect(
      arrivals(route, [
        [0.0017, 0],
        [0.00179, 0],
        [0.0018, 0.000018],
        [0.0018, 0.000018],
      ]),
    ).toEqual([false, false, true, true]);
  });

  it("does not arrive on the approach before the final turn, even inside the radius", () => {
    // Destination 10 m around the corner; stopped ~5.6 m before the turn,
    // 11.45 m from the destination with 15.56 m remaining.
    const route = cornerRoute(0.00009, 10);
    expect(
      arrivals(route, [
        [0.0017, 0],
        [0.00175, 0],
        [0.00175, 0],
      ]),
    ).toEqual([false, false, false]);
  });

  it("still arrives normally on a final stretch longer than the exit margin", () => {
    const route = cornerRoute(0.00027, 30);
    expect(
      arrivals(route, [
        [0.0017, 0],
        [0.0018, 0.00009], // 10 m past the turn, 20 m from the destination
        [0.0018, 0.00018],
      ]),
    ).toEqual([false, true, true]);
  });

  it("does not arrive on an earlier leg that passes the destination", () => {
    // Out and back: east 200 m, north 20 m, west 190 m to a destination 20 m
    // north of the first leg.
    const g: [number, number][] = [
      [0, 0],
      [0.0018, 0],
      [0.0018, 0.00018],
      [0.00009, 0.00018],
    ];
    const route = {
      distance: 410,
      duration: 60,
      geometry: g,
      legs: [],
      mode: "driving",
      steps: [
        { instruction: "Head east", distance: 200, duration: 28, coordinates: [g[0], g[1]] },
        {
          instruction: "Turn left",
          distance: 20,
          duration: 4,
          coordinates: [g[1], g[2]],
          maneuver: { type: "turn", modifier: "left" },
        },
        {
          instruction: "Turn left",
          distance: 190,
          duration: 28,
          coordinates: [g[2], g[3]],
          maneuver: { type: "turn", modifier: "left" },
        },
        {
          instruction: "Arrive",
          distance: 0,
          duration: 0,
          coordinates: [g[3], g[3]],
          maneuver: { type: "arrive" },
        },
      ],
    } as unknown as Route;
    expect(
      arrivals(route, [
        [0, 0], // 22.4 m from the destination
        [0.00009, 0], // 20.0 m from the destination
        [0.0005, 0],
      ]),
    ).toEqual([false, false, false]);
  });
});

describe("processFix on the way to a stop", () => {
  type Meters = [east: number, north: number];
  const lngLat = ([east, north]: Meters): LngLat => [east / 111_195, north / 111_195];
  const start: Meters = [0, 0];
  const stop: Meters = [1112, 0];
  const end: Meters = [2224, 0];

  /** Whether the stop is left after the positions, on a route through the points around it. */
  function stopIsLeftAfter(
    track: [...Meters, coasted?: true][],
    { before = [start], at = stop, after = [end], state = emptyState } = {},
  ): boolean {
    const geometry = [...before, at, ...after].map(lngLat);
    const trip = { ...route, geometry, distance: 2224, steps: [] };
    let visited = 0;
    for (const [i, [east, north, coasted]] of track.entries()) {
      const coords = lngLat([east, north]);
      const fix = { coords, timestampMs: i * 5000, accuracy: 5, speed: 15, coasted };
      const result = processFix(trip, fix, state, opts);
      state = result.nextState;
      visited = visitedRouteMeters(result.progress);
    }
    const waypoints = [start, at, ...after.slice(-1)].map(lngLat);
    return remainingWaypoints(geometry, waypoints, lngLat(start), visited).length === 3;
  }

  it("keeps a stop beside a detour", () => {
    expect(
      stopIsLeftAfter([
        [900, 0],
        [980, 200],
        [1100, 200],
        [1250, 200],
      ]),
    ).toBe(true);
  });

  it("keeps a stop that only an estimated position has reached", () => {
    expect(
      stopIsLeftAfter([
        [1000, 0],
        [1060, 0],
        [1130, 0, true],
      ]),
    ).toBe(true);
  });

  it("drops a stop once the traveller has come as close as for an arrival", () => {
    expect(
      stopIsLeftAfter([
        [1000, 0],
        [1090, 0],
        [1090, 100],
      ]),
    ).toBe(false);
  });

  it("keeps a stop on the other side of a wide road until it is really near", () => {
    expect(stopIsLeftAfter([[1080, 45]])).toBe(true);
    expect(stopIsLeftAfter([[1105, 25]])).toBe(false);
  });

  it("does not bring a visited stop back when the traveller returns or the position moves", () => {
    expect(
      stopIsLeftAfter([
        [1078, 0],
        [1076, 0],
      ]),
    ).toBe(false);
    expect(
      stopIsLeftAfter([
        [1060, 0],
        [1130, 0],
        [1070, 0],
        [1010, 0],
        [1010, 200],
      ]),
    ).toBe(false);
  });

  it("drops a stop where a detour returned to the route behind it", () => {
    expect(
      stopIsLeftAfter([
        [900, 0],
        [1000, 200],
        [1200, 200],
        [1300, 0],
      ]),
    ).toBe(false);
  });

  it("keeps a stop around a bend until it is really near", () => {
    const bend: { before: Meters[]; at: Meters; after: Meters[] } = {
      before: [start, [0, 1000]],
      at: [20, 1000],
      after: [[500, 1000]],
    };
    expect(stopIsLeftAfter([[-20, 995]], bend)).toBe(true);
    expect(stopIsLeftAfter([[5, 995]], bend)).toBe(false);
  });

  it("does not bring a visited stop back when the traveller drives back to the first streets", () => {
    const around: Meters[] = [start, [0, 300], [200, 300]];
    const track: Meters[] = [
      [0, 100],
      [0, 200],
      [50, 300],
      [150, 300],
      [200, 200],
      [200, 90],
      [100, 90],
      [0, 90],
      [0, 100],
      [0, 150],
    ];
    expect(stopIsLeftAfter(track, { before: around, at: [200, 120], after: [[200, -600]] })).toBe(
      false,
    );
  });

  it("goes by the last position of a trip that an earlier version stored", () => {
    const state = { ...emptyState, lastAlongMeters: 1250, lastDeviation: 1, lastFixMs: 0 };
    expect(stopIsLeftAfter([[1260, 100]], { state })).toBe(false);
  });
});

describe("processFix on a retraced road", () => {
  const a: LngLat = [7, 50];
  const b: LngLat = [7, 50.01];
  function leg(from: LngLat, to: LngLat): RouteLeg {
    return {
      geometry: [from, to],
      distance: 1112,
      duration: 100,
      steps: [
        {
          instruction: "Depart",
          maneuver: { type: "depart" },
          coordinates: [from, to],
          distance: 1112,
          duration: 100,
        },
        {
          instruction: "Arrive",
          maneuver: { type: "arrive" },
          coordinates: [to],
          distance: 0,
          duration: 0,
        },
      ],
    };
  }
  const legs = [leg(a, b), leg(b, a)];
  const trip: Route = {
    mode: "driving",
    distance: 2224,
    duration: 200,
    legs,
    steps: legs.flatMap((leg) => leg.steps),
    geometry: [a, b, b, a],
  };
  const matcher = prepareRouteMatcher(trip.geometry);

  function drive() {
    let state = emptyState;
    let timestampMs = 0;
    return (north: number, heading?: number, longitude = 7, extra: Partial<FixInput> = {}) => {
      const coords: LngLat = [longitude, 50 + north * 0.0001];
      const fix = { coords, timestampMs, accuracy: 3, heading, speed: 11.12, ...extra };
      const result = processFix(trip, fix, state, opts, matcher);
      state = result.nextState;
      timestampMs += 1000;
      return result;
    };
  }

  it("follows the return leg through the duplicated stop and arrives back at the start", () => {
    const fix = drive();
    const ticks = Array.from({ length: 201 }, (_, n) => (n < 100 ? fix(n, 0) : fix(200 - n, 180)));
    for (const [n, tick] of ticks.entries()) {
      expect(tick.progress?.alongMeters, `fix ${n}`).toBeCloseTo(n * 11.12, 0);
    }
    expect(ticks[150]?.progress).toMatchObject({
      currentStepIndex: 2,
      segmentIndex: 2,
      bearing: 180,
      distanceRemaining: expect.closeTo(556, 0),
    });
    expect(ticks.some((tick) => tick.needsReroute)).toBe(false);
    expect(ticks.findIndex((tick) => tick.arrived)).toBe(197); // Within 35 m of home.
    expect(ticks.at(-1)?.arrived).toBe(true);
  });

  it("drops the visited stop when a real deviation triggers a reroute on the way back", () => {
    const fix = drive();
    fix(99, 0);
    fix(100, 180);
    fix(99, 180);
    const deviation = Array.from({ length: 5 }, (_, i) => fix(98 - i, 180, 7.001));
    const reroute = deviation.find((tick) => tick.needsReroute);
    expect(reroute?.offRoute).toBe(true);
    const from = reroute?.nextState.lastRaw;
    if (!from || !reroute?.progress) throw new Error("Missing reroute origin or progress");
    const visited = visitedRouteMeters(reroute.progress);
    expect(remainingWaypoints(matcher, [a, b, a], from, visited)).toEqual([from, a]);
  });

  it("still reroutes for a sustained reversal before reaching the stop", () => {
    const fix = drive();
    fix(50, 0);
    const reversal = Array.from({ length: 11 }, (_, i) => fix(49 - i, 180));
    expect(reversal.at(-1)?.progress?.alongMeters).toBeCloseTo(434, 0);
    expect(reversal.at(-1)?.needsReroute).toBe(true);
  });

  it("uses the travel direction when fixes straddle the turnaround", () => {
    const fix = drive();
    fix(98.5, 0);
    expect(fix(99.5, 0).progress?.segmentIndex).toBe(0);
    expect(fix(99.5, 180).progress?.segmentIndex).toBe(2);
    expect(fix(98.5, 180).progress?.currentStepIndex).toBe(2);
  });

  it.each([
    { mode: "driving", speed: 2, miss: 3, heading: 180, accuracy: 5 },
    { mode: "driving", speed: 2, miss: 3, heading: 180, accuracy: 25 },
    { mode: "driving", speed: 1.4, miss: 3, heading: 180, accuracy: 5 },
    { mode: "driving", speed: 1.6, miss: 3, heading: 180, accuracy: 18 },
    { mode: "walking", speed: 1.4, miss: 0.7, heading: undefined, accuracy: 5 },
    { mode: "walking", speed: 1.4, miss: 0.7, heading: undefined, accuracy: 25 },
    { mode: "walking", speed: undefined, miss: 0.7, heading: undefined, accuracy: 5 },
  ] as const)(
    "recovers a $mode turnaround between slow fixes (speed $speed, accuracy $accuracy)",
    ({ mode, speed, miss, heading, accuracy }) => {
      let state = emptyState;
      const options = navOptionsForMode(mode);
      const distances = [
        miss + 3,
        miss,
        ...Array.from({ length: 18 }, (_, i) => miss + (speed ?? 1.4) * (i + 1)),
        1112,
      ];
      const ticks = distances.map((distance, n) => {
        const result = processFix(
          trip,
          {
            coords: [7, 50.01 - distance / 111200],
            timestampMs: n * 1000,
            speed,
            heading: n > 1 ? heading : undefined,
            accuracy,
          },
          state,
          options,
          matcher,
        );
        state = result.nextState;
        return result;
      });
      expect(ticks[1]?.progress?.segmentIndex).toBe(0);
      expect(ticks.at(-2)?.progress?.segmentIndex).toBe(2);
      expect(ticks.some((tick) => tick.needsReroute)).toBe(false);
      expect(ticks.at(-1)?.arrived).toBe(true);
    },
  );

  it.each([
    {
      scenario: "retains heading and travel when fixes straddle the turn outside GPS accuracy",
      speed: 10,
      samples: [
        [0, 7, 0],
        [2000, 13, 2],
        [3000, 23, 2],
      ],
    },
    {
      scenario: "recognizes the return after a fix gap across the entire turn window",
      speed: undefined,
      samples: [
        [0, 3, 0],
        [1000, 3, 0],
        [15000, 28, 2],
        [16000, 30, 2],
      ],
    },
  ] as const)("$scenario", ({ speed, samples }) => {
    let state = emptyState;
    for (const [timestampMs, distance, expectedSegment] of samples) {
      const result = processFix(
        trip,
        {
          coords: [7, 50.01 - distance / 111200],
          timestampMs,
          accuracy: 5,
          heading: speed === undefined ? undefined : timestampMs === 0 ? 0 : 180,
          speed,
        },
        state,
        opts,
        matcher,
      );
      expect(result.progress?.segmentIndex).toBe(expectedSegment);
      state = result.nextState;
    }
  });

  it("finds the way back when the turnaround lies in a gap in reception", () => {
    const step = drive();
    step(80, 0);
    step(81, 0);
    for (let i = 82; i <= 118; i++) {
      const north = i <= 100 ? i : 200 - i;
      step(north, i <= 100 ? 0 : 180, 7, { coasted: true, accuracy: 1 });
    }
    expect(step(81, 180).progress?.alongMeters).toBeCloseTo((200 - 81) * 11.12, -1);
  });

  it("goes on after a gap in reception when the first position has no direction yet", () => {
    const step = drive();
    step(80, 0);
    for (let i = 81; i <= 119; i++) {
      step(i <= 100 ? i : 200 - i, i <= 100 ? 0 : 180, 7, { coasted: true, accuracy: 1 });
    }
    expect(step(80).progress?.alongMeters).toBeCloseTo(120 * 11.12, -1);
    expect(step(79, 180).progress?.alongMeters).toBeCloseTo(121 * 11.12, -1);
  });

  it("keeps a stationary or premature retreat on the outbound road", () => {
    for (const [speed, distances] of [
      [0, [2, 6, 9, 10, 5]],
      [2, [17, 19, 21, 23, 25]],
    ] as const) {
      let state = emptyState;
      for (const [n, distance] of distances.entries()) {
        const result = processFix(
          trip,
          {
            coords: [7, 50.01 - distance / 111200],
            timestampMs: n * 1000,
            speed,
            heading: 180,
            accuracy: 5,
          },
          state,
          opts,
          matcher,
        );
        state = result.nextState;
        expect(result.progress?.segmentIndex).toBe(0);
      }
    }
  });

  it("keeps the active leg through small backward GPS corrections", () => {
    const fix = drive();
    fix(98.5);
    fix(99.5);
    expect(fix(99.4).progress?.segmentIndex).toBe(0);
    fix(100);
    expect(fix(99).progress?.segmentIndex).toBe(2);
    expect(fix(99.1, 0).progress?.segmentIndex).toBe(2);
  });

  it("tracks the second pass over the same road in the same direction after a loop", () => {
    const c: LngLat = [7.01, 50];
    const loop: Route = { ...trip, geometry: [a, b, c, a, b], legs: [], steps: [], distance: 4260 };
    let state = emptyState;
    const fixes: LngLat[] = [a, b, c, [7.0001, 50], a, [7, 50.0001]];
    const ticks = fixes.map((coords, n) => {
      const tick = processFix(loop, { coords, timestampMs: n * 100_000, accuracy: 3 }, state, opts);
      state = tick.nextState;
      return tick;
    });
    expect(ticks[0]?.progress?.segmentIndex).toBe(0);
    expect(ticks[1]?.arrived).toBe(false);
    expect(ticks.at(-1)?.progress?.segmentIndex).toBe(3);
  });
});

describe("processFix on a route that passes one place twice", () => {
  /** Degrees per metre at the equator. */
  const M = 1 / 111_195;
  type Meters = [x: number, y: number];
  const lngLat = ([x, y]: Meters): LngLat => [x * M, y * M];

  /** A route with a manoeuvre at every point. */
  function routeThrough(...points: Meters[]): Route {
    const line = points.map(lngLat);
    const cum = cumulativeDistances(line);
    const distance = distanceAtVertex(cum, line.length - 1);
    return {
      mode: "driving",
      geometry: line,
      distance,
      duration: distance / 10,
      legs: [],
      steps: line.map((point, i) => {
        const end = line[i + 1];
        const length = end ? distanceAtVertex(cum, i + 1) - distanceAtVertex(cum, i) : 0;
        return {
          instruction: `Step ${i}`,
          maneuver: { type: end ? "turn" : "arrive" },
          coordinates: end ? [point, end] : [point],
          distance: length,
          duration: length / 10,
        };
      }),
    };
  }

  /** Feeds one fix per second at 10 m/s; the returned function takes metres. */
  function drive(trip: Route, options = opts, state = emptyState) {
    let timestampMs = 0;
    return (x: number, y: number, extra: Partial<FixInput> = {}) => {
      timestampMs += 1000;
      const fix = { coords: lngLat([x, y]), timestampMs, accuracy: 5, speed: 10, ...extra };
      const result = processFix(trip, fix, state, options);
      state = result.nextState;
      return result;
    };
  }

  // North over a junction, then three rights around the block and west over it.
  const block = routeThrough([0, 0], [0, 400], [100, 400], [100, 300], [-500, 300]);

  it("keeps guiding around the block when a fix at the junction lies on the crossing road", () => {
    const fix = drive(block);
    for (const y of [270, 280, 290]) fix(0, y);
    for (const y of [300, 303]) {
      const tick = fix(14, y);
      expect(tick.progress?.currentStepIndex).toBe(0);
      expect(tick.progress?.alongMeters).toBeCloseTo(y, 0);
    }
    const cues = [310, 320, 330, 340, 350, 360, 370].map((y) => fix(0, y).voiceCue?.key);
    expect(cues).toContain("1:now");
  });

  it("follows a traveller who turns off at the junction instead of going around the block", () => {
    const fix = drive(block);
    for (const y of [270, 280, 290, 300]) fix(0, y);
    const ticks = [-10, -20, -30, -40].map((x) => fix(x, 300));
    expect(ticks.at(-1)?.progress).toMatchObject({
      currentStepIndex: 3,
      alongMeters: expect.closeTo(740, 0),
    });
    expect(ticks.some((tick) => tick.offRoute)).toBe(false);
  });

  // Out on one carriageway, back on the other one 14 m beside it.
  const carriageways = routeThrough([0, 0], [0, 700], [-14, 700], [-14, 100], [-400, 100]);

  it("stays on its carriageway while the noise is nearer to the opposite one", () => {
    const fix = drive(carriageways);
    for (let y = 0; y <= 600; y += 10) {
      const tick = fix(y % 40 === 0 ? 0 : -9, y);
      expect(tick.progress?.alongMeters, `at ${y} m`).toBeCloseTo(y, 0);
    }
  });

  it("changes to the opposite carriageway after an early U-turn", () => {
    const fix = drive(carriageways);
    for (let y = 100; y <= 400; y += 10) fix(0, y);
    const ticks = [390, 380, 370, 360].map((y) => fix(-14, y));
    expect(ticks.at(-1)?.progress?.alongMeters).toBeCloseTo(700 + 14 + 340, 0);
    expect(ticks.some((tick) => tick.needsReroute)).toBe(false);
  });

  // A round trip whose last road ends where the first one starts.
  const roundTrip = routeThrough([0, 0], [0, 400], [300, 400], [300, 0], [0, 0]);

  it.each(["driving", "walking"] as const)(
    "starts a %s round trip when the first fix is nearer to its last road",
    (mode) => {
      const fix = drive(roundTrip, navOptionsForMode(mode));
      const first = fix(6, 2);
      expect(first.arrived).toBe(false);
      expect(first.progress?.alongMeters).toBeCloseTo(2, 0);
      expect(fix(0, 10).progress).toMatchObject({ currentStepIndex: 0 });
    },
  );

  it("arrives at the end of a round trip", () => {
    const fix = drive(roundTrip);
    for (let y = 0; y <= 400; y += 10) expect(fix(0, y).arrived).toBe(false);
    for (let x = 10; x <= 300; x += 10) expect(fix(x, 400).arrived).toBe(false);
    for (let y = 390; y >= 0; y -= 10) expect(fix(300, y).arrived).toBe(false);
    const last = Array.from({ length: 30 }, (_, i) => fix(290 - i * 10, 0));
    expect(last.findIndex((tick) => tick.arrived)).toBe(26); // Within 35 m.
  });

  it("does not arrive when a round trip is taken the wrong way round", () => {
    const fix = drive(roundTrip);
    const ticks = Array.from({ length: 20 }, (_, i) => fix(i * 10, 0, { heading: 90 }));
    expect(ticks.some((tick) => tick.arrived)).toBe(false);
    expect(ticks.some((tick) => tick.needsReroute)).toBe(true);
  });

  it("starts where the traveller is when that is far from the start", () => {
    expect(drive(roundTrip)(300, 200).progress).toMatchObject({
      currentStepIndex: 2,
      alongMeters: expect.closeTo(900, 0),
    });
  });

  it("returns to the turn ahead when an estimated position had passed it", () => {
    const fix = drive(block);
    fix(0, 350);
    expect(fix(30, 400, { coasted: true, accuracy: 1 }).progress?.currentStepIndex).toBe(1);
    expect(fix(0, 360).progress?.currentStepIndex).toBe(0);
    expect(fix(20, 400).progress?.currentStepIndex).toBe(1);
  });

  it("does not complete steps with a fix off the route", () => {
    const fix = drive(block);
    fix(0, 200);
    expect(fix(200, 340).offRoute).toBe(true);
    expect(fix(0, 210).progress?.currentStepIndex).toBe(0);
  });

  it("goes on from before a fix off the route or an estimate at the start of a round trip", () => {
    for (const between of [
      { at: [65, 55], offRoute: true },
      { at: [40, 0], offRoute: false, coasted: true, accuracy: 1 },
    ] as const) {
      const fix = drive(roundTrip);
      fix(0, 10);
      const { at, offRoute, ...extra } = between;
      expect(fix(at[0], at[1], extra).offRoute).toBe(offRoute);
      const tick = fix(5, 10);
      expect(tick.arrived).toBe(false);
      expect(tick.progress?.alongMeters).toBeCloseTo(10, 0);
    }
  });

  it("begins at the start when the traveller first reaches a round trip there", () => {
    const fix = drive(roundTrip);
    expect(fix(-10, -80).offRoute).toBe(true);
    expect(fix(5, -30).progress?.alongMeters).toBeCloseTo(0, 0);
  });

  it.each<{ place: string; trip: Route; accuracy: number; fixes: Meters[] }>([
    {
      place: "the start of a round trip",
      trip: roundTrip,
      accuracy: 25,
      fixes: [
        [0, 0],
        [24, 1],
        [2, 1],
      ],
    },
    {
      place: "a junction the route crosses again",
      trip: block,
      accuracy: 12,
      fixes: [
        [0, 300],
        [11, 301],
        [-11, 301],
      ],
    },
  ])("does not take drift at $place for a change of road", ({ trip, accuracy, fixes }) => {
    for (const speed of [0, null]) {
      const fix = drive(trip);
      const ticks = fixes.map(([x, y]) => fix(x, y, { speed, accuracy }));
      expect(ticks.map((tick) => tick.progress?.currentStepIndex)).toEqual([0, 0, 0]);
      expect(ticks.some((tick) => tick.arrived)).toBe(false);
    }
  });

  it("arrives by a shortcut that ends a few metres after it", () => {
    const fix = drive(routeThrough([0, 0], [0, 400], [100, 400], [100, 300], [-18, 300]));
    for (let y = 200; y <= 300; y += 10) expect(fix(0, y).arrived).toBe(false);
    expect([-6, -12, -18].map((x) => fix(x, 300).arrived).at(-1)).toBe(true);
  });

  it("does not ask for a reroute while a walker returns on the other side", () => {
    const fix = drive(carriageways, navOptionsForMode("walking"));
    const walk = { speed: 1.4 };
    for (let y = 0; y <= 400; y += 1.4) fix(0, y, { ...walk, heading: 0 });
    for (let x = 0; x >= -14; x -= 1.4) fix(x, 400, { ...walk, heading: 270 });
    const ticks = Array.from({ length: 30 }, (_, i) =>
      fix(-14, 400 - 1.4 * i, { ...walk, heading: 180 }),
    );
    expect(ticks.some((tick) => tick.needsReroute)).toBe(false);
    expect(ticks.at(-1)?.progress?.currentStepIndex).toBe(2);
  });

  it("changes to the return carriageway through single fixes nearer to the first one", () => {
    for (const every of [3, 4]) {
      const fix = drive(carriageways);
      for (let y = 0; y <= 400; y += 10) fix(0, y, { heading: 0 });
      const ticks = Array.from({ length: 28 }, (_, i) =>
        fix(i % every === every - 1 ? -6 : -14, 390 - i * 10, { heading: 180, accuracy: 8 }),
      );
      expect(ticks.findIndex((tick) => tick.progress?.currentStepIndex === 2)).toBeLessThan(6);
      expect(ticks.at(-1)?.progress?.currentStepIndex).toBe(2);
    }
  });

  // North, around, and north again on a road 10 m beside the first one.
  const sideBySide = routeThrough([0, 0], [0, 1000], [100, 1000], [100, 0], [10, 0], [10, 1000]);

  it("stays on the first of two passes that run side by side in one direction", () => {
    const fix = drive(sideBySide);
    for (let y = 0; y <= 100; y += 10) fix(0, y);
    for (let y = 110; y <= 600; y += 10) {
      expect(fix(6, y, { accuracy: 8 }).progress?.alongMeters).toBeCloseTo(y, 0);
    }
  });

  it("begins on the first pass when the first position comes late", () => {
    expect(drive(sideBySide)(6, 60).progress?.alongMeters).toBeCloseTo(60, 0);
    expect(drive(sideBySide)(10, 60, { accuracy: 3 }).progress?.alongMeters).toBeCloseTo(60, 0);
  });

  it("does not arrive with the first position of a short trip that ends beside its start", () => {
    const short = routeThrough([0, 0], [0, 100], [40, 100], [40, 0], [10, 0], [10, 40]);
    const tick = drive(short)(6, 10, { accuracy: 8, heading: 0 });
    expect(tick.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
    expect(tick.arrived).toBe(false);
  });

  it("does not arrive with a first position at a light on a way that returns beside itself", () => {
    const trip = routeThrough([0, 0], [0, 1000], [100, 1000], [100, 0], [10, 0], [10, 310]);
    const tick = drive(trip)(6, 300, { speed: 0, accuracy: 8 });
    expect(tick.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
    expect(tick.arrived).toBe(false);
  });

  it("does not arrive with the first position of a trip that turns round within its accuracy", () => {
    const hairpin = routeThrough([0, 0], [0, 45], [14, 45], [14, 0]);
    const tick = drive(hairpin)(8, 3, { speed: 0, accuracy: 8 });
    expect(tick.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
    expect(tick.arrived).toBe(false);
  });

  it("begins at the nearest point of a bend, not before it", () => {
    const bend = routeThrough([0, 0], [0, 175], [0, 200], [500, 200]);
    const tick = drive(bend)(30, 200, { heading: 90 });
    expect(tick.progress?.alongMeters).toBeCloseTo(230, 0);
    expect(tick.voiceCue).toBeNull();
  });

  it.each([
    [36, 20],
    [46, 25],
  ])(
    "begins behind a sharp bend when the first position is %i m beside the road before it",
    (x, corner) => {
      const bend = routeThrough([0, 0], [0, corner], [70, corner - 35], [270, corner + 365]);
      const tick = drive(bend)(x, corner - x / 2, { heading: 117 });
      expect(tick.progress?.alongMeters).toBeCloseTo(corner + Math.hypot(x, x / 2), 0);
      expect(tick.progress).toMatchObject({ currentStepIndex: 1, segmentIndex: 1 });
    },
  );

  it.each([5, 20, 30])(
    "does not arrive with a first position beside the last road of a short round trip (%i m)",
    (accuracy) => {
      const small = routeThrough([0, 0], [0, 50], [50, 50], [50, 0], [0, 0]);
      const tick = drive(small)(27, 3, { speed: 0, accuracy });
      expect(tick.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
      expect(tick.arrived).toBe(false);
    },
  );

  /** The state of a trip that follows the route at a distance along it. */
  const following = (alongMeters: number, committedStepIndex: number): NavTickState => ({
    ...emptyState,
    onRoute: { alongMeters },
    lastAlongMeters: alongMeters,
    committedStepIndex,
  });

  it("finds the right one of two passes side by side after following the wrong one", () => {
    const fix = drive(sideBySide, opts, following(2590, 4));
    const ticks = Array.from({ length: 40 }, (_, i) => fix(0, 500 + i * 10, { accuracy: 8 }));
    expect(ticks[0]?.progress).toMatchObject({ currentStepIndex: 4 });
    expect(ticks.at(-1)?.progress?.alongMeters).toBeCloseTo(890, 0);
    expect(ticks.at(-1)?.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
    expect(ticks.some((tick) => tick.arrived)).toBe(false);
  });

  it("announces the turns again where the road of a wrong pass leaves the traveller", () => {
    const trip = routeThrough(
      [0, 0],
      [0, 1000],
      [100, 1000],
      [100, 0],
      [10, 0],
      [10, 570],
      [210, 970],
    );
    const fix = drive(trip, opts, following(2590, 4));
    const ticks = Array.from({ length: 50 }, (_, i) => fix(4, 500 + i * 10, { accuracy: 8 }));
    expect(ticks.filter((tick) => tick.restarted)).toHaveLength(1);
    expect(ticks.at(-1)?.progress).toMatchObject({ currentStepIndex: 0, segmentIndex: 0 });
    expect(ticks.map((tick) => tick.voiceCue?.key)).toContain("1:now");
  });

  it("takes back only the visits of a later pass that the trip returns from", () => {
    const turningBack = drive(carriageways);
    for (let y = 100; y <= 600; y += 10) turningBack(0, y);
    for (let y = 590; y >= 300; y -= 10) turningBack(-14, y);
    const north = Array.from({ length: 10 }, (_, i) => turningBack(0, 300 + i * 10));
    expect(north.at(-1)?.progress?.alongMeters).toBeCloseTo(390, 0);
    expect(north.at(-1)?.progress?.visitedMeters).toBeCloseTo(600 + 35, 0);

    const wrongPass = drive(sideBySide);
    for (let y = 100; y <= 400; y += 10) wrongPass(10, y, { accuracy: 3 });
    expect(wrongPass(10, 410, { accuracy: 3 }).progress?.alongMeters).toBeCloseTo(2600, 0);
    const back = Array.from({ length: 30 }, (_, i) => wrongPass(0, 420 + i * 10, { accuracy: 3 }));
    expect(back.at(-1)?.progress?.alongMeters).toBeCloseTo(710, 0);
    expect(back.at(-1)?.progress?.visitedMeters).toBeCloseTo(710 + 35, 0);
  });

  describe("a first position after a gap that lies on a crossing road", () => {
    // Crosses its own way north after the bend.
    const loop = routeThrough([0, 0], [0, 400], [100, 400], [100, 300], [-500, 300]);
    const onCrossingRoad = () => {
      const fix = drive(loop);
      fix(0, 80, { speed: 14 });
      const crossing = fix(6, 300, { timestampMs: 26_000, speed: 11 });
      expect(crossing.progress?.alongMeters).toBeCloseTo(694, 0);
      return fix;
    };

    it("gives its visits back when the next positions go on north", () => {
      const fix = onCrossingRoad();
      const north = Array.from({ length: 6 }, (_, i) =>
        fix(0, 310 + i * 10, { timestampMs: 27_000 + i * 1000 }),
      );
      expect(north.at(-1)?.progress?.alongMeters).toBeCloseTo(360, 0);
      expect(north.at(-1)?.progress?.visitedMeters).toBeCloseTo(360 + 35, 0);
    });

    it("gives its visits back when the next position comes after another gap", () => {
      const tick = onCrossingRoad()(0, 350, { timestampMs: 42_000, speed: 0 });
      expect(tick.progress?.alongMeters).toBeCloseTo(350, 0);
      expect(tick.progress?.visitedMeters).toBeCloseTo(350 + 35, 0);
      expect(tick.restarted).toBe(true);
    });

    it.each([
      ["no direction", undefined],
      ["the direction from before the gap", 0],
    ])("gives its visits back when the position after two corners has %s", (_, heading) => {
      const tick = onCrossingRoad()(100, 360, { timestampMs: 56_000, heading });
      expect(tick.progress?.alongMeters).toBeCloseTo(540, 0);
      expect(tick.progress?.visitedMeters).toBeCloseTo(540 + 35, 0);
      expect(tick.restarted).toBe(true);
    });
  });

  it("finds the way back after a turnaround in a gap that was estimated", () => {
    const trip = routeThrough([0, 0], [0, 1000], [0, 0]);
    const fix = drive(trip);
    for (let y = 760; y <= 800; y += 10) fix(0, y);
    for (let along = 810; along <= 1180; along += 10)
      fix(0, along <= 1000 ? along : 2000 - along, {
        coasted: true,
        accuracy: 1,
        heading: along < 1000 ? 0 : 180,
      });
    expect(fix(0, 850).progress?.alongMeters).toBeCloseTo(1150, 0);
    expect(fix(0, 840, { heading: 180 }).progress?.alongMeters).toBeCloseTo(1160, 0);
  });

  it("goes on with a trip stored without a position on the route", () => {
    const trip = routeThrough([0, 0], [0, 1000], [0, 0]);
    const stored = { ...emptyState, lastAlongMeters: 1650, lastFixMs: 0, lastDeviation: 3 };
    const fix = { coords: lngLat([0, 340]), timestampMs: 1000, accuracy: 5, speed: 10 };
    expect(processFix(trip, fix, stored, opts).progress?.alongMeters).toBeCloseTo(1660, 0);
  });
});

describe("multi-stop route progression", () => {
  it("announces and passes an intermediate stop without triggering final arrival", () => {
    // Straight eastbound two-leg trip: A (0 m) → Stop 1 (300 m) → Destination (600 m).
    // Mirrors Valhalla/OSRM multi-leg output: zero-length intermediate arrive step
    // followed by the next leg's depart step and final arrive step.
    const a: [number, number] = [0, 0];
    const stop1: [number, number] = [0.0027, 0];
    const dest: [number, number] = [0.0054, 0];
    const route = {
      distance: 600,
      duration: 60,
      geometry: [a, stop1, stop1, dest],
      legs: [
        { distance: 300, duration: 30, geometry: [a, stop1], steps: [] },
        { distance: 300, duration: 30, geometry: [stop1, dest], steps: [] },
      ],
      mode: "driving",
      steps: [
        {
          instruction: "Head east",
          distance: 300,
          duration: 30,
          coordinates: [a, stop1],
          maneuver: { type: "depart" },
        },
        {
          instruction: "Arrive at intermediate stop",
          distance: 0,
          duration: 0,
          coordinates: [stop1],
          maneuver: { type: "arrive" },
        },
        {
          instruction: "Continue east",
          distance: 300,
          duration: 30,
          coordinates: [stop1, dest],
          maneuver: { type: "depart" },
        },
        {
          instruction: "You have arrived at your destination",
          distance: 0,
          duration: 0,
          coordinates: [dest],
          maneuver: { type: "arrive" },
        },
      ],
    } as unknown as Route;

    const opts = navOptionsForMode("driving");
    let state: NavTickState = {
      offRouteScore: 0,
      lastRerouteAtMs: null,
      rerouteBackoffMs: 0,
      spokenCues: [],
    };
    const spokenSteps: { stepIndex: number; instruction: string }[] = [];
    const results: { lng: number; stepIndex: number; arrived: boolean }[] = [];

    // Walk along the route every ~25 m (0.000225 deg ≈ 25 m at equator) at 14 m/s.
    for (let i = 0; i <= 24; i += 1) {
      const lng = Math.min(0.0054, i * 0.000225);
      const r = processFix(
        route,
        {
          coords: [lng, 0],
          accuracy: 5,
          timestampMs: 1_000 + i * 2_000,
          heading: 90,
          speed: 14,
        },
        state,
        opts,
      );
      state = r.nextState;
      if (r.voiceCue) {
        spokenSteps.push({
          stepIndex: r.voiceCue.stepIndex,
          instruction: r.voiceCue.step.instruction,
        });
      }
      results.push({
        lng,
        stepIndex: r.progress?.currentStepIndex ?? -1,
        arrived: r.arrived,
      });
    }

    // Intermediate stop (step 1) was announced on approach.
    expect(spokenSteps.some((c) => c.stepIndex === 1)).toBe(true);
    expect(spokenSteps.find((c) => c.stepIndex === 1)?.instruction).toBe(
      "Arrive at intermediate stop",
    );

    // At and just past stop 1, final arrival did NOT fire, and the step gate
    // skipped the zero-length arrive step straight onto leg 2 (step 2).
    const atStop1 = results.find((r) => Math.abs(r.lng - 0.0027) < 1e-6);
    expect(atStop1?.arrived).toBe(false);
    const pastStop1 = results.find((r) => r.lng > 0.003 && r.lng < 0.004);
    expect(pastStop1?.arrived).toBe(false);
    expect(pastStop1?.stepIndex).toBe(2);

    // Final destination (step 3) was announced and triggered arrival at the end.
    expect(spokenSteps.some((c) => c.stepIndex === 3)).toBe(true);
    expect(results.at(-1)?.arrived).toBe(true);
  });
});
