import {
  type FixInput,
  type GroundMobileSession,
  navOptionsForMode,
  parseMobileSession,
  prepareRouteMatcher,
  processFix,
  readRouteMatcherCounters,
  resetRouteMatcherCounters,
  routeFingerprint,
  setRouteMatcherCounting,
} from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import type { SessionEffect } from "../sessionStore";
import { groundSessionFixture, groundSettingsFixture } from "../testing/groundFixture";
import { nth } from "../testing/nth";
import { sharedProgress } from "../tripSharing";
import { GroundNavigationProcessor } from "./GroundNavigationProcessor";
import { processGroundBatch } from "./groundBatch";
import { groundCueId } from "./groundCue";
import { referenceRequestEffects } from "./groundReferences";
import { drivingAt, pointAt, roadGeometry, routeAlong } from "./testing/straightRoad";

const NOW = 1_700_000_100_000;

type GroundMode = GroundMobileSession["payload"]["startPackage"]["mode"];
const GROUND_MODES: GroundMode[] = ["driving", "cycling", "motorcycle", "walking"];

/** A route long enough for the engine to report meaningful progress along it. */
function longRoute(mode: GroundMode) {
  const geometry: Array<[number, number]> = Array.from({ length: 60 }, (_, index) => [
    8.68 + index * 0.001,
    50.11,
  ]);
  return {
    distance: 4_000,
    duration: 600,
    geometry,
    mode,
    steps: [
      {
        instruction: "Head east on Beispielstraße",
        verbalSuccinct: "Head east",
        verbalPre: "Head east on Beispielstraße",
        verbalAlert: "Head east now",
        distance: 2_000,
        duration: 300,
        name: "Beispielstraße",
        geometry: geometry.slice(0, 30),
      },
      {
        instruction: "Turn left onto Zweite Straße",
        verbalSuccinct: "Turn left",
        verbalPre: "Turn left onto Zweite Straße",
        verbalAlert: "Turn left now",
        distance: 2_000,
        duration: 300,
        name: "Zweite Straße",
        geometry: geometry.slice(29),
      },
    ],
  };
}

function session(mode: GroundMode = "driving"): GroundMobileSession {
  const base = groundSessionFixture({ status: "active" });
  return {
    ...base,
    payload: {
      ...base.payload,
      startPackage: {
        ...base.payload.startPackage,
        mode,
        route: longRoute(mode) as never,
        destinationWaypoints: [[8.68 + 59 * 0.001, 50.11]],
      },
    },
  };
}

function fixAt(index: number, timestampMs: number, overrides: Partial<FixInput> = {}): FixInput {
  return {
    coords: [8.68 + index * 0.001, 50.11],
    accuracy: 5,
    speed: 15,
    timestampMs,
    ...overrides,
  };
}

