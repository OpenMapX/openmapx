import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { assert, describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSIT_TICK_OPTIONS,
  freshTransitTickState,
  processTransitFix,
  type TransitTickInput,
  type TransitTickState,
} from "./processTransitFix";

const NOW = 1700000000000;

/** The ride leg of the fixture itinerary. */
function rideOf(trip: TripItinerary) {
  const ride = trip.legs[1];
  assert.isDefined(ride);
  return ride;
}

function itinerary(): TripItinerary {
  return {
    duration: 1500,
    startTime: new Date(NOW).toISOString(),
    endTime: new Date(NOW + 1500000).toISOString(),
    transfers: 0,
    walkDistance: 200,
    legs: [
      {
        mode: "walking",
        startTime: "",
        endTime: "",
        from: { name: "Home", lat: 0, lng: 0 },
        to: { name: "Board", stopId: "a", lat: 0, lng: 0.002 },
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0.002, 0],
          ],
        },
        steps: [
          { instruction: "DEPART", distanceMeters: 100 },
          { instruction: "LEFT", distanceMeters: 120 },
        ],
      },
      {
        mode: "bus",
        tripId: "trip-1",
        route: { shortName: "12", longName: "Line 12" },
        startTime: new Date(NOW + 300000).toISOString(),
        endTime: new Date(NOW + 1200000).toISOString(),
        from: { name: "Board", stopId: "a", lat: 0, lng: 0.002 },
        to: { name: "Alight", stopId: "b", lat: 0, lng: 0.02 },
        geometry: {
          type: "LineString",
          coordinates: [
            [0.002, 0],
            [0.02, 0],
          ],
        },
      },
      {
        mode: "walking",
        startTime: "",
        endTime: "",
        from: { name: "Alight", stopId: "b", lat: 0, lng: 0.02 },
        to: { name: "Destination", lat: 0, lng: 0.022 },
        geometry: {
          type: "LineString",
          coordinates: [
            [0.02, 0],
            [0.022, 0],
          ],
        },
      },
    ],
  };
}
function tick(overrides: Partial<TransitTickInput> = {}) {
  return processTransitFix({
    itinerary: itinerary(),
    captures: [],
    state: freshTransitTickState(NOW),
    nowMs: NOW,
    options: { ...DEFAULT_TRANSIT_TICK_OPTIONS, itineraryFingerprint: "trip" },
    ...overrides,
  });
}
function fix(lng: number, lat = 0, at = NOW) {
  return { coords: [lng, lat] as [number, number], accuracy: 5, timestampMs: at };
}
function atRide(): TransitTickState {
  return { ...freshTransitTickState(NOW), currentLegIndex: 1, phase: "riding" };
}
describe("physical walking progress", () => {
  it("enters waiting on reaching the boarding area even before departure", () => {
    expect(tick({ fix: fix(0.002) }).state).toMatchObject({
      currentLegIndex: 1,
      phase: "waiting-to-board",
    });
  });
  it("does not jump onto a later walk that happens to be closer", () => {
    expect(tick({ fix: fix(0.021) }).state.currentLegIndex).toBe(0);
  });
  it("only advances steps inside the walking corridor", () => {
    expect(tick({ fix: fix(0.0015, 0.01) }).state.currentWalkStepIndex).toBe(0);
  });
  it("keeps committed maneuvers monotonic through jitter", () => {
    const first = tick({ fix: fix(0.0012) }).state;
    expect(first.currentWalkStepIndex).toBe(1);
    expect(
      tick({ state: first, fix: fix(0.0005, 0, NOW + 1000), nowMs: NOW + 1000 }).state
        .currentWalkStepIndex,
    ).toBe(1);
  });
  it("does not declare arrival on projecting past the final endpoint from far away", () => {
    expect(
      tick({ state: { ...atRide(), currentLegIndex: 2, phase: "walking" }, fix: fix(0.03, 0.01) })
        .state.phase,
    ).toBe("walking");
  });
  it("finishes only inside the actual destination area", () => {
    expect(
      tick({ state: { ...atRide(), currentLegIndex: 2, phase: "walking" }, fix: fix(0.022) }).state
        .phase,
    ).toBe("arrived");
  });
});
describe("rider-owned ride boundaries", () => {
  it("does not infer boarding even after scheduled departure and movement along the line", () => {
    const r = tick({
      state: { ...atRide(), phase: "waiting-to-board" },
      fix: fix(0.015),
      nowMs: NOW + 600000,
    });
    expect(r.state.phase).toBe("waiting-to-board");
  });
  it("allows confirmation from the access walk and emits one boarding event", () => {
    const r = tick({ action: { type: "board", legIndex: 1 } });
    expect(r.state).toMatchObject({ phase: "riding", currentLegIndex: 1 });
    expect(r.events.filter((e) => e.type === "board")).toHaveLength(1);
    expect(tick({ state: r.state, action: { type: "board", legIndex: 1 } }).actionRejected).toBe(
      true,
    );
  });
  it("holds riding at the actual alight stop until confirmation", () => {
    const r = tick({ state: atRide(), fix: fix(0.02) });
    expect(r.state.phase).toBe("riding");
    expect(r.events.some((e) => e.type === "alight")).toBe(false);
  });
  it("only prompts to get off once the service calls there again", () => {
    const last = { stopId: "b", name: "Alight", lat: 0, lng: 0.02, canceled: true };
    const captures = [
      {
        legIndex: 1,
        tripId: "trip-1",
        status: "captured" as const,
        capturedAtMs: NOW,
        stops: [{ stopId: "a", name: "Board", lat: 0, lng: 0.002 }, last],
      },
    ];
    const skipped = tick({ captures, state: atRide(), fix: fix(0.018) });
    expect(skipped.state.approachingAlight).toBe(false);
    expect(skipped.events).toEqual([]);
    last.canceled = false;
    const nowMs = NOW + 10_000;
    const restored = tick({ captures, state: skipped.state, nowMs, fix: fix(0.019, 0, nowMs) });
    expect(restored.events).toMatchObject([{ type: "approaching-alight" }]);
  });
  describe("without the ride's stop list", () => {
    /** Rides from place to place, a minute apart, and says where the prompt to get off came. */
    const promptedAt = (trip: TripItinerary, places: [lng: number, lat: number][]) => {
      let state = atRide();
      return places.filter(([lng, lat], minute) => {
        const nowMs = NOW + minute * 60_000;
        const result = tick({ itinerary: trip, state, nowMs, fix: fix(lng, lat, nowMs) });
        state = result.state;
        return result.events.some((e) => e.type === "approaching-alight");
      });
    };

    it("still prompts to get off, on the last kilometre", () => {
      const places = [0.003, 0.01, 0.0115, 0.018].map((lng): [number, number] => [lng, 0]);
      expect(promptedAt(itinerary(), places)).toEqual([[0.0115, 0]]);
      const cancelled = itinerary();
      rideOf(cancelled).cancelled = true;
      expect(promptedAt(cancelled, places)).toEqual([]);
    });

    it("does not take a place beside the last stop for it", () => {
      const detour = itinerary();
      rideOf(detour).geometry.coordinates = [
        [0.002, 0],
        [0.018, 0.001],
        [0.018, 0.04],
        [0.02, 0.04],
        [0.02, 0],
      ];
      const places: [number, number][] = [
        [0.0179, 0.001],
        [0.018, 0.02],
        [0.02, 0.02],
        [0.02, 0.005],
      ];
      expect(promptedAt(detour, places)).toEqual([[0.02, 0.005]]);
    });

    it("prompts again at the last stop but one when the stops get known after all", () => {
      const { state, events } = tick({ state: atRide(), fix: fix(0.0115) });
      expect(events).toMatchObject([{ type: "approaching-alight", stopsRemaining: undefined }]);
      const stops = [0.002, 0.014, 0.02].map((lng, i) => ({
        stopId: `${i}`,
        name: "",
        lat: 0,
        lng,
      }));
      const captures = [
        { legIndex: 1, tripId: "trip-1", status: "captured" as const, capturedAtMs: NOW, stops },
      ];
      const at = (from: TransitTickState, lng: number, seconds: number) => {
        const nowMs = NOW + seconds * 1_000;
        return tick({ captures, state: from, nowMs, fix: fix(lng, 0, nowMs) });
      };
      const counted = at(state, 0.012, 10);
      expect(counted.state.approachingAlight).toBe(false);
      expect(counted.events).toEqual([]);
      expect(at(counted.state, 0.0145, 40).events).toMatchObject([
        { type: "approaching-alight", stopsRemaining: 1 },
      ]);
    });

    it("waits for the second half of a short ride", () => {
      const short = itinerary();
      const ride = rideOf(short);
      ride.to.lng = 0.008;
      ride.geometry.coordinates = [
        [0.002, 0],
        [0.008, 0],
      ];
      expect(
        promptedAt(short, [
          [0.002, 0],
          [0.004, 0],
          [0.006, 0],
        ]),
      ).toEqual([[0.006, 0]]);
    });
  });
  it("stops approaching once off the ride, and starts anew after an undo", () => {
    const { state } = tick({ state: atRide(), fix: fix(0.019) });
    expect(state.approachingAlight).toBe(true);
    const off = tick({ state, action: { type: "alight", legIndex: 1 } }).state;
    expect(off.approachingAlight).toBe(false);
    const undone = tick({ state: off, action: { type: "undo", legIndex: 1 } }).state;
    expect(undone).toMatchObject({ phase: "riding", approachingAlight: false });
  });
  it("keeps the final walk after alighting and emits a transfer", () => {
    const r = tick({ state: atRide(), action: { type: "alight", legIndex: 1 }, fix: fix(0.02) });
    expect(r.state).toMatchObject({ phase: "walking", currentLegIndex: 2 });
    expect(r.events).toContainEqual(
      expect.objectContaining({ type: "transfer", fromLegIndex: 1, toLegIndex: 2 }),
    );
    expect(r.events.some((e) => e.type === "arrival")).toBe(false);
  });
  it("supports bounded undo without undoing other legs", () => {
    const r = tick({ action: { type: "board", legIndex: 1 } });
    expect(
      tick({ state: r.state, action: { type: "undo", legIndex: 1 }, nowMs: NOW + 119000 }).state
        .phase,
    ).toBe("walking");
    expect(
      tick({ state: r.state, action: { type: "undo", legIndex: 1 }, nowMs: NOW + 121000 })
        .actionRejected,
    ).toBe(true);
  });
  it("lets the trip arrive again after an undone arrival", () => {
    const alight = tick({
      state: atRide(),
      action: { type: "alight", legIndex: 1 },
      fix: fix(0.02),
    });
    const arrived = tick({
      state: alight.state,
      fix: fix(0.022, 0, NOW + 10_000),
      nowMs: NOW + 10_000,
    });
    expect(arrived.state.phase).toBe("arrived");
    expect(arrived.events.map((e) => e.type)).toEqual(["arrival"]);
    const undone = tick({
      state: arrived.state,
      action: { type: "undo", legIndex: 1 },
      nowMs: NOW + 20_000,
    });
    expect(undone.state).toMatchObject({ phase: "riding", currentLegIndex: 1 });
    const again = tick({
      state: undone.state,
      action: { type: "alight", legIndex: 1 },
      fix: fix(0.02, 0, NOW + 30_000),
      nowMs: NOW + 30_000,
    });
    expect(again.events.map((e) => e.type)).toEqual(["alight", "transfer"]);
    const arrivedAgain = tick({
      state: again.state,
      fix: fix(0.022, 0, NOW + 40_000),
      nowMs: NOW + 40_000,
    });
    expect(arrivedAgain.state.phase).toBe("arrived");
    expect(arrivedAgain.events.map((e) => e.type)).toEqual(["arrival"]);
  });
  it("keeps events from before the undone tap spent", () => {
    const boarded = tick({ action: { type: "board", legIndex: 1 } });
    expect(boarded.events.map((e) => e.type).sort()).toEqual(["board", "transfer"]);
    const alighted = tick({
      state: boarded.state,
      action: { type: "alight", legIndex: 1 },
      nowMs: NOW + 60_000,
    });
    const undone = tick({
      state: alighted.state,
      action: { type: "undo", legIndex: 1 },
      nowMs: NOW + 70_000,
    });
    expect(undone.state.emittedEventIds).toEqual(boarded.state.emittedEventIds);
    // Re-boarding after an undone board is announced again.
    const unboarded = tick({
      state: boarded.state,
      action: { type: "undo", legIndex: 1 },
      nowMs: NOW + 1_000,
    });
    expect(
      tick({
        state: unboarded.state,
        action: { type: "board", legIndex: 1 },
        nowMs: NOW + 2_000,
      }).events.map((e) => e.type),
    ).toContain("board");
  });
  it("does not mutate its input state", () => {
    const s = atRide();
    const original = structuredClone(s);
    tick({ state: s, action: { type: "alight", legIndex: 1 } });
    expect(s).toEqual(original);
  });
  it("flags a changed platform once", () => {
    const trip = itinerary();
    rideOf(trip).from.platformCode = "4";
    rideOf(trip).from.scheduledPlatformCode = "3";
    const r = tick({
      itinerary: trip,
      state: { ...atRide(), phase: "waiting-to-board" },
      fix: fix(0.002),
    });
    expect(r.events.filter((e) => e.type === "platform-change")).toHaveLength(1);
    expect(
      tick({
        itinerary: trip,
        state: r.state,
        fix: fix(0.002, 0, NOW + 1000),
        nowMs: NOW + 1000,
      }).events.filter((e) => e.type === "platform-change"),
    ).toHaveLength(0);
  });
});
describe("no-fix and rejected callbacks", () => {
  it("flags a changed platform to whoever waits without a position", () => {
    const trip = itinerary();
    rideOf(trip).from.platformCode = "4";
    rideOf(trip).from.scheduledPlatformCode = "3";
    const first = tick({ itinerary: trip, state: { ...atRide(), phase: "waiting-to-board" } });
    expect(first.events).toMatchObject([{ type: "platform-change", platform: "4" }]);
    const later = tick({ itinerary: trip, state: first.state, nowMs: NOW + 5_000 });
    expect(later.events).toEqual([]);
  });
  it("tells of a move that only the itinerary's refresh reports", () => {
    const trip = { ...itinerary(), refreshedAt: new Date(NOW + 30_000).toISOString() };
    Object.assign(rideOf(trip).from, { platformCode: "7", scheduledPlatformCode: "3" });
    const captures = [
      {
        legIndex: 1,
        tripId: "trip-1",
        status: "captured" as const,
        capturedAtMs: NOW,
        stops: [
          { stopId: "a", name: "A", lat: 0, lng: 0.002, platform: "3", scheduledPlatform: "3" },
          { stopId: "b", name: "B", lat: 0, lng: 0.02 },
        ],
      },
    ];
    const waiting = { ...atRide(), phase: "waiting-to-board" as const };
    const told = tick({ itinerary: trip, captures, state: waiting, nowMs: NOW + 31_000 });
    expect(told.events).toMatchObject([{ type: "platform-change", platform: "7" }]);
    const skipped = captures.map((capture) => ({
      ...capture,
      capturedAtMs: NOW + 30_000,
      stops: capture.stops.map((stop) => ({ ...stop, canceled: stop.stopId === "a" })),
    }));
    expect(
      tick({ itinerary: trip, captures: skipped, state: waiting, nowMs: NOW + 31_000 }).events,
    ).toEqual([]);
  });
  it.each(["walking", "waiting-to-board", "riding"] as const)(
    "holds %s through an arbitrary schedule gap",
    (phase) => {
      const state = {
        ...freshTransitTickState(NOW),
        currentLegIndex: phase === "walking" ? 0 : 1,
        phase,
      };
      const r = tick({ state, nowMs: NOW + 3600000 });
      expect(r.state.phase).toBe(phase);
      expect(r.state.currentLegIndex).toBe(state.currentLegIndex);
      expect(r.events).toEqual([]);
    },
  );
  it.each([
    { coords: [NaN, 0] },
    { accuracy: 101 },
    { timestampMs: NOW - 31000 },
    { timestampMs: NOW + 6000 },
    { coasted: true },
  ])("does not replace the accepted fix with %j", (bad) => {
    const first = tick({ fix: fix(0.0005) }).state;
    const r = tick({ state: first, fix: { ...fix(0.001), ...bad } as never });
    expect(r.state.lastAcceptedFix).toEqual(first.lastAcceptedFix);
    expect(r.rejectedReason).toBeDefined();
  });
  it("ignores out-of-order callbacks", () => {
    const state = tick({ fix: fix(0.0005) }).state;
    expect(tick({ state, fix: fix(0.001) }).rejectedReason).toBe("out-of-order");
  });
});

