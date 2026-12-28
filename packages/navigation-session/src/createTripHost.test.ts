import { nativeClientOperations } from "@openmapx/core/api-contracts";
import {
  type GroundNavigationSettings,
  type NativeSnapshot,
  parseMobileSession,
  type TransitFullSnapshot,
  type TransitPhase,
} from "@openmapx/core/navigation";
import {
  type ApiClient,
  ApiClientError,
  type ApiRequestOptions,
  type TripProgressUpdate,
} from "@openmapx/core/navigation/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTIVITY_DEBOUNCE_MS,
  type ConnectivityState,
} from "./connectivity/ConnectivityDriver";
import { createProcessors, createTripHost } from "./createTripHost";
import { drivingAt, pointAt, roadGeometry, routeAlong } from "./ground/testing/straightRoad";
import { MemorySessionStore } from "./MemorySessionStore";
import type { SessionEnded, TripCommand } from "./navigationCoordinatorTypes";
import { SerialExecutor } from "./serialExecutor";
import { PROGRESS_INTERVAL_MS } from "./snapshots/createSnapshotPublisher";
import { FakeClock, FIXTURE_FINGERPRINT, transitStartPackageFixture } from "./testing";

const LENGTH = 60_000;
/** From 60 m on: the same road until 15 km, then a much shorter way. */
const BYPASS = {
  ...routeAlong(
    [...roadGeometry(60, 15_000), pointAt(30_000, 4_000), pointAt(LENGTH)],
    50_000,
    1_800,
  ),
  baselineDuration: 1_700,
};

const DIRECTIONS = "/api/integrations/routing/directions";