describe("arrival during a planned charging stop", () => {
  function drive(secondStop?: number, scheduled = true) {
    const destinationWaypoints = [pointAt(0), pointAt(6_000)];
    if (secondStop) destinationWaypoints.push(pointAt(secondStop));
    destinationWaypoints.push(pointAt(12_000));
    const charge = { dwellSeconds: 1_500 };
    return drivingAt(0, {
      lengthMeters: 12_000,
      guided: {
        destinationWaypoints,
        journey: {
          version: 2,
          mode: "driving",
          waypoints: destinationWaypoints.map(([lng, lat]) => ({ lng, lat })),
          schedules: secondStop
            ? [null, charge, scheduled ? { dwellSeconds: 600 } : null, null]
            : [null, charge, null],
        },
      },
    });
  }
  const fix = (minutes: number, meters = 6_000): FixInput => ({
    coords: pointAt(meters),
    timestampMs: NOW + minutes * 60_000,
    accuracy: 5,
    speed: meters === 6_000 ? 0 : 20,
  });
  function advance(session: GroundMobileSession, ...fixes: FixInput[]) {
    return processGroundBatch({ session, fixes, nowMs: nth(fixes, -1).timestampMs }).session;
  }
  function minutesLeft(session: GroundMobileSession) {
    const shared = sharedProgress(session);
    if (shared?.status !== "active" || !shared.arrivalAt) throw new Error("Missing arrival");
    return (Date.parse(shared.arrivalAt) - session.updatedAtMs) / 60_000;
  }

  it("counts down the stay from the first fix at the charger, keeping driving time separate", () => {
    const stopped = advance(drive(), fix(0));
    expect(stopped.payload.progress?.durationRemaining).toBeCloseTo(300);
    expect(minutesLeft(stopped)).toBeCloseTo(30);
    const restored = parseMobileSession(JSON.stringify(stopped));
    if (!restored.ok || restored.session.kind !== "ground") throw new Error("Missing drive");
    const waiting = advance(restored.session, fix(10));
    expect(minutesLeft(waiting)).toBeCloseTo(20);
    expect(minutesLeft(advance(waiting, fix(26)))).toBeCloseTo(5);
  });

  it("uses the original arrival in a batch and drops unused time on departure or bypass", () => {
    const waiting = advance(drive(), fix(0), fix(10));
    expect(minutesLeft(waiting)).toBeCloseTo(20);
    expect(minutesLeft(advance(waiting, fix(11, 7_200)))).toBeCloseTo(4);
    expect(minutesLeft(advance(drive(), fix(0, 7_200)))).toBeCloseTo(4);
  });

  it.each([
    { east: 0, north: 40, accuracy: 5 },
    { east: 20, north: 20, accuracy: 5 },
    { east: 0, north: 80, accuracy: 150 },
  ])(
    "keeps the original arrival through GPS drift ($east m east, $north m north)",
    ({ east, north, accuracy }) => {
      const nearby = { ...fix(5), coords: pointAt(6_000 + east, north), accuracy };
      const waiting = advance(drive(), fix(0), nearby);
      expect(minutesLeft(waiting)).toBeCloseTo(25, 1);
      expect(minutesLeft(advance(waiting, fix(10)))).toBeCloseTo(20);
    },
  );

  function driveToBay(offset: number) {
    const trip = drive();
    const bay = pointAt(6_000, offset);
    const { destinationWaypoints, journey } = trip.payload.startPackage;
    destinationWaypoints[1] = bay;
    if (!journey) throw new Error("Missing journey");
    journey.waypoints[1] = { lng: bay[0], lat: bay[1] };
    return { trip, inBay: (minutes: number) => ({ ...fix(minutes), coords: bay }) };
  }

  it.each([40, 60])(
    "keeps the original arrival on a slow approach to a bay %i m off the route",
    (offset) => {
      const { trip, inBay } = driveToBay(offset);
      const approaching = advance(
        trip,
        { ...fix(0, 5_966), speed: 3 },
        { ...fix(1 / 60, 5_969), speed: 3 },
      );
      expect(minutesLeft(advance(approaching, inBay(5)))).toBeCloseTo(25);
    },
  );

  it("counts down in a charging bay beside the road and ends the stay on a clear departure", () => {
    const { trip, inBay } = driveToBay(40);
    expect(minutesLeft(advance(trip, inBay(0), inBay(5)))).toBeCloseTo(25);
    const parked = advance(trip, fix(0), inBay(5));
    expect(minutesLeft(parked)).toBeCloseTo(25);
    const left = advance(parked, { ...fix(6), coords: pointAt(6_000, 150) });
    expect(minutesLeft(left)).toBeCloseTo(5);
    expect(minutesLeft(advance(left, fix(10)))).toBeCloseTo(5);
  });

  it("keeps the original arrival when replanning the rest of the trip without a later stop", () => {
    const waiting = advance(drive(9_000), fix(0), fix(5));
    const replacement = drive().payload.startPackage;
    replacement.destinationWaypoints = [pointAt(6_000), pointAt(12_000)];
    replacement.route = routeAlong(roadGeometry(6_000, 12_000), 6_000, 300);
    const changed = new GroundNavigationProcessor().replace(waiting, replacement, NOW + 310_000);
    if (!("session" in changed)) throw new Error(changed.code);
    const { session } = changed;
    expect(session.payload.progress?.alongMeters).toBeCloseTo(0);
    expect(minutesLeft(session)).toBeCloseTo(25 - 10 / 60);
    const restored = parseMobileSession(JSON.stringify(session));
    if (!restored.ok || restored.session.kind !== "ground") throw new Error("Missing drive");
    expect(minutesLeft(advance(restored.session, fix(10)))).toBeCloseTo(20);
    expect(minutesLeft(advance(restored.session, fix(11, 7_200)))).toBeCloseTo(4);
  });

  it("keeps the elapsed time on an alternative that still lists the charger", () => {
    const waiting = advance(drive(), fix(0), fix(5));
    const alternative = drive().payload.startPackage;
    const changed = new GroundNavigationProcessor().replace(waiting, alternative, NOW + 300_000);
    if (!("session" in changed)) throw new Error(changed.code);
    expect(minutesLeft(changed.session)).toBeCloseTo(25);
    const nearby = advance(changed.session, { ...fix(10), coords: pointAt(5_960) });
    expect(minutesLeft(nearby)).toBeCloseTo(20, 1);
    expect(minutesLeft(advance(nearby, fix(11)))).toBeCloseTo(19);
  });

  it.each([
    { scheduled: false, minutes: 30 },
    { scheduled: true, minutes: 40 },
  ])(
    "counts each stay once when two stops are reached together (second scheduled: $scheduled)",
    ({ scheduled, minutes }) => {
      const waiting = advance(drive(6_030, scheduled), fix(0));
      expect(minutesLeft(waiting)).toBeCloseTo(minutes);
      expect(minutesLeft(advance(waiting, fix(10)))).toBeCloseTo(minutes - 10);
      expect(minutesLeft(advance(waiting, fix(26)))).toBeCloseTo(scheduled ? 14 : 5);
      // A fix 30 m beyond the second stop still sees its remaining time.
      const nearby = advance(waiting, { ...fix(26), coords: pointAt(6_060) });
      expect(minutesLeft(nearby)).toBeCloseTo(scheduled ? 13.95 : 4.95);
    },
  );

  it("counts the current and next stays once each, even across estimated positions", () => {
    const approach = advance(drive(9_000), fix(0, 4_800));
    expect(minutesLeft(approach)).toBeCloseTo(41);
    const stopped = advance(approach, fix(1, 5_980), fix(2));
    expect(minutesLeft(stopped)).toBeCloseTo(39);
    const estimated = advance(stopped, { ...fix(3, 6_200), coasted: true });
    expect(minutesLeft(advance(estimated, fix(4)))).toBeCloseTo(37);
    expect(minutesLeft(advance(stopped, fix(5, 9_000)))).toBeCloseTo(12.5);
  });
});

