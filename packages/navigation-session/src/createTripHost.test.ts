import type {
  GroundNavigationSettings,
  NativeSnapshot,
  TransitFullSnapshot,
} from "@openmapx/core/navigation";
import type { ApiClient, ApiRequestOptions } from "@openmapx/core/navigation/api";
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
    /** The server takes its time over everything that is posted. */
    slow: false,
    spoken: [] as string[],
    profiles: [] as string[],
  };
  let reportConnection = (_state: ConnectivityState) => {};
  const asked: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const snapshots: NativeSnapshot[] = [];
  const ended: SessionEnded[] = [];
  const store = new MemorySessionStore("https://openmapx.example");
  const client = {
    get: async (path: string) => {
      asked.push(path);
      if (!(path in answers)) throw new Error("no answer");
      return answers[path];
    },
    post: async (path: string, _body: unknown, options?: ApiRequestOptions) => {
      asked.push(path);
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
    diagnostics: { record: () => {} },
    clock: clock.now,
    schedule: clock.schedule,
  });

  const trip = {
    host,
    queue,
    device,
    asked,
    signals,
    clock,
    snapshots,
    ended,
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
