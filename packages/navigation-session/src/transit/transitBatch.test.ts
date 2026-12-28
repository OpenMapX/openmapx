import {
  DEFAULT_TRANSIT_TICK_OPTIONS,
  type FixInput,
  parseMobileSession,
  processTransitFix,
  type TransitMobileSession,
} from "@openmapx/core/navigation";
import type { ServiceAlert, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { nth } from "../testing/nth";
import { FIXTURE_FINGERPRINT, transitSessionFixture } from "../testing/transitFixture";
import { applyTransitReplacement } from "./TransitNavigationProcessor";
import { processTransitBatch, TransitItineraryCache } from "./transitBatch";

const NOW = new Date("2026-08-09T08:05:00Z").getTime();

function session(overrides: Partial<TransitMobileSession> = {}): TransitMobileSession {
  const base = transitSessionFixture(overrides);
  return {
    ...base,
    startedAtMs: NOW - 5 * 60_000,
    updatedAtMs: NOW,
    expiresAtMs: NOW + 12 * 60 * 60_000,
    ...overrides,
  } as TransitMobileSession;
}

function fixAt(timestampMs: number, overrides: Partial<FixInput> = {}): FixInput {
  return { coords: [8.68, 50.11], accuracy: 10, timestampMs, ...overrides };
}

function run(input: {
  session?: TransitMobileSession;
  fixes?: FixInput[];
  nowMs?: number;
  cache?: TransitItineraryCache;
  action?: import("@openmapx/core/navigation").TransitRiderAction;
}) {
  return processTransitBatch({
    session: input.session ?? session(),
    fixes: input.fixes ?? [],
    nowMs: input.nowMs ?? NOW,
    cache: input.cache ?? new TransitItineraryCache(),
    action: input.action,
  });
}

describe("processTransitBatch parity with the shared engine", () => {
  it("matches the engine for one fix", () => {
    const current = session();
    const fix = fixAt(NOW);

    const outcome = run({ session: current, fixes: [fix] });

    const direct = processTransitFix({
      itinerary: current.payload.startPackage.itinerary as never,
      captures: current.payload.startPackage.captures,
      state: current.payload.tickState as never,
      fix,
      nowMs: NOW,
      options: { ...DEFAULT_TRANSIT_TICK_OPTIONS, itineraryFingerprint: FIXTURE_FINGERPRINT },
    });

    const next = outcome.session as TransitMobileSession;
    const { lastAcceptedFix: _fix, ...durable } = direct.state;
    expect(next.payload.tickState).toEqual(durable);
    expect(next.lastAcceptedFix).toEqual(direct.state.lastAcceptedFix);
    expect(next.payload.confidence).toBe(direct.confidence);
    expect(next.cueLedger.events).toEqual(direct.events.map(({ id }) => id));
  });

  it("matches the engine for a wake-up that carried no fix", () => {
    // A rider underground produces nothing for twenty minutes; the engine still
    // has to advance the leg from the schedule.
    const current = session();

    const outcome = run({ session: current, fixes: [] });

    const direct = processTransitFix({
      itinerary: current.payload.startPackage.itinerary as never,
      captures: current.payload.startPackage.captures,
      state: current.payload.tickState as never,
      nowMs: NOW,
      options: { ...DEFAULT_TRANSIT_TICK_OPTIONS, itineraryFingerprint: FIXTURE_FINGERPRINT },
    });

    expect((outcome.session as TransitMobileSession).payload.tickState).toEqual(direct.state);
    expect((outcome.session as TransitMobileSession).payload.confidence).toBe(direct.confidence);
  });
});

describe("processTransitBatch commits", () => {
  it.each([{ fixes: [] }, { fixes: [fixAt(NOW - 2_000), fixAt(NOW - 1_000), fixAt(NOW)] }])(
    "commits one revision and snapshot per callback (%p)",
    ({ fixes }) => {
      const current = session();

      const outcome = run({
        session: current,
        fixes,
      });

      expect(outcome.session.revision).toBe(current.revision + 1);
      expect(
        (outcome.effects ?? []).filter((effect) => effect.kind === "publish-snapshot"),
      ).toHaveLength(1);
    },
  );

  it("keeps complete moving progress and cue state across batched, single and cold-cache callbacks", () => {
    const initial = session();
    const itinerary = initial.payload.startPackage.itinerary as {
      legs: Array<Record<string, unknown>>;
    };
    Object.assign(nth(itinerary.legs, 0), {
      from: { name: "Home", lat: 50.11, lng: 8.67 },
      to: { name: "Platform", lat: 50.11, lng: 8.68 },
      geometry: {
        type: "LineString",
        coordinates: [
          [8.67, 50.11],
          [8.68, 50.11],
        ],
      },
    });
    const fixes = [8.672, 8.676, 8.679].map((lng, index) =>
      fixAt(NOW - (3 - index) * 60_000, { coords: [lng, 50.11] }),
    );
    const batched = run({
      session: structuredClone(initial),
      fixes,
      nowMs: nth(fixes, -1).timestampMs,
    }).session as TransitMobileSession;
    expect(batched.lastAcceptedFix?.coords).toEqual([8.679, 50.11]);
    expect(batched.payload.progress).not.toBeNull();
    for (const recreate of [false, true]) {
      let current = structuredClone(initial);
      let cache = new TransitItineraryCache();
      for (const fix of fixes) {
        if (recreate) cache = new TransitItineraryCache();
        current = run({ session: current, fixes: [fix], nowMs: fix.timestampMs, cache })
          .session as TransitMobileSession;
      }
      expect(current.payload).toEqual(batched.payload);
      expect(current.lastAcceptedFix).toEqual(batched.lastAcceptedFix);
      expect(current.cueLedger).toEqual(batched.cueLedger);
    }
  });
});

describe("processTransitBatch events", () => {
  /** A session far enough along that the engine has something to say. */
  function riding(): TransitMobileSession {
    const base = session();
    return {
      ...base,
      payload: {
        ...base.payload,
        tickState: {
          ...base.payload.tickState,
          phase: "riding",
          currentLegIndex: 1,
          legEnteredAtMs: NOW - 60_000,
        },
      },
    } as TransitMobileSession;
  }

  it("never advances or emits a transfer from elapsed schedule alone", () => {
    const outcome = run({ session: riding(), nowMs: new Date("2026-08-09T08:42:00Z").getTime() });
    expect((outcome.session as TransitMobileSession).payload.tickState.phase).toBe("riding");
    expect(outcome.session.cueLedger.events).toEqual([]);
  });

  it("records explicit alighting and transfer once, and shows them at once", () => {
    const first = run({ session: riding(), action: { type: "alight", legIndex: 1 } });
    expect(first.session.cueLedger.events).toEqual([
      expect.stringContaining(":alight:"),
      expect.stringContaining(":transfer:"),
    ]);
    expect(first.effects).toContainEqual({ kind: "publish-snapshot", immediate: true });
    const second = run({ session: first.session as TransitMobileSession });
    expect(second.session.cueLedger.events).toEqual(first.session.cueLedger.events);
    expect(second.effects).toContainEqual({ kind: "publish-snapshot", immediate: false });
  });
  it("records a confirmed action without speaking when voice is disabled", () => {
    const muted = riding();
    muted.payload.startPackage.settings.voiceEnabled = false;
    const outcome = run({ session: muted, action: { type: "alight", legIndex: 1 } });
    expect((outcome.effects ?? []).filter((e) => e.kind === "speak")).toEqual([]);
    expect(outcome.session.cueLedger.events.length).toBeGreaterThan(0);
  });

  it("preserves an active session from alighting through the final walk", () => {
    const current = riding();
    const itinerary = current.payload.startPackage.itinerary as {
      legs: Array<{ geometry?: { coordinates: [number, number][] } }>;
    };
    nth(itinerary.legs, 1).geometry = {
      coordinates: [
        [8.68, 50.11],
        [8.64, 50.11],
      ],
    };
    nth(itinerary.legs, 2).geometry = {
      coordinates: [
        [8.64, 50.11],
        [8.63, 50.11],
      ],
    };
    const alightAt = new Date("2026-08-09T08:40:00Z").getTime();
    const alight = run({
      session: current,
      fixes: [fixAt(alightAt, { coords: [8.64, 50.11] })],
      nowMs: alightAt,
      action: { type: "alight", legIndex: 1 },
    });

    expect(alight.session.status).toBe("active");
    expect((alight.session as TransitMobileSession).payload.tickState.phase).toBe("walking");
    expect(alight.session.cueLedger.events).toContainEqual(expect.stringContaining(":alight:"));

    (nth(itinerary.legs, 2) as unknown as { to: unknown }).to = {
      name: "Office",
      lng: 8.63,
      lat: 50.11,
    };
    const destinationAt = alightAt + 5 * 60_000;
    const destination = run({
      session: alight.session as TransitMobileSession,
      fixes: [fixAt(destinationAt, { coords: [8.63, 50.11] })],
      nowMs: destinationAt,
    });
    expect(destination.session.status).toBe("arrived");
  });

  it("commits an arrival whose event was already spent", () => {
    const base = riding();
    const itinerary = base.payload.startPackage.itinerary as {
      legs: Array<{ geometry?: { coordinates: [number, number][] }; to?: unknown }>;
    };
    nth(itinerary.legs, 1).geometry = {
      coordinates: [
        [8.68, 50.11],
        [8.64, 50.11],
      ],
    };
    nth(itinerary.legs, 2).geometry = {
      coordinates: [
        [8.64, 50.11],
        [8.63, 50.11],
      ],
    };
    nth(itinerary.legs, 2).to = { name: "Office", lng: 8.63, lat: 50.11 };
    const current = {
      ...base,
      payload: {
        ...base.payload,
        tickState: {
          ...base.payload.tickState,
          phase: "walking",
          currentLegIndex: 2,
          emittedEventIds: [`${FIXTURE_FINGERPRINT}:arrival:2`],
        },
      },
    } as TransitMobileSession;
    const arriveAt = new Date("2026-08-09T08:45:00Z").getTime();

    const outcome = run({
      session: current,
      fixes: [fixAt(arriveAt, { coords: [8.63, 50.11] })],
      nowMs: arriveAt,
    });

    expect((outcome.session as TransitMobileSession).payload.tickState.phase).toBe("arrived");
    expect(outcome.session.cueLedger.events).toEqual([]);
    expect(outcome.session.status).toBe("arrived");

    const later = run({
      session: outcome.session as TransitMobileSession,
      fixes: [fixAt(arriveAt + 1_000, { coords: [8.63, 50.11] })],
      nowMs: arriveAt + 1_000,
    });
    expect(later.session.status).toBe("arrived");
  });
});

describe("processTransitBatch speech", () => {
  type Rider = import("@openmapx/core/navigation").TransitRiderAction["type"];
  const S1 = "Board the S1 towards Wiesbaden on platform 3";
  const U4 = "Board the U4 towards Bockenheim";

  /** A walk to the S1, then the U4 from the stop where the S1 is left, after `between`. */
  function trip(between: "walk" | "nothing", startsWithRide = false) {
    const base = session();
    const { startPackage } = base.payload;
    const [access, ride] = structuredClone(
      (startPackage.itinerary as unknown as { legs: [TripLeg, TripLeg] }).legs,
    );
    const at = (place: TripLeg["to"], lng: number) => ({ ...place, lng });
    const line = (from: number, to: number): TripLeg["geometry"] => ({
      type: "LineString",
      coordinates: [
        [from, 50.11],
        [to, 50.11],
      ],
    });
    const messe = at(ride.to, 8.64);
    const changeAt = between === "walk" ? { ...messe, name: "Messe U", lng: 8.63 } : messe;
    const legs: TripLeg[] = [
      { ...access, from: at(access.from, 8.69), geometry: line(8.69, 8.68) },
      { ...ride, to: messe, geometry: line(8.68, 8.64) },
      ...(between === "walk"
        ? [{ ...access, from: messe, to: changeAt, geometry: line(8.64, 8.63) }]
        : []),
      {
        ...ride,
        tripId: "trip-2",
        route: { shortName: "U4", longName: "" },
        headsign: "Bockenheim",
        startTime: "2026-08-09T08:55:00Z",
        endTime: "2026-08-09T09:05:00Z",
        from: changeAt,
        to: { ...ride.to, stopId: "stop-z", name: "Zoo", lng: 8.6 },
        geometry: line(changeAt.lng, 8.6),
      },
    ];
    const first = startsWithRide ? 1 : 0;
    let current = {
      ...base,
      payload: {
        ...base.payload,
        startPackage: {
          ...startPackage,
          itinerary: { ...startPackage.itinerary, legs: legs.slice(first) },
          captures: startPackage.captures.map((c) => ({ ...c, legIndex: 1 - first })),
        },
      },
    } as TransitMobileSession;
    let nowMs = NOW;
    // The phone's speech module never says a cue twice.
    const said = new Set<string>();
    const spoken = (input: Omit<Parameters<typeof run>[0], "session" | "nowMs">) => {
      const outcome = run({ ...input, session: current, nowMs });
      current = outcome.session as TransitMobileSession;
      return (outcome.effects ?? []).flatMap((e) => {
        if (e.kind !== "speak" || said.has(e.cueId)) return [];
        said.add(e.cueId);
        return [e.text];
      });
    };
    return {
      resume() {
        const restored = parseMobileSession(JSON.stringify(current));
        if (!restored.ok || restored.session.kind !== "transit")
          throw new Error("Cannot resume trip");
        current = restored.session;
      },
      /** Chooses the same trip again. */
      chooseAgain() {
        nowMs += 60_000;
        current = applyTransitReplacement(current, current.payload.startPackage, nowMs)
          .session as TransitMobileSession;
      },
      /** What a live update brings for the last ride. */
      refresh(changes: Partial<TripLeg>) {
        Object.assign(nth(legs, legs.length - 1), changes);
      },
      /** Time that passes without a position. */
      pass(ms: number) {
        nowMs += ms;
        return spoken({});
      },
      at(lng: number) {
        // Even a replay of the five-fix ride finishes before the 08:55 U4.
        nowMs += 4 * 60_000;
        return spoken({ fixes: [fixAt(nowMs, { coords: [lng, 50.11] })] });
      },
      tap(type: Rider) {
        const { currentLegIndex: index, phase, lastAction } = current.payload.tickState;
        const onWalk = type === "board" && phase === "walking";
        const undone = type === "undo" ? lastAction?.legIndex : undefined;
        return spoken({ action: { type, legIndex: undone ?? (onWalk ? index + 1 : index) } });
      },
    };
  }

  it("prompts for each ride as it comes up and stays silent on the rider's taps", () => {
    const rider = trip("walk");
    expect(rider.at(8.69)).toEqual([]);
    expect(rider.at(8.68)).toEqual([S1]);
    expect(rider.at(8.68)).toEqual([]);
    expect(rider.tap("board")).toEqual([]);
    expect([8.67, 8.66, 8.65].flatMap((lng) => rider.at(lng))).toEqual([]);
    expect(rider.at(8.641)).toEqual(["Get off at Messe and change to the U4"]);
    expect(rider.tap("alight")).toEqual([]);
    expect(rider.at(8.63)).toEqual([U4]);
    expect(rider.tap("board")).toEqual([]);
  });

  it("says what does not wait first, so that it cuts off nothing said with it", () => {
    const current = session();
    const { itinerary } = current.payload.startPackage;
    const ride = nth((itinerary as unknown as { legs: TripLeg[] }).legs, 1);
    ride.alerts = [{ id: "a1", severity: "severe", title: "Short trains" } as ServiceAlert];
    Object.assign(current.payload.tickState, { phase: "waiting-to-board", currentLegIndex: 1 });
    // The engine tells of the changed platform before the prompt to board is made.
    nth(nth(current.payload.startPackage.captures, 0).stops, 0).departurePlatform = {
      code: "7",
      scheduledCode: "3",
      kind: "realtime",
      sourceId: "feed",
    };

    const { effects = [] } = run({ session: current });
    expect(effects.flatMap((effect) => (effect.kind === "speak" ? [effect.text] : []))).toEqual([
      "Board the S1 towards Wiesbaden on platform 7",
      "Platform change: platform 7",
      "There is a disruption on S1. The details are on the screen.",
    ]);
  });

  it.each([true, false])("reads past broken service alerts, with voice %s", (voiceEnabled) => {
    const current = session();
    const { itinerary, settings } = current.payload.startPackage;
    settings.voiceEnabled = voiceEnabled;
    const [walk, ride] = (itinerary as unknown as { legs: [TripLeg, TripLeg] }).legs;
    walk.alerts = "none" as never;
    ride.alerts = [
      null,
      { id: "a0", severity: "severe" },
      { id: "a1", severity: "toString", title: "Unknown" },
      { id: "a2", severity: "severe", title: "Short trains" },
    ] as never;

    const outcome = run({ session: current });
    expect(outcome.session.revision).toBe(current.revision + 1);
    expect(outcome.effects?.flatMap((e) => (e.kind === "speak" ? [e.cueId] : []))).toEqual(
      voiceEnabled ? ["session-t1:transit:alert:a2"] : [],
    );
  });

  it("prompts for the ride a trip starts with", () => {
    const rider = trip("walk", true);
    expect(rider.at(8.68)).toEqual([S1]);
  });

  it("prompts for the next ride at once when it leaves from the same stop", () => {
    const rider = trip("nothing", true);
    rider.at(8.68);
    rider.tap("board");
    rider.at(8.64);
    expect(rider.tap("alight")).toEqual([U4]);
  });

  it("tells once that a delay costs the change, whatever is refreshed after it", () => {
    const rider = trip("nothing", true);
    rider.at(8.68);
    rider.tap("board");
    expect(rider.at(8.67)).toEqual([]);
    rider.refresh({ startTime: "2026-08-09T08:38:00Z" });
    expect(rider.at(8.66)).toEqual(["You may miss your connection to U4."]);
    rider.refresh({ startTime: "2026-08-09T08:37:00Z" });
    expect(rider.at(8.65)).toEqual([]);
  });

  it("does not announce a missed connection as the rider walks to the U4 without tapping", () => {
    const rider = trip("walk", true);
    rider.at(8.68);
    rider.tap("board");
    rider.pass(27 * 60_000);
    rider.at(8.64); // 08:40 at Messe
    rider.at(8.635);
    rider.resume();
    expect(rider.at(8.63)).toEqual([]); // 08:48 at the U4
    expect(rider.pass(5_000)).toEqual([]);
    expect(rider.pass(7 * 60_000)).toEqual([]); // Already on the platform at departure.
  });

  it("stays silent through an on-time change underground without a fix or tap", () => {
    const rider = trip("walk", true);
    rider.at(8.68); // 08:09
    rider.tap("board");
    // At 08:47 the eight-minute walk still fits before the 08:55 U4.
    expect(rider.pass(38 * 60_000)).toEqual([]);
    expect(rider.pass(5_000)).toEqual([]);
    expect(rider.pass(8 * 60_000)).toEqual([]);
  });

  it("warns once if a fresh fix puts the train short of the stop too late for the walk", () => {
    const rider = trip("walk", true);
    rider.at(8.68);
    rider.tap("board");
    expect(rider.pass(34 * 60_000 + 5_000)).toEqual([]);
    expect(rider.at(8.66)).toEqual(["You may miss your connection to U4."]); // 08:47:05
    expect(rider.pass(5_000)).toEqual([]);
  });

  it("prompts for a ride that has no trip id", () => {
    const rider = trip("nothing", true);
    rider.refresh({ tripId: undefined });
    rider.at(8.68);
    rider.tap("board");
    rider.at(8.64);
    expect(rider.tap("alight")).toEqual([U4]);
  });

  it("corrects the prompt to stay aboard when the onward ride is then cancelled", () => {
    const rider = trip("nothing", true);
    rider.refresh({ interlineWithPrevious: true });
    rider.at(8.68);
    rider.tap("board");
    expect(rider.at(8.641)).toEqual(["Stay on board at Messe, this service continues as the U4"]);
    rider.refresh({ cancelled: true });
    expect(rider.at(8.6405)).toEqual(["Get off at the next stop, Messe", "U4 is canceled"]);
    expect(rider.at(8.64)).toEqual([]);
  });

  it("keeps the next ride's prompt through a tap well before the stop", () => {
    const rider = trip("nothing", true);
    rider.at(8.68);
    rider.tap("board");
    rider.at(8.67);
    expect(rider.tap("alight")).toEqual([]);
    expect(rider.tap("undo")).toEqual([]);
    expect([8.66, 8.65].flatMap((lng) => rider.at(lng))).toEqual([]);
    expect(rider.at(8.641)).toEqual(["Get off at Messe and change to the U4"]);
    rider.at(8.64);
    expect(rider.tap("alight")).toEqual([U4]);
  });

  it("prompts for the next ride when the vehicle reaches the stop after an early tap", () => {
    const rider = trip("nothing", true);
    rider.at(8.68);
    rider.tap("board");
    rider.at(8.6413);
    expect(rider.tap("alight")).toEqual([]);
    expect(rider.at(8.64)).toEqual([U4]);
  });

  it("repeats every prompt when the same trip is chosen again", () => {
    const rider = trip("nothing", true);
    const ride = () => {
      const heard = [rider.at(8.68), rider.tap("board")];
      for (const lng of [8.67, 8.66, 8.65, 8.641]) heard.push(rider.at(lng));
      return heard.flat();
    };
    const heard = [S1, "Get off at Messe and change to the U4"];
    expect(ride()).toEqual(heard);
    rider.chooseAgain();
    expect(ride()).toEqual(heard);
  });

  it.each([
    ["without a position", () => []],
    ["with an old position", (rider: ReturnType<typeof trip>) => rider.at(8.67)],
  ])("prompts again at the real change after an undone early tap %s", (_, before) => {
    const rider = trip("nothing", true);
    expect(rider.pass(60_000)).toEqual([S1]);
    rider.tap("board");
    before(rider);
    rider.pass(60_000);
    // Nothing says that the rider is still on the way, so the prompt comes now.
    expect(rider.tap("alight")).toEqual([U4]);
    expect(rider.tap("undo")).toEqual([]);
    rider.pass(60_000);
    expect(rider.tap("alight")).toEqual([U4]);
  });

  it("does not repeat the prompt when the tap on board is undone", () => {
    const rider = trip("nothing", true);
    expect(rider.at(8.68)).toEqual([S1]);
    rider.tap("board");
    rider.pass(5_000);
    expect(rider.tap("undo")).toEqual([]);
    expect(rider.at(8.68)).toEqual([]);
  });

  it("does not prompt for a ride elsewhere when boarding after an early alight is undone", () => {
    const rider = trip("nothing", true);
    rider.at(8.68);
    rider.tap("board");
    rider.at(8.66);
    expect(rider.tap("alight")).toEqual([]);
    expect(rider.tap("board")).toEqual([]);
    expect(rider.tap("undo")).toEqual([]);
    expect(rider.pass(5_000)).toEqual([]);
  });

  it("does not prompt for a ride the rider boarded before the walk to it ended", () => {
    const rider = trip("walk");
    rider.at(8.69);
    expect(rider.tap("board")).toEqual([]);
    expect(rider.at(8.68)).toEqual([]);
  });
});

describe("TransitItineraryCache", () => {
  it("reuses geometry and stops after storage reload, invalidating only for changed navigation data", () => {
    const cache = new TransitItineraryCache();
    const first = cache.preparedFor(session());

    const reloaded = session();
    expect(cache.preparedFor(reloaded)).toBe(first);
    reloaded.payload.navigationDataRevision = 1;
    expect(cache.preparedFor(reloaded)).not.toBe(first);
  });

  it("rebuilds after being invalidated", () => {
    const cache = new TransitItineraryCache();
    const current = session();
    const first = cache.preparedFor(current);

    cache.invalidate();

    expect(cache.preparedFor(current)).not.toBe(first);
  });
});

describe("processTransitBatch stop areas", () => {
  /** The fixture trip on real lines: a walk east to the platform, a ride on west. */
  function sessionWithAreas(withAreas: boolean): TransitMobileSession {
    const base = session();
    const startPackage = base.payload.startPackage;
    const itinerary = structuredClone(startPackage.itinerary) as {
      legs: Array<Record<string, unknown>>;
    };
    nth(itinerary.legs, 0).geometry = {
      type: "LineString",
      coordinates: [
        [8.67, 50.11],
        [8.68, 50.11],
      ],
    };
    nth(itinerary.legs, 1).geometry = {
      type: "LineString",
      coordinates: [
        [8.68, 50.11],
        [8.64, 50.11],
      ],
    };
    // A 400 m platform reaching back along the approach.
    const platform = {
      type: "polygon" as const,
      coordinates: [
        [8.6745, 50.10996],
        [8.6801, 50.10996],
        [8.6801, 50.11004],
        [8.6745, 50.11004],
      ] as [number, number][],
      bufferMeters: 3,
    };
    return {
      ...base,
      payload: {
        ...base.payload,
        startPackage: {
          ...startPackage,
          itinerary,
          ...(withAreas
            ? {
                stopAreas: {
                  "stop-a|3": {
                    stopId: "stop-a",
                    platform: [platform],
                    station: [],
                    source: "osm",
                  },
                },
              }
            : {}),
        },
      },
    } as TransitMobileSession;
  }

  it("hands the captured stop shapes to the engine", () => {
    // 300 m short of the platform's point, but already on the platform.
    const fix = fixAt(NOW, { coords: [8.6758, 50.11], accuracy: 5 });
    const withAreas = run({ session: sessionWithAreas(true), fixes: [fix] });
    const without = run({ session: sessionWithAreas(false), fixes: [fix] });
    expect((withAreas.session as TransitMobileSession).payload.tickState.currentLegIndex).toBe(1);
    expect((withAreas.session as TransitMobileSession).payload.progress).toMatchObject({
      currentLegIndex: 1,
      phase: "waiting-to-board",
      arrived: false,
      position: [8.6758, 50.11],
    });
    expect((without.session as TransitMobileSession).payload.tickState.currentLegIndex).toBe(0);
  });

  it("does not report a position before any fix is accepted", () => {
    const outcome = run({ session: sessionWithAreas(true), fixes: [] });
    const progress = (outcome.session as TransitMobileSession).payload.progress;
    expect(progress).toMatchObject({ currentLegIndex: 0 });
    expect(progress).not.toHaveProperty("position");
  });
});