describe("processGroundBatch parity with processFix", () => {
  it.each(GROUND_MODES)("matches the engine for one fix in %s", (mode) => {
    const current = session(mode);
    const fix = fixAt(5, NOW);

    const outcome = processGroundBatch({
      session: current,
      fixes: [fix],
      nowMs: NOW,
    });

    const direct = processFix(
      current.payload.startPackage.route as never,
      fix,
      current.payload.tickState as never,
      { ...navOptionsForMode(mode), announceMultiplier: 1 },
      prepareRouteMatcher(current.payload.startPackage.route.geometry),
    );

    const next = outcome.session as GroundMobileSession;
    expect(next.payload.progress).toEqual(direct.progress);
    expect(next.payload.tickState).toEqual(direct.nextState);
    expect(next.payload.offRoute).toBe(direct.offRoute);
    expect(next.payload.weakGps).toBe(direct.weakGps);
    expect(outcome.arrived).toBe(direct.arrived);
    expect(outcome.needsReroute).toBe(direct.needsReroute);
  });

  it("applies the session's voice timing rather than the engine default", () => {
    const run = (voiceTiming: "early" | "normal") => {
      const current = session();
      current.payload.startPackage.settings.voiceTiming = voiceTiming;
      return processGroundBatch({
        session: current,
        fixes: [fixAt(20, NOW)],
        nowMs: NOW,
      });
    };
    expect(run("early").effects).toContainEqual(expect.objectContaining({ kind: "speak" }));
    expect(run("normal").effects?.filter((effect) => effect.kind === "speak")).toEqual([]);
  });
});

describe("processGroundBatch equivalence under restart and batching", () => {
  const trace = Array.from({ length: 12 }, (_, index) => fixAt(index, NOW + index * 1_000));

  /** Feeds a trace one call at a time, optionally with the session read from storage each time. */
  function drive(fixes: readonly FixInput[][], restart: boolean) {
    let current = session();
    for (const group of fixes) {
      const outcome = processGroundBatch({
        session: restart ? structuredClone(current) : current,
        fixes: group,
        nowMs: nth(group, -1).timestampMs,
      });
      current = outcome.session as GroundMobileSession;
    }
    return current;
  }

  it("reaches the same engine state whether fixes arrive singly or as one batch", () => {
    const singly = drive(
      trace.map((fix) => [fix]),
      false,
    );
    const batched = drive([trace], false);

    expect(batched.payload.progress).toEqual(singly.payload.progress);
    expect(batched.payload.tickState.offRouteScore).toBe(singly.payload.tickState.offRouteScore);
    expect(batched.lastAcceptedFix).toEqual(singly.lastAcceptedFix);
    const recreated = drive(
      trace.map((fix) => [fix]),
      true,
    );
    expect(recreated).toEqual(singly);
    const outcome = processGroundBatch({
      session: session(),
      fixes: trace,
      nowMs: NOW + 12_000,
    });
    expect(outcome.session.revision).toBe(session().revision + 1);
    expect(outcome.effects?.filter((effect) => effect.kind === "publish-snapshot")).toHaveLength(1);
  });
});

describe("processGroundBatch rejected and stale fixes", () => {
  it("flags weak GPS without erasing the last valid progress", () => {
    const current = session();
    const first = processGroundBatch({
      session: current,
      fixes: [fixAt(5, NOW)],
      nowMs: NOW,
    }).session as GroundMobileSession;
    const progressBefore = first.payload.progress;

    const second = processGroundBatch({
      session: first,
      // Far beyond the driving accuracy cap, so the engine rejects it outright.
      fixes: [fixAt(6, NOW + 1_000, { accuracy: 5_000 })],
      nowMs: NOW + 1_000,
    }).session as GroundMobileSession;

    expect(second.payload.weakGps).toBe(true);
    expect(second.payload.progress).toEqual(progressBefore);
    expect(second.lastAcceptedFix).toEqual(first.lastAcceptedFix);
  });

  it("does not take an estimated position as a sign of a better signal", () => {
    const poor = processGroundBatch({
      session: session(),
      fixes: [fixAt(5, NOW), fixAt(6, NOW + 1_000, { accuracy: 5_000 })],
      nowMs: NOW + 1_000,
    }).session;
    const next = (fix: FixInput) =>
      processGroundBatch({ session: poor, fixes: [fix], nowMs: fix.timestampMs }).session.payload;

    const estimated = fixAt(6, NOW + 4_000, { accuracy: 1, coasted: true });
    expect(next(estimated)).toMatchObject({ weakGps: true, coasting: true });
    expect(next(fixAt(6, NOW + 4_000))).toMatchObject({ weakGps: false, coasting: false });
  });

  it("records the accepted fix, and only the accepted fix", () => {
    const outcome = processGroundBatch({
      session: session(),
      fixes: [fixAt(3, NOW), fixAt(4, NOW + 1_000, { accuracy: 5_000 })],
      nowMs: NOW + 1_000,
    }).session as GroundMobileSession;

    expect(outcome.lastAcceptedFix?.timestampMs).toBe(NOW);
  });

  it("does not clear an off-route state on a rejected fix", () => {
    const current = session();
    current.payload.offRoute = true;

    const outcome = processGroundBatch({
      session: current,
      // A fix the engine refuses says the signal is poor; it is no evidence at
      // all that the user has returned to the route.
      fixes: [fixAt(5, NOW, { accuracy: 5_000 })],
      nowMs: NOW,
    }).session as GroundMobileSession;

    expect(outcome.payload.offRoute).toBe(true);
  });

  it("waits for a real destination fix before completing a coasted session", () => {
    const current = session();
    current.payload.coasting = true;
    const coasted = processGroundBatch({
      session: current,
      fixes: [fixAt(59, NOW, { coasted: true })],
      nowMs: NOW,
    });
    const estimated = coasted.session as GroundMobileSession;
    expect(estimated.payload.progress?.distanceRemaining).toBe(0);
    expect(estimated.payload.coasting).toBe(true);
    // An estimate is never recorded as a measured position or a new anchor.
    expect(estimated.lastAcceptedFix).toEqual(current.lastAcceptedFix);
    expect(estimated.payload.coastingAnchor).toEqual(current.payload.coastingAnchor);
    expect(coasted.arrived).toBe(false);
    expect(estimated.status).toBe("active");
    expect(estimated.cueLedger.events).toEqual(current.cueLedger.events);

    const real = processGroundBatch({
      session: estimated,
      fixes: [fixAt(59, NOW + 1_000)],
      nowMs: NOW + 1_000,
    });
    expect(real.arrived).toBe(true);
    expect(real.session.status).toBe("arrived");
    expect((real.session as GroundMobileSession).payload.coasting).toBe(false);
    expect(real.session.lastAcceptedFix?.coasted).toBeUndefined();
  });
});