function memoryTrip(answers: Record<string, unknown> = {}) {
  const clock = new FakeClock();
  const device = {
    visible: true,
    connection: "online" as ConnectivityState,
    running: false,
    startFails: false,
    simulated: false,
    /** What the server answers to the progress of a shared trip. */
    sharing: 200,
    answered: Promise.resolve(),
    /** The server takes its time over everything that is posted. */
    slow: false,
    spoken: [] as string[],
    profiles: [] as string[],
  };
  let reportConnection = (_state: ConnectivityState) => {};
  const asked: string[] = [];
  const told: TripProgressUpdate[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const snapshots: NativeSnapshot[] = [];
  const ended: SessionEnded[] = [];
  const recorded: unknown[] = [];
  const store = new MemorySessionStore("https://openmapx.example");
  const client = {
    get: async (path: string) => {
      asked.push(path);
      if (!(path in answers)) throw new Error("no answer");
      return answers[path];
    },
    post: async (path: string, body: unknown, options?: ApiRequestOptions) => {
      asked.push(path);
      if (path === "/api/shares/trips/progress") {
        told.push(nativeClientOperations.recordTripProgress.request.body.parse(body));
        signals.push(options?.signal);
        await device.answered;
        if (device.sharing === 200) return { ok: true };
        throw new ApiClientError(device.sharing, null, null);
      }
      signals.push(options?.signal);
      if (device.slow)
        await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
      throw new Error("no answer");
    },
  } as unknown as ApiClient;
  const queue = new SerialExecutor();
  const host = createTripHost({
    core: {
      repository: store,
      processors: createProcessors(),
      executor: queue,
    },
    client,
    page: {
      show: (snapshot) => snapshots.push(snapshot) > 0,
      ended: (end) => ended.push(end),
    },
    isVisible: () => device.visible,
    permissions: {
      state: async () => "foreground",
      requestForStart: async () => "foreground-only",
    },
    driver: {
      start: async () => {
        if (device.startFails) throw new Error("no location service");
        device.running = true;
      },
      stop: async () => {
        device.running = false;
      },
      updateProfile: async (profile) => {
        device.profiles.push(profile);
      },
      isRunning: async () => device.running,
    },
    audio: {
      speak: async (cueId) => {
        device.spoken.push(cueId);
      },
      stop: async () => {},
    },
    alerts: { reconcile: async () => {}, cancelSession: async () => {} },
    connectivity: {
      current: () => device.connection,
      subscribe: (listener) => {
        reportConnection = listener;
        return () => {};
      },
    },
    keepAwake: { activate: async () => {}, deactivate: async () => {} },
    diagnostics: { record: (_type, { scope }) => recorded.push(scope) },
    simulated: () => device.simulated,
    clock: clock.now,
    schedule: clock.schedule,
  });

  const trip = {
    host,
    queue,
    device,
    asked,
    told,
    signals,
    clock,
    snapshots,
    ended,
    recorded,
    store,
    /** Lets everything that is under way finish. */
    async settle() {
      for (let i = 0; i < 5; i += 1) {
        await host.coordinator.settleRemoteWork();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    async command(type: TripCommand["type"], payload: unknown = {}) {
      const sessionId = (await store.loadActive())?.sessionId;
      const command = { type, payload, ...(sessionId && { sessionId }) } as TripCommand;
      const reply = await host.coordinator.dispatch(command);
      await trip.settle();
      return reply;
    },
    async begin(startPackage: unknown) {
      await trip.command("session.prepare", { startPackage });
      const reply = await trip.command("session.start");
      expect(reply?.type).toBe("session.started");
    },
    async drive(alongMeters: number, afterMs = 1_000, accuracy = 5) {
      clock.advance(afterMs);
      const [longitude, latitude] = pointAt(alongMeters);
      await host.coordinator.handleLocationBatch({
        locations: [
          { coords: { longitude, latitude, accuracy, speed: 20 }, timestamp: clock.now() },
        ],
      });
      await trip.settle();
    },
    async connection(state: ConnectivityState) {
      device.connection = state;
      reportConnection(state);
      await trip.elapse(CONNECTIVITY_DEBOUNCE_MS);
    },
    async elapse(ms: number) {
      clock.advance(ms);
      await trip.settle();
    },
    async guided() {
      const session = await store.loadActive();
      return session?.kind === "ground" ? session.payload.startPackage : null;
    },
  };
  return trip;
}

let trip: ReturnType<typeof memoryTrip>;
afterEach(() => trip.host.dispose());

describe("a road trip", () => {
  const offers = { [DIRECTIONS]: { routes: [BYPASS] } };

  /** On the road for long enough that the route has been compared with a faster one. */
  async function offered(settings: Partial<GroundNavigationSettings> = {}) {
    trip = memoryTrip(offers);
    const { startPackage } = drivingAt(0, {
      lengthMeters: LENGTH,
      settings: { fasterRoutes: true, ...settings },
    }).payload;
    await trip.begin(startPackage);
    await trip.drive(10);
    expect((await trip.guided())?.offer).toBeUndefined();
    await trip.drive(60, 300_000);
    const offer = (await trip.guided())?.offer;
    if (!offer) throw new Error("no offer");
    return offer;
  }

  it("asks about the road it follows and about what lies ahead on it", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    await trip.drive(10);
    expect(trip.asked).toContain("/api/integrations/routing/match");
    expect(trip.asked).toContain("/api/integrations/routing/navigation/alerts");
    expect(trip.snapshots.at(-1)).toMatchObject({ kind: "ground", liveDataUnavailable: true });
  });

  it("follows an offered route once the driver takes it, as the driver's own choice", async () => {
    const { offerId } = await offered();
    expect(trip.device.spoken).toContain(offerId);
    const reply = await trip.command("route.offer", { offerId, answer: "accept" });
    expect(reply.type).toBe("session.updated");
    expect(trip.snapshots.at(-1)).toMatchObject({ route: { duration: 1_800 } });
    expect(await trip.guided()).toMatchObject({ routeSelectionIntent: "userSelected" });
    expect((await trip.guided())?.offer).toBeUndefined();
  });

  it("offers nothing more on a trip whose driver declined", async () => {
    const { offerId } = await offered();
    await trip.command("route.offer", { offerId, answer: "dismiss" });
    expect(await trip.guided()).toMatchObject({ route: { duration: 3_000 } });
    await trip.drive(120, 300_000);
    expect((await trip.guided())?.offer).toBeUndefined();
  });

  it("does not act on an answer to an offer that is gone", async () => {
    await offered();
    const reply = await trip.command("route.offer", { offerId: "earlier", answer: "accept" });
    expect(reply.type).toBe("session.updated");
    expect(await trip.guided()).toMatchObject({ route: { duration: 3_000 } });
  });

  it("keeps the route the router's choice when the page takes the offer by itself", async () => {
    const { offerId } = await offered();
    await trip.command("route.offer", { offerId, answer: "switch" });
    expect(await trip.guided()).toMatchObject({
      route: { duration: 1_800 },
      routeSelectionIntent: "automatic",
    });
  });

  it("does not take the offer by itself behind a hidden screen", async () => {
    const { offerId } = await offered();
    trip.device.visible = false;
    const reply = await trip.command("route.offer", { offerId, answer: "switch" });
    expect(reply).toEqual({ type: "native.error", payload: { code: "app-not-visible" } });
    expect(await trip.guided()).toMatchObject({ route: { duration: 3_000 } });
  });

  it("tells the page at once that the signal became poor, however soon after the last news", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    await trip.drive(10, PROGRESS_INTERVAL_MS);
    await trip.drive(14, 200, 80);
    expect(trip.snapshots.at(-1)).toMatchObject({ type: "full", weakGps: true });
    const shown = trip.snapshots.length;
    await trip.drive(18, 200, 80);
    expect(trip.snapshots.length).toBe(shown);
  });

  it("commits and shows nothing for one more position that is too poor to use", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    await trip.elapse(CONNECTIVITY_DEBOUNCE_MS);
    await trip.drive(10);
    await trip.drive(30, 1_000, 5_000);
    expect(trip.snapshots.at(-1)).toMatchObject({ type: "full", weakGps: true });
    const shown = trip.snapshots.length;
    const stored = await trip.store.loadActive();
    await trip.drive(50, 1_000, 5_000);
    expect(await trip.store.loadActive()).toBe(stored);
    expect(trip.snapshots.length).toBe(shown);
  });

  it("withdraws the offer once nobody can see it", async () => {
    await offered();
    trip.device.visible = false;
    await trip.host.reviewForegroundWork();
    await trip.settle();
    expect((await trip.guided())?.offer).toBeUndefined();
    expect(await trip.guided()).toMatchObject({ route: { duration: 3_000 } });
  });
});