it.each(["realtime", "correction", "schedule"] as const)(
  "uses captured %s platform evidence for alerts, independently of delay",
  (kind) => {
    const trip = itinerary();
    rideOf(trip).from.platformCode = "78";
    const input = {
      itinerary: trip,
      state: { ...atRide(), phase: "waiting-to-board" as const },
      fix: fix(0.002),
      captures: [
        {
          legIndex: 1,
          tripId: "trip-1",
          status: "captured" as const,
          capturedAtMs: NOW,
          stops: [
            {
              stopId: "a",
              name: "A",
              lat: 0,
              lng: 0.002,
              departurePlatform: { code: "3", scheduledCode: "2", kind, sourceId: "siri" },
            },
            { stopId: "b", name: "B", lat: 0, lng: 0.02 },
          ],
        },
      ],
    };
    const first = tick(input);
    const changes = first.events.filter((e) => e.type === "platform-change");
    expect(changes).toHaveLength(kind === "realtime" ? 1 : 0);
    if (kind === "realtime") expect(changes[0]).toMatchObject({ platform: "3" });
    expect(
      tick({
        ...input,
        state: first.state,
        nowMs: NOW + 1000,
        fix: fix(0.002, 0, NOW + 1000),
      }).events.filter((e) => e.type === "platform-change"),
    ).toHaveLength(0);
  },
);
