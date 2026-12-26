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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groundSessionFixture } from "../testing/groundFixture";
import { nth } from "../testing/nth";
import { GroundNavigationProcessor } from "./GroundNavigationProcessor";
import { GroundRouteCache, processGroundBatch } from "./groundBatch";
import { groundCueId } from "./groundCue";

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

describe("processGroundBatch parity with processFix", () => {
  it.each(GROUND_MODES)("matches the engine for one fix in %s", (mode) => {
    const current = session(mode);
    const fix = fixAt(5, NOW);

    const outcome = processGroundBatch({
      session: current,
      fixes: [fix],
      nowMs: NOW,
      cache: new GroundRouteCache(),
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
        cache: new GroundRouteCache(),
      });
    };
    expect(run("early").effects).toContainEqual(expect.objectContaining({ kind: "speak" }));
    expect(run("normal").effects?.filter((effect) => effect.kind === "speak")).toEqual([]);
  });
});

describe("processGroundBatch equivalence under restart and batching", () => {
  const trace = Array.from({ length: 12 }, (_, index) => fixAt(index, NOW + index * 1_000));

  /** Feeds a trace one call at a time, optionally with a fresh cache each time. */
  function drive(fixes: readonly FixInput[][], recreateCache: boolean) {
    let current = session();
    let cache = new GroundRouteCache();
    for (const group of fixes) {
      if (recreateCache) cache = new GroundRouteCache();
      const outcome = processGroundBatch({
        session: current,
        fixes: group,
        nowMs: nth(group, -1).timestampMs,
        cache,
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
      cache: new GroundRouteCache(),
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
      cache: new GroundRouteCache(),
    }).session as GroundMobileSession;
    const progressBefore = first.payload.progress;

    const second = processGroundBatch({
      session: first,
      // Far beyond the driving accuracy cap, so the engine rejects it outright.
      fixes: [fixAt(6, NOW + 1_000, { accuracy: 5_000 })],
      nowMs: NOW + 1_000,
      cache: new GroundRouteCache(),
    }).session as GroundMobileSession;

    expect(second.payload.weakGps).toBe(true);
    expect(second.payload.progress).toEqual(progressBefore);
    expect(second.lastAcceptedFix).toEqual(first.lastAcceptedFix);
  });

  it("records the accepted fix, and only the accepted fix", () => {
    const outcome = processGroundBatch({
      session: session(),
      fixes: [fixAt(3, NOW), fixAt(4, NOW + 1_000, { accuracy: 5_000 })],
      nowMs: NOW + 1_000,
      cache: new GroundRouteCache(),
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
      cache: new GroundRouteCache(),
    }).session as GroundMobileSession;

    expect(outcome.payload.offRoute).toBe(true);
  });

  it("waits for a real destination fix before completing a coasted session", () => {
    const cache = new GroundRouteCache();
    const current = session();
    current.payload.coasting = true;
    const coasted = processGroundBatch({
      session: current,
      fixes: [fixAt(59, NOW, { coasted: true })],
      nowMs: NOW,
      cache,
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
      cache,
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
  const cache = new GroundRouteCache();
  const spoken: string[] = [];
  for (let i = 0; i <= 400 / metersPerFix && current.status === "active"; i++) {
    const timestampMs = NOW + i * 1_000;
    const lng = end[0] - (400 - i * metersPerFix) / (111_195 * Math.cos((50.11 * Math.PI) / 180));
    const outcome = processGroundBatch({
      session: current,
      fixes: [{ coords: [lng, 50.11], accuracy: 5, speed: metersPerFix, timestampMs }],
      nowMs: timestampMs,
      cache,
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
      cache: new GroundRouteCache(),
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
      cache: new GroundRouteCache(),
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
      cache: new GroundRouteCache(),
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
      cache: new GroundRouteCache(),
    });

    expect((outcome.effects ?? []).filter((e) => e.kind === "speak")).toEqual([]);
    // The engine still progressed, so turning voice back on does not replay.
    expect((outcome.session as GroundMobileSession).cueLedger.spoken.length).toBeGreaterThan(0);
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
    const cache = new GroundRouteCache();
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
        cache,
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
      cache: new GroundRouteCache(),
    });
    const next = outcome.session as GroundMobileSession;
    expect((next.payload.progress as { currentStepIndex: number }).currentStepIndex).toBe(0);
    for (const effect of outcome.effects ?? [])
      if (effect.kind === "speak") expect(effect.cueId).toContain(":1:");
  });
});

describe("GroundRouteCache retention across reloaded sessions", () => {
  beforeEach(() => {
    resetRouteMatcherCounters();
    setRouteMatcherCounting(true);
  });
  afterEach(() => {
    setRouteMatcherCounting(false);
    resetRouteMatcherCounters();
  });

  const preparations = () => readRouteMatcherCounters().preparations;

  /** What storage does on every load: validated, deep-copied, fresh arrays. */
  function reloaded(current: GroundMobileSession): GroundMobileSession {
    return structuredClone(current);
  }

  function withGeometry(
    current: GroundMobileSession,
    geometry: Array<[number, number]>,
  ): GroundMobileSession {
    const next = structuredClone(current);
    next.payload.startPackage.route.geometry = geometry as never;
    return next;
  }

  /** Runs one fix on a brand-new cache, the reference for any reuse. */
  function cold(current: GroundMobileSession, fix: FixInput) {
    return processGroundBatch({
      session: structuredClone(current),
      fixes: [fix],
      nowMs: fix.timestampMs,
      cache: new GroundRouteCache(),
    });
  }

  it("matches a cold cache after every reused call", () => {
    const warm = new GroundRouteCache();
    let reusedState = session();
    let coldState = session();
    for (let index = 0; index < 10; index += 1) {
      const fix = fixAt(index, NOW + index * 1_000);
      reusedState = processGroundBatch({
        session: reloaded(reusedState),
        fixes: [fix],
        nowMs: fix.timestampMs,
        cache: warm,
      }).session as GroundMobileSession;
      coldState = processGroundBatch({
        session: reloaded(coldState),
        fixes: [fix],
        nowMs: fix.timestampMs,
        cache: new GroundRouteCache(),
      }).session as GroundMobileSession;
      expect(reusedState).toEqual(coldState);
    }
  });

  it("prepares again for a new session with identical geometry", () => {
    const cache = new GroundRouteCache();
    const first = session();
    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });
    const second = { ...reloaded(first), sessionId: "another-session" };
    processGroundBatch({
      session: second,
      fixes: [fixAt(2, NOW + 1_000)],
      nowMs: NOW + 1_000,
      cache,
    });

    expect(preparations()).toBe(2);
  });

  it("prepares again when one interior coordinate changes beneath the same fingerprint", () => {
    const cache = new GroundRouteCache();
    const first = session();
    const edited = withGeometry(first, structuredClone(first.payload.startPackage.route.geometry));
    // A sub-metre edit (about 0.4 m) within the fingerprint's rounding: a
    // fingerprint-keyed reuse would treat this as the same road.
    nth(edited.payload.startPackage.route.geometry, 30)[1] += 4e-6;
    expect(routeFingerprint(edited.payload.startPackage.route.geometry)).toBe(
      routeFingerprint(first.payload.startPackage.route.geometry),
    );

    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });
    const fix = fixAt(2, NOW + 1_000);
    const reused = processGroundBatch({
      session: edited,
      fixes: [fix],
      nowMs: fix.timestampMs,
      cache,
    });

    expect(preparations()).toBe(2);
    expect(cache.routeFor(edited).route.geometry[30]).toEqual(
      edited.payload.startPackage.route.geometry[30],
    );
    expect(reused.session).toEqual(cold(edited, fix).session);
  });

  it("prepares again when the geometry gains or loses vertices", () => {
    const cache = new GroundRouteCache();
    const first = session();
    const geometry = first.payload.startPackage.route.geometry as Array<[number, number]>;
    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });

    const shorter = withGeometry(first, geometry.slice(0, -1));
    processGroundBatch({
      session: shorter,
      fixes: [fixAt(2, NOW + 1_000)],
      nowMs: NOW + 1_000,
      cache,
    });
    expect(preparations()).toBe(2);
    expect(cache.routeFor(shorter).route.geometry).toHaveLength(geometry.length - 1);

    const longer = withGeometry(first, [...geometry, [8.68 + 60 * 0.001, 50.11]]);
    processGroundBatch({
      session: longer,
      fixes: [fixAt(3, NOW + 2_000)],
      nowMs: NOW + 2_000,
      cache,
    });
    expect(preparations()).toBe(3);
    expect(cache.routeFor(longer).route.geometry).toHaveLength(geometry.length + 1);
  });

  it("prepares again after invalidate and on a cold cache", () => {
    const cache = new GroundRouteCache();
    const first = session();
    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });
    processGroundBatch({
      session: reloaded(first),
      fixes: [fixAt(2, NOW + 1_000)],
      nowMs: NOW + 1_000,
      cache,
    });
    expect(preparations()).toBe(1);

    cache.invalidate();
    processGroundBatch({
      session: reloaded(first),
      fixes: [fixAt(3, NOW + 2_000)],
      nowMs: NOW + 2_000,
      cache,
    });
    expect(preparations()).toBe(2);

    processGroundBatch({
      session: reloaded(first),
      fixes: [fixAt(4, NOW + 3_000)],
      nowMs: NOW + 3_000,
      cache: new GroundRouteCache(),
    });
    expect(preparations()).toBe(3);
  });

  it("owns its geometry: later edits to an input array cannot poison the index", () => {
    const cache = new GroundRouteCache();
    const first = session();
    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });
    const owned = cache.routeFor(first).route.geometry;
    const snapshot = structuredClone(owned);
    expect(owned).not.toBe(first.payload.startPackage.route.geometry);

    // The caller edits the array it handed in; the retained copy is unaffected.
    nth(first.payload.startPackage.route.geometry as Array<[number, number]>, 10)[1] += 0.5;
    expect(cache.routeFor(reloaded(session())).route.geometry).toEqual(snapshot);
    expect(preparations()).toBe(1);

    // And the edited geometry is recognised as a different road.
    const edited = reloaded(first);
    processGroundBatch({
      session: edited,
      fixes: [fixAt(2, NOW + 1_000)],
      nowMs: NOW + 1_000,
      cache,
    });
    expect(preparations()).toBe(2);
    expect(cache.routeFor(edited).route.geometry[10]?.[1]).toBeCloseTo(50.61);
  });

  it("does not mutate the session or route it was given", () => {
    const frozen = structuredClone(session());
    const deepFreeze = (value: unknown): void => {
      if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) deepFreeze(child);
      }
    };
    deepFreeze(frozen);
    const before = structuredClone(frozen);
    const cache = new GroundRouteCache();

    for (let index = 0; index < 3; index += 1) {
      processGroundBatch({
        session: frozen,
        fixes: [fixAt(index, NOW + index * 1_000)],
        nowMs: NOW + index * 1_000,
        cache,
      });
    }

    expect(frozen).toEqual(before);
    expect(preparations()).toBe(1);
  });

  it("uses the newest route metadata even when the geometry is reused", () => {
    const cache = new GroundRouteCache();
    const first = session();
    processGroundBatch({ session: first, fixes: [fixAt(1, NOW)], nowMs: NOW, cache });

    const changed = reloaded(first);
    const route = changed.payload.startPackage.route as unknown as {
      distance: number;
      duration: number;
      steps: Array<{ distance: number; duration: number }>;
      segmentSpeedLimits: number[];
    };
    route.distance = 5_300;
    route.duration = 480;
    Object.assign(nth(route.steps, 0), { distance: 1_300, duration: 100 });
    Object.assign(nth(route.steps, 1), { distance: 4_000, duration: 380 });
    route.segmentSpeedLimits = Array.from({ length: 59 }, () => 30);

    const fixes = Array.from({ length: 25 }, (_, index) =>
      fixAt(index + 2, NOW + (index + 1) * 1_000),
    );
    const reused = processGroundBatch({ session: changed, fixes, nowMs: NOW + 26_000, cache });
    expect(preparations()).toBe(1);
    const fresh = processGroundBatch({
      session: structuredClone(changed),
      fixes,
      nowMs: NOW + 26_000,
      cache: new GroundRouteCache(),
    });

    expect(reused).toEqual(fresh);
    expect((reused.session as GroundMobileSession).payload.currentSpeedLimit).toBe(30);

    // The metadata change is observable: the same fixes on the original route
    // give a different result, so reusing the old route would have been caught.
    const original = processGroundBatch({
      session: reloaded(first),
      fixes,
      nowMs: NOW + 26_000,
      cache: new GroundRouteCache(),
    });
    expect(original.session).not.toEqual(reused.session);
  });
});

describe("GroundNavigationProcessor", () => {
  const processor = () => new GroundNavigationProcessor();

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
      cache: new GroundRouteCache(),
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