describe("a trip without a connection", () => {
  it("asks about its road once there is one", async () => {
    const road = "/api/integrations/routing/match";
    trip = memoryTrip();
    await trip.connection("offline");
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    await trip.drive(10);
    expect(trip.asked).not.toContain(road);
    await trip.connection("online");
    expect(trip.asked).toContain(road);
  });

  it("withdraws an offer at once", async () => {
    trip = memoryTrip({ [DIRECTIONS]: { routes: [BYPASS] } });
    const settings = { fasterRoutes: true };
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH, settings }).payload.startPackage);
    await trip.drive(10);
    await trip.drive(60, 300_000);
    expect((await trip.guided())?.offer).toBeDefined();

    await trip.connection("offline");
    expect(trip.snapshots.at(-1)).toMatchObject({ connectivity: "offline" });
    expect(trip.snapshots.at(-1)).not.toHaveProperty("offer");
    expect((await trip.guided())?.offer).toBeUndefined();
  });
});

describe("positions from before the route was replaced", () => {
  it.each([
    ["a road trip", () => drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage],
    ["a public transport trip", () => transitStartPackageFixture()],
  ])("are not followed when they arrive late on %s", async (_kind, startPackage) => {
    trip = memoryTrip();
    await trip.begin(startPackage());
    await trip.drive(100);
    const shown = trip.snapshots.at(-1);
    const reply = await trip.command("session.replace", {
      startPackage: startPackage(),
      replaces: shown?.kind === "ground" ? shown.routeId : shown?.itineraryFingerprint,
    });
    expect(reply.type).toBe("session.replaced");
    const { lastAcceptedFix, revision } = (await trip.store.loadActive()) ?? {};
    expect(lastAcceptedFix?.timestampMs).toBe(trip.clock.now());

    await trip.drive(60, -500);
    expect((await trip.store.loadActive())?.lastAcceptedFix).toEqual(lastAcceptedFix);
    await trip.drive(120, 1_500);
    const later = await trip.store.loadActive();
    expect(later?.lastAcceptedFix?.timestampMs).toBe(trip.clock.now());
    expect(later?.revision).toBeGreaterThan(revision ?? 0);
  });
});

describe("a trip that is prepared", () => {
  it("is shown to nobody until it is started, whatever changes meanwhile", async () => {
    trip = memoryTrip();
    const { startPackage } = drivingAt(0, { lengthMeters: LENGTH }).payload;
    await trip.command("session.prepare", { startPackage });
    const changed = await trip.command("settings.update", { voiceEnabled: false });
    expect(changed.type).toBe("session.updated");
    expect(trip.snapshots).toEqual([]);
    expect(await trip.command("snapshot.request")).toEqual({
      type: "snapshot.update",
      payload: { snapshot: {} },
    });

    // The settings changed its revision, but it is still the trip that was prepared.
    expect((await trip.command("session.start")).type).toBe("session.started");
    expect(trip.snapshots.at(-1)).toMatchObject({ status: "active" });
  });

  it("is not started by a page that prepared another one", async () => {
    trip = memoryTrip();
    const { startPackage } = drivingAt(0, { lengthMeters: LENGTH }).payload;
    const { payload: earlier } = await trip.command("session.prepare", { startPackage });
    await trip.command("session.prepare", { startPackage });
    const reply = await trip.host.coordinator.dispatch({
      type: "session.start",
      payload: {},
      sessionId: (earlier as { sessionId: string }).sessionId,
    });
    expect(reply).toEqual({ type: "native.error", payload: { code: "revision-conflict" } });
    expect(trip.device.running).toBe(false);
  });
});