it.each([
  ["at a slow pace", 5],
  ["at speed, where the last prompt already says so", 40],
])("says once that the trip has arrived %s", (_when, metersPerFix) => {
  let current = session();
  const { route } = current.payload.startPackage;
  const end = nth(route.geometry, 59);
  route.steps = [
    ...route.steps,
    {
      instruction: "You have arrived",
      distance: 0,
      duration: 0,
      name: "",
      maneuver: { type: "arrive" },
      coordinates: [end],
    },
  ] as never;
  const spoken: string[] = [];
  for (let i = 0; i <= 400 / metersPerFix && current.status === "active"; i++) {
    const timestampMs = NOW + i * 1_000;
    const lng = end[0] - (400 - i * metersPerFix) / (111_195 * Math.cos((50.11 * Math.PI) / 180));
    const outcome = processGroundBatch({
      session: current,
      fixes: [{ coords: [lng, 50.11], accuracy: 5, speed: metersPerFix, timestampMs }],
      nowMs: timestampMs,
    });
    current = outcome.session as GroundMobileSession;
    for (const effect of outcome.effects ?? [])
      if (effect.kind === "speak") spoken.push(effect.text);
  }
  expect(current.status).toBe("arrived");
  expect(spoken.filter((text) => text === "You have arrived")).toHaveLength(1);
});

it("shows no speed limit while the driver is off the route", () => {
  const current = session();
  Object.assign(current.payload.startPackage.route, {
    segmentSpeedLimits: Array.from({ length: 59 }, () => 100),
  });
  const run = (from: GroundMobileSession, fix: FixInput) =>
    processGroundBatch({
      session: from,
      fixes: [fix],
      nowMs: fix.timestampMs,
    }).session as GroundMobileSession;

  const onRoute = run(current, fixAt(5, NOW));
  expect(onRoute.payload.currentSpeedLimit).toBe(100);
  const away = run(onRoute, fixAt(6, NOW + 5_000, { coords: [8.686, 50.112] }));
  expect(away.payload.offRoute).toBe(true);
  expect(away.payload.currentSpeedLimit).toBeNull();
  expect(run(away, fixAt(7, NOW + 10_000)).payload.currentSpeedLimit).toBe(100);
});

describe("processGroundBatch cue selection", () => {
  /** Runs the whole trace as one late batch and returns the speak effects. */
  function spokenFor(nowMs: number) {
    const outcome = processGroundBatch({
      session: session(),
      fixes: Array.from({ length: 28 }, (_, index) => fixAt(index, NOW + index * 1_000)),
      nowMs,
    });
    return (outcome.effects ?? []).filter((effect) => effect.kind === "speak");
  }

  it("speaks one current cue, suppresses stale audio and retains its ledger", () => {
    const current = spokenFor(NOW + 28_000);
    expect(current).toHaveLength(1);
    expect(spokenFor(NOW + 5 * 60_000)).toEqual([]);
    const late = processGroundBatch({
      session: session(),
      fixes: Array.from({ length: 28 }, (_, index) => fixAt(index, NOW + index * 1_000)),
      nowMs: NOW + 5 * 60_000,
    });
    expect(late.session.cueLedger.spoken).toContain(nth(current, 0).cueId);
  });

  it("emits no audio at all when voice is disabled", () => {
    const current = session();
    current.payload.startPackage.settings.voiceEnabled = false;

    const outcome = processGroundBatch({
      session: current,
      fixes: Array.from({ length: 28 }, (_, index) => fixAt(index, NOW + index * 1_000)),
      nowMs: NOW + 28_000,
    });

    expect((outcome.effects ?? []).filter((e) => e.kind === "speak")).toEqual([]);
    // The engine still progressed, so turning voice back on does not replay.
    expect((outcome.session as GroundMobileSession).cueLedger.spoken.length).toBeGreaterThan(0);
  });
});

