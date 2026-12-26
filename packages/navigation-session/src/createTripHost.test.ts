import {
  type GroundNavigationSettings,
  MOBILE_PROTOCOL_MAX,
  type NativeSnapshot,
  type TransitFullSnapshot,
  webToNativeSchema,
} from "@openmapx/core/navigation";
import type { ApiClient } from "@openmapx/core/navigation/api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECTIVITY_DEBOUNCE_MS,
  type ConnectivityState,
} from "./connectivity/ConnectivityDriver";
import { createProcessorRegistry, createTripHost } from "./createTripHost";
import { drivingAt, pointAt, roadGeometry, routeAlong } from "./ground/testing/straightRoad";
import { MemorySessionStore } from "./MemorySessionStore";
import { SerialExecutor } from "./serialExecutor";
import { FakeClock, transitStartPackageFixture } from "./testing";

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
    spoken: [] as string[],
    profiles: [] as string[],
  };
  let reportConnection = (_state: ConnectivityState) => {};
  const asked: string[] = [];
  const snapshots: NativeSnapshot[] = [];
  const store = new MemorySessionStore("https://openmapx.example");
  const client = {
    get: async (path: string) => {
      asked.push(path);
      if (!(path in answers)) throw new Error("no answer");
      return answers[path];
    },
    post: async (path: string) => {
      asked.push(path);
      throw new Error("no answer");
    },
  } as unknown as ApiClient;
  const queue = new SerialExecutor();
  const host = createTripHost({
    core: {
      repository: store,
      processors: createProcessorRegistry(),
      executor: queue,
    },
    client,
    bridge: {
      send: (type, payload) => {
        if (type === "snapshot.update")
          snapshots.push((payload as { snapshot: NativeSnapshot }).snapshot);
        return "sent";
      },
    },
    permissions: {
      state: async () => "foreground",
      isAppActive: () => device.visible,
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

  let messages = 0;
  const trip = {
    host,
    queue,
    device,
    asked,
    clock,
    snapshots,
    /** Lets everything that is under way finish. */
    async settle() {
      for (let i = 0; i < 5; i += 1) {
        await host.coordinator.settleRemoteWork();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    async command(type: string, payload: unknown = {}) {
      messages += 1;
      const { sessionId, revision } = store.current ?? {};
      const reply = await host.coordinator.dispatch(
        webToNativeSchema.parse({
          protocolVersion: MOBILE_PROTOCOL_MAX,
          type,
          messageId: `m${messages}`,
          channelNonce: "page",
          sentAtMs: clock.now(),
          payload,
          ...(sessionId && { sessionId }),
          ...(type === "session.start" && { revision }),
        }),
      );
      await trip.settle();
      return reply;
    },
    async begin(startPackage: unknown) {
      await trip.command("session.prepare", { startPackage });
      const reply = await trip.command("session.start");
      expect(reply?.type).toBe("session.started");
    },
    async drive(alongMeters: number, afterMs = 1_000) {
      clock.advance(afterMs);
      const [longitude, latitude] = pointAt(alongMeters);
      await host.coordinator.handleLocationBatch({
        locations: [
          { coords: { longitude, latitude, accuracy: 5, speed: 20 }, timestamp: clock.now() },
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
    guided() {
      const session = store.current;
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
    expect(trip.guided()?.offer).toBeUndefined();
    await trip.drive(60, 300_000);
    const offer = trip.guided()?.offer;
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
    expect(reply).toMatchObject({
      type: "snapshot.update",
      payload: { snapshot: { route: { duration: 1_800 } } },
    });
    expect(trip.guided()).toMatchObject({ routeSelectionIntent: "userSelected" });
    expect(trip.guided()?.offer).toBeUndefined();
  });

  it("offers nothing more on a trip whose driver declined", async () => {
    const { offerId } = await offered();
    await trip.command("route.offer", { offerId, answer: "dismiss" });
    expect(trip.guided()).toMatchObject({ route: { duration: 3_000 } });
    await trip.drive(120, 300_000);
    expect(trip.guided()?.offer).toBeUndefined();
  });

  it("does not act on an answer to an offer that is gone", async () => {
    await offered();
    const reply = await trip.command("route.offer", { offerId: "earlier", answer: "accept" });
    expect(reply?.type).toBe("snapshot.update");
    expect(trip.guided()).toMatchObject({ route: { duration: 3_000 } });
  });

  it("switches by itself after ten seconds when the driver wants that", async () => {
    await offered({ autoSwitchFasterRoutes: true });
    await trip.elapse(9_000);
    expect(trip.guided()).toMatchObject({ route: { duration: 3_000 } });
    await trip.elapse(1_000);
    expect(trip.guided()).toMatchObject({
      route: { duration: 1_800 },
      routeSelectionIntent: "automatic",
    });
  });

  it("withdraws the offer once nobody can see it", async () => {
    await offered({ autoSwitchFasterRoutes: true });
    trip.device.visible = false;
    await trip.host.reviewForegroundWork();
    await trip.elapse(20_000);
    expect(trip.guided()?.offer).toBeUndefined();
    expect(trip.guided()).toMatchObject({ route: { duration: 3_000 } });
  });
});

describe("a trip without a connection", () => {
  it("withdraws an offer at once, so that nothing switches to it", async () => {
    trip = memoryTrip({ [DIRECTIONS]: { routes: [BYPASS] } });
    const settings = { fasterRoutes: true, autoSwitchFasterRoutes: true };
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH, settings }).payload.startPackage);
    await trip.drive(10);
    await trip.drive(60, 300_000);
    expect(trip.guided()?.offer).toBeDefined();

    await trip.connection("offline");
    expect(trip.snapshots.at(-1)).toMatchObject({ connectivity: "offline" });
    expect(trip.snapshots.at(-1)).not.toHaveProperty("offer");
    await trip.elapse(20_000);
    expect(trip.guided()).toMatchObject({ route: { duration: 3_000 } });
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
    expect(trip.guided()).toBeNull();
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
      expectedPhase: shown.phase,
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
});

describe("the end of a trip", () => {
  it("stops the positions and is remembered", async () => {
    trip = memoryTrip();
    await trip.begin(drivingAt(0, { lengthMeters: LENGTH }).payload.startPackage);
    expect(trip.device.running).toBe(true);
    const reply = await trip.command("session.stop");
    expect(reply).toMatchObject({ type: "session.stopped", payload: { finalStatus: "stopped" } });
    expect(trip.device.running).toBe(false);
    expect(trip.guided()).toBeNull();
  });
});