describe("a trip whose positions cannot be started", () => {
  it("is refused without having been shown", async () => {
    trip = memoryTrip();
    trip.device.startFails = true;
    await trip.command("session.prepare", {
      startPackage: drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage,
    });
    const reply = await trip.command("session.start");
    expect(reply).toMatchObject({
      type: "native.error",
      payload: { code: "driver-start-failed" },
    });
    expect(trip.snapshots).toEqual([]);
    expect(trip.asked).toEqual([]);
    expect(await trip.guided()).toBeNull();
  });
});

describe("a public transport trip", () => {
  type Itinerary = ReturnType<typeof transitStartPackageFixture>["itinerary"];

  /** A ride of twenty minutes that leaves now, and the walk after it. */
  function rideFrom(itinerary: Itinerary, nowMs: number): Itinerary {
    const [, ride, walk] = itinerary.legs;
    const at = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
    return {
      ...itinerary,
      legs: [
        { ...ride, startTime: at(0), endTime: at(20) },
        { ...walk, startTime: at(20), endTime: at(25) },
      ],
    } as Itinerary;
  }

  async function board() {
    const shown = trip.snapshots.at(-1) as TransitFullSnapshot;
    await trip.command("transit.action", {
      itineraryFingerprint: shown.itineraryFingerprint,
      expectedPhase: shown.transitProgress?.phase,
      actionId: "a1",
      type: "board",
      legIndex: 0,
    });
  }

  it("stands still while it waits to be resumed", async () => {
    trip = memoryTrip();
    await trip.begin(transitStartPackageFixture());
    trip.device.running = false;
    await trip.elapse(CONNECTIVITY_DEBOUNCE_MS);
    const before = trip.snapshots.length;
    await trip.elapse(20_000);
    expect(trip.snapshots.length).toBe(before);

    trip.device.running = true;
    await trip.host.reviewForegroundWork();
    await trip.elapse(5_000);
    expect(trip.snapshots.length).toBeGreaterThan(before);
  });

  it("stands still when it was held after the time to move on had come", async () => {
    trip = memoryTrip();
    await trip.begin(transitStartPackageFixture());
    await trip.elapse(CONNECTIVITY_DEBOUNCE_MS);
    const before = trip.snapshots.length;
    // Recovery stops the positions on the same queue, ahead of the step in time.
    void trip.queue.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      trip.device.running = false;
    });
    await trip.elapse(5_000);
    expect(trip.snapshots.length).toBe(before);
  });

  it("asks for closer positions when the time to get off comes, whatever arrives meanwhile", async () => {
    trip = memoryTrip();
    const { itinerary, ...rest } = transitStartPackageFixture({ captures: [] });
    await trip.begin({ ...rest, itinerary: rideFrom(itinerary, trip.clock.now()) });
    await board();
    expect(trip.device.profiles).toEqual(["transit-cruise"]);
    // The commit of the lost connection falls between two looks at the trip.
    await trip.elapse(14 * 60_000);
    await trip.connection("offline");
    await trip.elapse(2 * 60_000);
    expect(trip.device.profiles).toEqual(["transit-cruise", "transit-near-event"]);
  });

  it("asks for them in the same way when a setting changes just then", async () => {
    trip = memoryTrip();
    const { itinerary, ...rest } = transitStartPackageFixture({ captures: [] });
    await trip.begin({ ...rest, itinerary: rideFrom(itinerary, trip.clock.now()) });
    await board();
    await trip.elapse(CONNECTIVITY_DEBOUNCE_MS);
    trip.device.visible = false;
    await trip.host.reviewForegroundWork();
    await trip.elapse(16 * 60_000);
    expect(trip.device.profiles).toEqual(["transit-cruise"]);
    await trip.command("settings.update", { voiceEnabled: false });
    expect(trip.device.profiles).toEqual(["transit-cruise", "transit-near-event"]);
  });

  it("is brought up to date without a position, while it can be seen", async () => {
    trip = memoryTrip();
    await trip.begin(transitStartPackageFixture());
    const before = trip.snapshots.length;
    await trip.elapse(5_000);
    expect(trip.snapshots.length).toBeGreaterThan(before);

    trip.device.visible = false;
    await trip.host.reviewForegroundWork();
    const hidden = trip.snapshots.length;
    await trip.elapse(20_000);
    expect(trip.snapshots.length).toBe(hidden);
  });

  it("shows each of the rider's taps, however fast they follow each other", async () => {
    trip = memoryTrip();
    await trip.begin(transitStartPackageFixture());
    const shown = () => {
      const last = trip.snapshots.at(-1);
      return last?.kind === "transit" ? last.transitProgress : null;
    };
    let expectedPhase = "walking";
    for (const [type, phase] of [
      ["board", "riding"],
      ["undo", "walking"],
      ["board", "riding"],
    ] as const) {
      const reply = await trip.command("transit.action", {
        actionId: `tap-${trip.clock.now()}`,
        itineraryFingerprint: FIXTURE_FINGERPRINT,
        expectedPhase,
        type,
        legIndex: 1,
      });
      expect(reply.type).toBe("session.updated");
      expect(shown()).toMatchObject({ phase });
      expectedPhase = phase;
      trip.clock.advance(100);
    }
  });
});