describe("processGroundBatch at the start of a route", () => {
  const setOff = "Head east on Beispielstraße";
  const inHundred = "In 100 metres, Turn left now";

  /** A trip with a turn `meters` after the start. */
  function trip(mode: GroundMode, meters: number, { words = true, voiceEnabled = true } = {}) {
    const current = session(mode);
    const { route, settings } = current.payload.startPackage;
    settings.voiceEnabled = voiceEnabled;
    const [first, second] = [nth(route.steps, 0), nth(route.steps, 1)];
    Object.assign(first, { maneuver: { type: "depart" }, distance: meters });
    Object.assign(second, { distance: route.distance - meters });
    if (!words) for (const key of ["instruction", "verbalPre"]) Reflect.deleteProperty(first, key);
    const stored = parseMobileSession(JSON.parse(JSON.stringify(current)));
    if (!stored.ok) throw new Error("not a session");
    return stored.session as GroundMobileSession;
  }
  /**
   * What is said when these positions, metres along and a second apart, arrive in one
   * batch. "…" marks a prompt that lets the one before it finish.
   */
  function hear(current: GroundMobileSession, along: number[]) {
    const from = (current.lastAcceptedFix?.timestampMs ?? NOW) + 1_000;
    const fixes = along.map((meters, i) =>
      fixAt(meters / 71.4, from + i * 1_000, { speed: meters - (along[i - 1] ?? meters) }),
    );
    const nowMs = nth(fixes, -1).timestampMs;
    const outcome = processGroundBatch({ session: current, fixes, nowMs });
    const said = outcome.effects?.flatMap((effect) =>
      effect.kind === "speak" ? [`${effect.wait ? "… " : ""}${effect.text}`] : [],
    );
    return { next: outcome.session as GroundMobileSession, said };
  }

  it("says the first step and then the notice that is due, which waits for it", () => {
    const { next, said } = hear(trip("walking", 120), [0]);
    expect(said).toEqual([setOff, `… ${inHundred}`]);
    expect(hear(next, [1]).said).toEqual([]);

    const far = hear(trip("walking", 160), [0]);
    expect(far.said).toEqual([setOff]);
    expect(hear(far.next, [15]).said).toEqual(["… In 150 metres, Turn left now"]);
    const later = hear(trip("walking", 200), [0]);
    expect(hear(later.next, [55]).said).toEqual(["In 150 metres, Turn left now"]);
  });

  it("names a close turn after the first step, and cuts in at the turn", () => {
    const { next, said } = hear(trip("walking", 24), [0]);
    expect(said).toEqual([setOff, "… In 20 metres, Turn left now"]);
    expect(hear(next, [14]).said).toEqual(["Turn left onto Zweite Straße"]);
  });

  it("says the first step only if it still holds at the end of a batch", () => {
    const away = [0, 3, 8, 14, 20, 26, 32, 39, 46, 53];
    expect(hear(trip("cycling", 2_000), [0, 0, 0]).said).toEqual([setOff]);
    expect(hear(trip("cycling", 2_000), away).said).toEqual([]);
    expect(hear(trip("cycling", 100), away).said).toEqual([inHundred]);
    // The turn itself does not wait for it.
    expect(hear(trip("walking", 24), [0, 11]).said).toEqual(["Turn left onto Zweite Straße"]);
  });

  it("says no first step once the ship lies beside the line", () => {
    const current = trip("driving", 3_900);
    Object.assign(nth(current.payload.startPackage.route.steps, 0), { ferry: true });
    const quay = fixAt(0, NOW + 1_000, { speed: 0 });
    const beside = { ...quay, timestampMs: NOW + 2_000 };
    beside.coords = [quay.coords[0], quay.coords[1] + 90 / 111_195];
    const said = (fixes: FixInput[]) => {
      const { effects = [] } = processGroundBatch({ session: current, fixes, nowMs: NOW + 2_000 });
      return effects.flatMap((effect) => (effect.kind === "speak" ? [effect.text] : []));
    };
    expect(said([quay])).toEqual([setOff]);
    expect(said([quay, beside])).toEqual([]);
  });

  it("goes on with the next notice when the voice is turned on after the start", () => {
    const { next, said } = hear(trip("walking", 160, { voiceEnabled: false }), [0]);
    expect(said).toEqual([]);
    next.payload.startPackage.settings.voiceEnabled = true;
    expect(hear(next, [15]).said).toEqual(["… In 150 metres, Turn left now"]);
  });

  it("says it again on a new route along the same roads", () => {
    const { next, said } = hear(trip("walking", 2_000), [0]);
    expect(said).toEqual([setOff]);
    const { startPackage } = next.payload;
    const replaced = new GroundNavigationProcessor().replace(next, startPackage, NOW);
    expect(hear((replaced as { session: GroundMobileSession }).session, [1]).said).toEqual([
      setOff,
    ]);
  });

  it("goes on with a stored route whose first step has no words", () => {
    const { next, said } = hear(trip("walking", 120, { words: false }), [0]);
    expect(next.payload.progress).toMatchObject({ currentStepIndex: 0, atStart: false });
    expect(said).toEqual([inHundred]);
  });
});

describe("processGroundBatch on a route that passes one place twice", () => {
  const M = 1 / 111_195;
  // North, around, and north again on a road 10 m beside the first one, which then turns off.
  const geometry = [
    [0, 0],
    [0, 1000],
    [100, 1000],
    [100, 0],
    [10, 0],
    [10, 570],
    [210, 970],
  ].map(([x = 0, y = 0]): [number, number] => [x * M, y * M]);
  const lengths = [1000, 100, 1000, 90, 570, 447, 0];

  /** A session that follows the last road although the traveller is on the first one. */
  function onTheWrongPass(spokenKeys: string[]): GroundMobileSession {
    const base = session();
    const fingerprint = routeFingerprint(geometry);
    return {
      ...base,
      cueLedger: {
        ...base.cueLedger,
        spoken: spokenKeys.map((key) => groundCueId(base.sessionId, fingerprint, key)),
      },
      payload: {
        ...base.payload,
        startPackage: {
          ...base.payload.startPackage,
          route: {
            ...longRoute("driving"),
            geometry,
            distance: 3207,
            steps: lengths.map((distance, i) => ({
              instruction: `Turn ${i}`,
              maneuver: { type: i === 6 ? "arrive" : "turn" },
              geometry: geometry.slice(i, i + 2),
              distance,
              duration: distance / 10,
            })),
          } as never,
        },
        tickState: {
          ...base.payload.tickState,
          onRoute: { alongMeters: 2690 },
          lastAlongMeters: 2690,
          committedStepIndex: 4,
          spokenCues: spokenKeys,
        } as never,
      },
    };
  }

  it("speaks the prompts of the first pass again once it turns out to be the right one", () => {
    let current = onTheWrongPass(["1:far", "1:near", "1:now", "5:far"]);
    const spoken: string[] = [];
    const before = current.cueLedger.spoken;
    for (let i = 0; i < 50; i++) {
      const timestampMs = NOW + i * 1_000;
      const coords: [number, number] = [4 * M, (500 + i * 10) * M];
      const fix = { coords, accuracy: 8, speed: 10, timestampMs };
      const outcome = processGroundBatch({
        session: current,
        fixes: [fix],
        nowMs: timestampMs,
      });
      current = outcome.session as GroundMobileSession;
      for (const effect of outcome.effects ?? [])
        if (effect.kind === "speak") spoken.push(effect.cueId);
    }
    expect(spoken.slice(-3).map((id) => id.split(":").slice(-2).join(":"))).toEqual([
      "1:far",
      "1:near",
      "1:now",
    ]);
    // The native audio module skips every identifier it has spoken before.
    expect(new Set([...before, ...spoken]).size).toBe(before.length + spoken.length);
  });

  it("does not speak a prompt of the wrong pass from the batch that shows the right one", () => {
    const fixes = Array.from({ length: 22 }, (_, i) => ({
      coords: [4 * M, (500 + i * 10) * M] as [number, number],
      accuracy: 8,
      speed: 10,
      timestampMs: NOW + i * 1_000,
    }));
    const outcome = processGroundBatch({
      session: onTheWrongPass([]),
      fixes,
      nowMs: NOW + 22_000,
    });
    const next = outcome.session as GroundMobileSession;
    expect((next.payload.progress as { currentStepIndex: number }).currentStepIndex).toBe(0);
    for (const effect of outcome.effects ?? [])
      if (effect.kind === "speak") expect(effect.cueId).toContain(":1:");
  });
});

it("works out the route once and leaves the session it was given as it is", () => {
  const frozen = session();
  const deepFreeze = (value: unknown): void => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    }
  };
  deepFreeze(frozen);
  const before = structuredClone(frozen);

  resetRouteMatcherCounters();
  setRouteMatcherCounting(true);
  let current = frozen;
  for (let index = 0; index < 3; index += 1) {
    const atMs = NOW + index * 1_000;
    const fixes = [fixAt(index, atMs)];
    current = processGroundBatch({ session: current, fixes, nowMs: atMs }).session;
  }
  const { preparations } = readRouteMatcherCounters();
  setRouteMatcherCounting(false);
  resetRouteMatcherCounters();

  expect(preparations).toBe(1);
  expect(frozen).toEqual(before);
});