describe("the end of a trip", () => {
  it("stops the positions and is remembered", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    expect(trip.device.running).toBe(true);
    const reply = await trip.command("session.stop");
    expect(reply).toMatchObject({ type: "session.stopped", payload: { finalStatus: "stopped" } });
    expect(trip.device.running).toBe(false);
    expect(await trip.guided()).toBeNull();
    // The reply was the page's notice.
    expect(trip.ended).toEqual([]);
  });

  it("gives up what was asked about its route", async () => {
    trip = memoryTrip();
    trip.device.slow = true;
    const { coordinator } = trip.host;
    const { startPackage } = drivingAt(0, { lengthMeters: LENGTH }).payload;
    await coordinator.dispatch({ type: "session.prepare", payload: { startPackage } });
    const sessionId = (await trip.store.loadActive())?.sessionId;
    await coordinator.dispatch({ type: "session.start", payload: {}, sessionId });
    await vi.waitFor(() => expect(trip.signals).toHaveLength(1));
    expect(trip.signals[0]?.aborted).toBe(false);
    await coordinator.dispatch({ type: "session.stop", payload: {}, sessionId });
    expect(trip.signals[0]?.aborted).toBe(true);
  });
});

describe("a shared trip", () => {
  const SHARING = { publishKey: "K".repeat(43), token: "T".repeat(43), ownerId: "me" };
  const { publishKey: _key, ...SHOWN } = SHARING;
  const share = () => trip.command("sharing.update", { action: "start", sharing: SHARING });
  const takeBack = (token = SHARING.token) =>
    trip.command("sharing.update", { action: "end", token });
  const statuses = () => trip.told.map(({ progress }) => progress.status);

  async function onTheRoad(overrides: object = {}) {
    trip = memoryTrip();
    const { startPackage } = drivingAt(0, { lengthMeters: LENGTH }).payload;
    await trip.begin({ ...startPackage, ...overrides });
    await trip.drive(10);
  }
  async function arrive() {
    for (const meters of [LENGTH - 30, LENGTH - 10, LENGTH]) await trip.drive(meters, 5_000);
  }
  async function onTheTrain() {
    trip = memoryTrip();
    await trip.begin(transitStartPackageFixture());
    await trip.drive(10);
  }

  it("shares the position without an arrival time when a train ahead is cancelled", async () => {
    trip = memoryTrip();
    const start = transitStartPackageFixture();
    start.itinerary.legs = start.itinerary.legs.map((leg) =>
      leg.mode === "rail" ? { ...leg, cancelled: true } : leg,
    );
    await trip.begin(start);
    await trip.drive(10);
    await share();
    expect(trip.told.at(-1)?.progress).toMatchObject({
      status: "active",
      mode: "transit",
      position: expect.any(Object),
      arrivalAt: null,
    });
  });

  async function trainAction(type: "board" | "alight" | "undo", expectedPhase: TransitPhase) {
    const reply = await trip.command("transit.action", {
      actionId: type,
      itineraryFingerprint: FIXTURE_FINGERPRINT,
      expectedPhase,
      type,
      legIndex: 1,
    });
    expect(reply.type).toBe("session.updated");
  }

  it("withdraws the shared estimate after getting off elsewhere and restores it on undo", async () => {
    // The test position is far from the planned stop.
    await onTheTrain();
    await share();
    await trainAction("board", "walking");
    await trainAction("alight", "riding");
    await trip.elapse(20_000);
    await trainAction("undo", "walking");
    await trip.elapse(20_000);
    const time = new Date(transitStartPackageFixture().itinerary.endTime).toISOString();
    expect(trip.told.map(({ progress }) => progress)).toMatchObject([
      { status: "active", arrivalAt: time },
      { status: "active", arrivalAt: null },
      { status: "active", arrivalAt: time },
    ]);
  });

  it("keeps sharing position without the obsolete arrival after repairing the last walk", async () => {
    await onTheTrain();
    await share();
    await trainAction("board", "walking");
    await trainAction("alight", "riding");
    const geometry = [pointAt(10), [8.68, 50.11]];
    const reply = await trip.command("transit.walk-route", {
      itineraryFingerprint: FIXTURE_FINGERPRINT,
      legIndex: 2,
      route: {
        mode: "walking",
        distance: 3000,
        duration: 2400,
        geometry,
        steps: [
          {
            instruction: "Walk to the office",
            distance: 3000,
            duration: 2400,
            coordinates: geometry,
          },
        ],
      },
    });
    expect(reply.type).toBe("session.updated");
    expect(trip.snapshots.at(-1)).toMatchObject({
      transitProgress: {
        phase: "walking",
        offPlan: false,
        walkRevision: 1,
        repairedWalkLegIndex: 2,
      },
    });
    await trip.elapse(20_000);
    expect(trip.told.at(-1)?.progress).toMatchObject({
      status: "active",
      position: expect.any(Object),
      arrivalAt: null,
    });
  });

  it("tells where it is at once and then every 20 seconds", async () => {
    await onTheRoad();
    const reply = await share();
    expect(reply.type).toBe("session.updated");
    const session = await trip.store.loadActive();
    const [longitude, latitude] = pointAt(10);
    const destination = pointAt(LENGTH);
    expect(trip.told).toEqual([
      {
        publishKey: SHARING.publishKey,
        revision: session?.revision,
        progress: {
          status: "active",
          position: { lat: latitude, lng: longitude },
          positionAt: new Date(trip.clock.now()).toISOString(),
          destination: { lat: destination[1], lng: destination[0] },
          mode: "driving",
          arrivalAt: new Date(Number(session?.payload.progress?.etaEpochMs)).toISOString(),
        },
      },
    ]);
    await trip.drive(30, 19_000);
    expect(trip.told).toHaveLength(1);
    await trip.drive(50, 1_000);
    expect(trip.told).toHaveLength(2);
    expect(trip.told[1]?.revision).toBeGreaterThan(trip.told[0]?.revision ?? 0);
  });

  it("shows the page the link and its owner, and neither the key nor the time of an update", async () => {
    await onTheRoad();
    const reply = await share();
    await trip.drive(30, 20_000);
    expect(trip.snapshots.at(-1)?.sharing).toEqual(SHOWN);
    expect(JSON.stringify([reply, trip.snapshots])).not.toContain(SHARING.publishKey);
    expect(parseMobileSession(JSON.stringify(await trip.store.loadActive()))).toMatchObject({
      ok: true,
      session: { sharing: SHARING },
    });
  });

  it("has nothing to tell before the first position", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    await share();
    expect(trip.told).toEqual([]);
    await trip.drive(10);
    expect(statuses()).toEqual(["active"]);
  });

  it("does not pass an estimated position off as a new one", async () => {
    await onTheTrain();
    await share();
    const seen = trip.told[0]?.progress;
    trip.clock.advance(60_000);
    await trip.host.coordinator.passTime();
    await trip.settle();
    expect(trip.told).toHaveLength(2);
    expect(trip.told[1]?.progress).toMatchObject({
      position: seen?.status === "active" && seen.position,
      positionAt: seen?.status === "active" && seen.positionAt,
    });
  });

  it("counts the stays planned on the way in the arrival", async () => {
    const [stopLng = 0, stopLat = 0] = pointAt(30_000);
    const [lng = 0, lat = 0] = pointAt(LENGTH);
    const start = pointAt(0);
    await onTheRoad({
      destinationWaypoints: [start, [stopLng, stopLat], [lng, lat]],
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [
          { lng: start[0], lat: start[1] },
          { lng: stopLng, lat: stopLat },
          { lng, lat },
        ],
        schedules: [null, { dwellSeconds: 7_200 }, null],
      },
    });
    await share();
    const session = await trip.store.loadActive();
    const driveEndsMs = Number(session?.payload.progress?.etaEpochMs);
    expect(trip.told[0]?.progress).toMatchObject({
      status: "active",
      arrivalAt: new Date(driveEndsMs + 7_200_000).toISOString(),
    });
  });

  it("tells an arrival at once, and that it was taken back", async () => {
    trip = memoryTrip();
    const { itinerary, ...rest } = transitStartPackageFixture();
    await trip.begin({ ...rest, itinerary: { ...itinerary, legs: itinerary.legs.slice(0, 2) } });
    const { lng: longitude, lat: latitude } = itinerary.legs[1]?.to ?? { lng: 0, lat: 0 };
    await trip.host.coordinator.handleLocationBatch({
      locations: [{ coords: { longitude, latitude, accuracy: 5 }, timestamp: trip.clock.now() }],
    });
    await share();
    await trainAction("board", "walking");
    await trainAction("alight", "riding");
    await trainAction("undo", "arrived");
    expect(statuses()).toEqual(["active", "arrived", "active"]);
    const revisions = trip.told.map(({ revision }) => revision);
    expect(revisions).toEqual([...revisions].sort((x, y) => x - y));
  });

  it("takes back an arrival also before the trip has a position", async () => {
    trip = memoryTrip();
    const { itinerary, ...rest } = transitStartPackageFixture();
    await trip.begin({ ...rest, itinerary: { ...itinerary, legs: itinerary.legs.slice(0, 2) } });
    await share();
    await trainAction("board", "walking");
    await trainAction("alight", "riding");
    await trainAction("undo", "arrived");
    // Again after a while, because one update can get lost.
    trip.clock.advance(20_000);
    await trip.command("settings.update", { voiceEnabled: false });
    expect(statuses()).toEqual(["arrived", "waiting", "waiting"]);
  });

  it("keeps the time of the arrival, whatever the trip does after it", async () => {
    await onTheRoad();
    await share();
    await arrive();
    const arrived = trip.told.at(-1);
    trip.clock.advance(60_000);
    await trip.command("settings.update", { voiceEnabled: false });
    expect(trip.told.at(-1)?.revision).toBeGreaterThan(arrived?.revision ?? 0);
    expect(trip.told.at(-1)?.progress).toEqual(arrived?.progress);
  });

  it("does not say that an arrived trip was ended", async () => {
    await onTheRoad();
    await share();
    await arrive();
    expect(await trip.store.loadActive()).toMatchObject({ status: "arrived" });
    await trip.command("session.complete");
    expect(statuses().at(-1)).toBe("arrived");
  });

  it.each(["session.stop", "session.complete"] as const)(
    "tells once that it is over after %s, though the trip is gone",
    async (end) => {
      await onTheRoad();
      await share();
      await trip.command(end);
      expect(await trip.store.loadActive()).toBeNull();
      expect(trip.told.slice(1)).toMatchObject([
        { publishKey: SHARING.publishKey, progress: { status: "ended" } },
      ]);
    },
  );

  it("does not give up telling the end, and lets the background task wait for it", async () => {
    await onTheRoad();
    await share();
    let answer = () => {};
    trip.device.answered = new Promise((resolve) => {
      answer = resolve;
    });
    const { sessionId } = (await trip.store.loadActive()) ?? {};
    await trip.host.coordinator.dispatch({ type: "session.stop", payload: {}, sessionId });
    let settled = false;
    const work = trip.host.coordinator.settleRemoteWork().then(() => {
      settled = true;
    });
    trip.host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    // Nothing that could give it up.
    expect(trip.signals.at(-1)).toBeUndefined();
    answer();
    await work;
    expect(statuses()).toEqual(["active", "ended"]);
  });

  it("forgets a share the server no longer knows", async () => {
    await onTheRoad();
    await share();
    trip.device.sharing = 404;
    await trip.drive(30, 20_000);
    expect((await trip.store.loadActive())?.sharing).toBeUndefined();
    expect(trip.snapshots.at(-1)).not.toHaveProperty("sharing");
    await trip.drive(50, 20_000);
    expect(trip.told).toHaveLength(2);
  });

  it("asks no more once the server needs a newer app, and says so", async () => {
    await onTheRoad();
    trip.device.sharing = 426;
    await share();
    expect(trip.snapshots.at(-1)?.sharing).toEqual({ ...SHOWN, updateRequired: true });
    expect(parseMobileSession(JSON.stringify(await trip.store.loadActive())).ok).toBe(true);
    await trip.drive(30, 20_000);
    expect(trip.told).toHaveLength(1);
    // The page can still take it back, and share anew.
    await takeBack();
    expect(trip.snapshots.at(-1)).not.toHaveProperty("sharing");
  });

  it.each([
    [404, undefined],
    [426, { ...SHOWN, updateRequired: true }],
  ])(
    "also hears from the answer to the arrival (%s) that nobody takes updates",
    async (status, shown) => {
      await onTheRoad();
      await share();
      trip.device.sharing = status;
      await arrive();
      expect(trip.snapshots.at(-1)?.status).toBe("arrived");
      expect(trip.snapshots.at(-1)?.sharing).toEqual(shown);
      trip.clock.advance(60_000);
      await trip.command("settings.update", { voiceEnabled: false });
      expect(statuses()).toEqual(["active", "arrived"]);
    },
  );

  it("keeps one that the server could not take an update for", async () => {
    await onTheRoad();
    trip.device.sharing = 503;
    await share();
    await trip.drive(30, 20_000);
    expect(trip.told).toHaveLength(2);
    expect(trip.snapshots.at(-1)?.sharing).toEqual(SHOWN);
  });

  it("does not forget the share that took the place of the lost one", async () => {
    await onTheRoad();
    await share();
    await trip.host.coordinator.applyShareRefusal({ publishKey: "an earlier key", reason: "over" });
    expect((await trip.store.loadActive())?.sharing).toMatchObject(SHARING);
  });

  it("stays shared on a new route, and tells the new destination", async () => {
    await onTheRoad();
    await share();
    const shown = trip.snapshots.at(-1);
    const { startPackage } = drivingAt(0, { lengthMeters: 40_000 }).payload;
    const reply = await trip.command("session.replace", {
      startPackage,
      replaces: shown?.kind === "ground" && shown.routeId,
    });
    expect(reply.type).toBe("session.replaced");
    await trip.drive(30, 20_000);
    const [lng, lat] = pointAt(40_000);
    expect(trip.told.at(-1)?.progress).toMatchObject({ destination: { lat, lng } });
  });

  it.each([
    ["hears of it", 200],
    ["has ended it already", 404],
    ["cannot be reached", 503],
  ])("takes only the named share back, for good also when the server %s", async (_how, status) => {
    await onTheRoad();
    await share();
    expect((await takeBack("an-earlier-link")).type).toBe("session.updated");
    expect(statuses()).toEqual(["active"]);
    expect(trip.snapshots.at(-1)?.sharing).toEqual(SHOWN);

    trip.device.sharing = status;
    expect((await takeBack()).type).toBe("session.updated");
    expect(statuses()).toEqual(["active", "ended"]);
    expect(trip.snapshots.at(-1)).not.toHaveProperty("sharing");
    expect(JSON.stringify(await trip.store.loadActive())).not.toContain(SHARING.publishKey);
    expect(trip.recorded.includes("share-end")).toBe(status === 503);

    // The connection is back, and the trip has a new position.
    trip.device.sharing = 200;
    await trip.drive(30, 20_000);
    expect(statuses()).toEqual(["active", "ended"]);
  });

  it("does not share a simulated trip, and stops sharing one that becomes simulated", async () => {
    await onTheRoad();
    trip.device.simulated = true;
    expect(await share()).toEqual({ type: "native.error", payload: { code: "invalid-state" } });
    trip.device.simulated = false;
    await share();
    trip.device.simulated = true;
    await trip.drive(5_000, 20_000);
    expect(statuses()).toEqual(["active", "ended"]);
    expect((await trip.store.loadActive())?.sharing).toBeUndefined();
  });

  it("refuses to share another trip than the one in view", async () => {
    await onTheRoad();
    const reply = await trip.host.coordinator.dispatch({
      type: "sharing.update",
      payload: { action: "start", sharing: SHARING },
      sessionId: "another-trip",
    });
    expect(reply).toEqual({ type: "native.error", payload: { code: "revision-conflict" } });
    expect(trip.told).toEqual([]);
  });
});