describe("GroundNavigationProcessor", () => {
  const processor = () => new GroundNavigationProcessor();

  describe("with fixes that are too poor to use", () => {
    const poorAt = (timestampMs: number) => fixAt(6, timestampMs, { accuracy: 5_000 });

    /** Coasted to 360 m, with a level crossing just ahead that nobody has heard of yet. */
    function coasted(): GroundMobileSession {
      const { session: moved } = processor().processFixes(session(), [fixAt(5, NOW)], NOW);
      const { payload } = moved;
      const coord: [number, number] = [8.6862, 50.11];
      const hazards = {
        incidents: [],
        incidentsComplete: true,
        incidentsMissing: false,
        alerts: [{ id: "x1", type: "railway_crossing" as const, coord, alongMeters: 440 }],
      };
      return {
        ...moved,
        payload: {
          ...payload,
          coasting: true,
          startPackage: { ...payload.startPackage, hazards },
        },
      };
    }

    it("warns of nothing and asks for nothing from a position that is an old one", () => {
      const later = NOW + 600_000;
      const effects = (fix: FixInput) =>
        processor()
          .processFixes(coasted(), [fix], later)
          .effects?.map(({ kind }) => kind);
      expect(effects(fixAt(5, later))).toEqual(
        expect.arrayContaining(["speak", "request-hazards"]),
      );
      expect(effects(poorAt(later))).toEqual(["publish-snapshot"]);
    });

    it("tells the page at once, and only once", () => {
      const first = processor().processFixes(coasted(), [poorAt(NOW + 1_000)], NOW + 1_000);
      expect(first.session.payload.weakGps).toBe(true);
      expect(first.effects).toEqual([{ kind: "publish-snapshot", immediate: true }]);

      const second = processor().processFixes(first.session, [poorAt(NOW + 2_000)], NOW + 2_000);
      expect(second).toEqual({ session: first.session });
      expect(second.session).toBe(first.session);
    });

    it("still gives up a request for a route that nobody answered", () => {
      const current = coasted();
      current.payload.weakGps = true;
      current.payload.offRoute = true;
      current.payload.reroute = {
        status: "in-flight",
        requestId: "lost",
        requestedAtMs: NOW,
        attempts: 0,
      };
      const later = NOW + 600_000;
      const { session: next, effects } = processor().processFixes(current, [poorAt(later)], later);
      expect(next.payload.reroute).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
      expect(next.revision).toBe(current.revision + 1);
      expect(effects).toEqual([{ kind: "publish-snapshot", immediate: true }]);
    });
  });

  it("refuses a package the engine could not guide", () => {
    const startPackage = session().payload.startPackage;
    const result = processor().prepare(
      { ...startPackage, route: { ...startPackage.route, mode: "walking" } } as never,
      { sessionId: "session-1", nowMs: NOW, permissionMode: "background" },
    );

    expect(result).toEqual({ ok: false, code: "mode-mismatch" });
  });

  it("records a reroute intent rather than performing one", () => {
    const current = session();
    // Far off the route, repeatedly, until the engine asks for a reroute.
    const away = Array.from({ length: 20 }, (_, index) =>
      fixAt(5, NOW + index * 1_000, { coords: [8.75, 50.2] }),
    );

    const mutation = processor().processFixes(current, away, NOW + 20_000);
    const next = mutation.session as GroundMobileSession;

    expect(next.payload.reroute).toMatchObject({
      status: "in-flight",
      requestedAtMs: NOW + 20_000,
    });
    expect(mutation.effects).toContainEqual({
      kind: "request-reroute",
      requestId: next.payload.reroute.requestId,
    });
  });

  it("keeps a route that was asked for aboard, beside the ferry's line on the map", () => {
    const aside = 400 / 111_195;
    const positions = Array.from({ length: 20 }, (_, index) =>
      fixAt(index * 0.2, NOW + index * 1_000, { coords: [8.68 + index * 0.0002, 50.11 + aside] }),
    );
    const askedFrom = (origin: [number, number]) => {
      const current = session();
      const { route, destinationWaypoints } = current.payload.startPackage;
      nth(route.steps, 0).ferry = true;
      destinationWaypoints.unshift(origin);
      const { session: next, effects = [] } = processor().processFixes(
        current,
        positions,
        NOW + 20_000,
      );
      const { reroute, coastingAnchor } = (next as GroundMobileSession).payload;
      // An estimate along the line would announce the landing before the ship is there.
      expect(coastingAnchor?.speedMps).toBe(0);
      expect(effects.some(({ kind }) => kind === "request-reroute")).toBe(
        reroute.status === "in-flight",
      );
      return reroute.status;
    };
    expect(askedFrom([8.68, 50.11 + aside])).toBe("idle");
    expect(askedFrom([8.68, 50.11])).toBe("in-flight");
  });

  it("lets it be when the batch ends back on the route", () => {
    const away = Array.from({ length: 20 }, (_, index) =>
      fixAt(5, NOW + index * 1_000, { coords: [8.75, 50.2] }),
    );
    const { session: next, effects } = processor().processFixes(
      session(),
      [...away, fixAt(6, NOW + 20_000)],
      NOW + 20_000,
    );

    expect((next as GroundMobileSession).payload).toMatchObject({
      offRoute: false,
      reroute: { status: "idle" },
      // Nothing was asked for, so a closure further on need not wait.
      tickState: { lastRerouteAtMs: null },
    });
    expect(effects?.map(({ kind }) => kind)).not.toContain("request-reroute");
    expect(next.cueLedger.events).toEqual([]);
  });

  it("asks for a new route when the driver has turned back on the same road", () => {
    const back = Array.from({ length: 20 }, (_, index) =>
      fixAt(30 - index * 0.2, NOW + index * 1_000, { heading: 270 }),
    );
    const { session: next, effects } = processor().processFixes(session(), back, NOW + 20_000);

    expect((next as GroundMobileSession).payload.offRoute).toBe(false);
    expect(effects?.map(({ kind }) => kind)).toContain("request-reroute");
  });

  it("shows the matched limit and asks for the next stretch as the known one ends", () => {
    const current = session();
    const { route } = current.payload.startPackage;
    current.payload.startPackage.speedLimits = route.geometry
      .slice(1)
      .map((_, index) => (index < 10 ? 50 : 30));
    current.payload.startPackage.signalsAlong = [];
    current.payload.startPackage.signalSpans = [{ from: 0, to: 1_000 }];

    const mutation = processor().processFixes(current, [fixAt(5.5, NOW)], NOW);
    const request = {
      kind: "request-references",
      routeId: current.payload.startPackage.routeId,
    };

    expect((mutation.session as GroundMobileSession).payload.currentSpeedLimit).toBe(50);
    expect(mutation.effects).toContainEqual(request);

    // The stored session remembers the request, also after a restart of the app.
    const stored = parseMobileSession(JSON.stringify(mutation.session));
    if (!stored.ok || stored.session.kind !== "ground") throw new Error("not stored");
    const later = NOW + 1_000;
    expect(
      processor().processFixes(stored.session, [fixAt(5.6, later)], later).effects,
    ).not.toContainEqual(request);
  });

  describe("an offered route", () => {
    function offered(divergesAtMeters: number): GroundMobileSession {
      const current = session();
      const { startPackage } = current.payload;
      startPackage.offer = { offerId: "o1", startPackage, savedSeconds: 400, divergesAtMeters };
      return current;
    }
    const offerAfter = (current: GroundMobileSession, fixes: FixInput[]) => {
      const { session: next } = processor().processFixes(current, fixes, NOW + 20_000);
      return (next as GroundMobileSession).payload.startPackage.offer?.offerId;
    };

    it("stands until the traveller has passed the place where it turns off", () => {
      const at = [fixAt(9, NOW + 19_000), fixAt(10, NOW + 20_000)];
      expect(offerAfter(offered(1_000), at)).toBe("o1");
      expect(offerAfter(offered(500), at)).toBeUndefined();
    });

    it("is withdrawn off the route, from where it does not start", () => {
      const away = Array.from({ length: 20 }, (_, index) =>
        fixAt(5, NOW + index * 1_000, { coords: [8.75, 50.2] }),
      );
      expect(offerAfter(offered(3_000), away)).toBeUndefined();
    });
  });

  it("sends no second request while one is open", () => {
    const current = session();
    current.payload.reroute = {
      status: "in-flight",
      requestId: "open",
      requestedAtMs: NOW + 15_000,
      attempts: 0,
    };
    const away = Array.from({ length: 20 }, (_, index) =>
      fixAt(5, NOW + index * 1_000, { coords: [8.75, 50.2] }),
    );

    const mutation = processor().processFixes(current, away, NOW + 20_000);

    expect((mutation.session as GroundMobileSession).payload.reroute.requestId).toBe("open");
    expect(mutation.effects).not.toContainEqual(
      expect.objectContaining({ kind: "request-reroute" }),
    );
  });

  it("waits for the network instead of asking while offline", () => {
    const current = session();
    current.connectivity = "offline";
    const away = Array.from({ length: 20 }, (_, index) =>
      fixAt(5, NOW + index * 1_000, { coords: [8.75, 50.2] }),
    );

    const mutation = processor().processFixes(current, away, NOW + 20_000);

    expect((mutation.session as GroundMobileSession).payload.reroute.status).toBe("unavailable");
    expect(mutation.effects).not.toContainEqual(
      expect.objectContaining({ kind: "request-reroute" }),
    );
  });

  it("keeps a track as it is and asks the server for nothing", () => {
    const track = session("walking");
    track.connectivity = "online";
    Object.assign(track.payload.startPackage, {
      followsTrack: true,
      settings: groundSettingsFixture({ incidentAlerts: true, avoidIncidents: true }),
    });
    const effects: SessionEffect[] = [...referenceRequestEffects(track)];
    let current = track;
    const walk = (atMs: number, coords: [number, number]) => {
      const fix = { coords, accuracy: 5, speed: 1.4, timestampMs: atMs };
      const mutation = processor().processFixes(current, [fix], atMs);
      effects.push(...(mutation.effects ?? []));
      current = mutation.session;
    };
    walk(NOW, [8.69, 50.11]);
    // A hundred metres beside the track for ten minutes.
    for (let i = 1; i <= 120; i += 1) walk(NOW + i * 5_000, [8.69 + i * 0.0001, 50.111]);

    expect(current.payload).toMatchObject({ offRoute: true, reroute: { status: "idle" } });
    expect(current.payload.startPackage).toEqual(track.payload.startPackage);
    expect(new Set(effects.map(({ kind }) => kind))).toEqual(
      new Set(["publish-snapshot", "speak"]),
    );
    expect(effects.filter(({ kind }) => kind === "speak")).toHaveLength(1);

    walk(NOW + 610_000, [8.702, 50.11]);
    expect(current.payload.offRoute).toBe(false);
  });

  it("clears a failed reroute once the user is back on the route", () => {
    const current = session();
    current.payload.reroute = { status: "failed", attempts: 5, nextAttemptAtMs: NOW + 30_000 };

    const mutation = processor().processFixes(current, [fixAt(20, NOW)], NOW);

    expect((mutation.session as GroundMobileSession).payload.reroute).toEqual({
      status: "idle",
      attempts: 0,
    });
  });

  it("resets every geometry-indexed value on replacement", () => {
    const current = session();
    const advanced = processGroundBatch({
      session: current,
      fixes: [fixAt(20, NOW)],
      nowMs: NOW,
    }).session as GroundMobileSession;
    advanced.payload.offRoute = true;
    advanced.payload.coasting = true;
    advanced.payload.currentSpeedLimit = 50;

    const outcome = processor().replace(advanced, current.payload.startPackage, NOW + 1_000);

    expect("ok" in outcome && outcome.ok === false).toBe(false);
    const next = (outcome as { session: GroundMobileSession }).session;
    expect(next.payload.progress).toBeNull();
    expect(next.payload.offRoute).toBe(false);
    expect(next.payload.coasting).toBe(false);
    expect(next.payload.currentSpeedLimit).toBeNull();
    expect(next.payload.tickState.offRouteScore).toBe(0);
    // Where the traveller was does not depend on the route; older fixes must not follow it.
    expect(next.lastAcceptedFix).toEqual(advanced.lastAcceptedFix);
    expect(next.payload.startPackage.routeId).not.toBe(advanced.payload.startPackage.routeId);
  });

  it("refuses a replacement that changes mode", () => {
    const current = session("driving");
    const walking = { ...session("walking").payload.startPackage };

    const outcome = processor().replace(current, walking, NOW);

    expect(outcome).toEqual({ ok: false, code: "mode-changed" });
  });

  it("refuses a replacement after the session ended", () => {
    const current = { ...session(), status: "arrived" as const };

    const outcome = processor().replace(current, current.payload.startPackage, NOW);

    expect(outcome).toEqual({ ok: false, code: "not-active" });
  });

  it("retries a reroute only when the network was what stopped it", () => {
    const current = session();
    current.payload.reroute = { status: "unavailable", attempts: 1 };

    const retry = processor().onConnectivityRestored(current, NOW);

    expect(retry.effects).toEqual([{ kind: "request-reroute", requestId: expect.any(String) }]);
  });

  it.each(["idle", "in-flight", "failed"] as const)(
    "asks for no reroute on reconnect when its state is %s",
    (status) => {
      const current = session();
      current.payload.reroute = { status, attempts: 0 };
      current.payload.hazardsAsked = { atMs: NOW - 1_000, bucket: 0 };

      const restored = processor().onConnectivityRestored(current, NOW);

      expect(restored.effects).toBeUndefined();
      // What the outage may have cost an answer is asked for again.
      expect(restored.session.payload).not.toHaveProperty("hazardsAsked");
    },
  );
});
