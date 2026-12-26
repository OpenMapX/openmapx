import { type GroundMobileSession, REROUTE_IN_FLIGHT_STALE_MS } from "@openmapx/core/navigation";
import { nth } from "../testing/nth";
import { projectSurface } from "./surfaces/projectSurface";
import {
  driveStraightRoute,
  type ForegroundHarness,
  groundStartPackage,
  rawFix,
  startForegroundHarness,
  straightRoutePoint,
} from "./testing/foregroundHarness";

/**
 * When the native session asks the server for a new route, and when it holds
 * back: one request at a time, a pause after repeated successful reroutes that
 * keep reading off route, and nothing sent while the phone is offline.
 */

let harness: ForegroundHarness;
afterEach(async () => {
  await harness?.shutdown();
});

const DIRECTIONS_PATH = "/api/integrations/routing/directions";
/** Well away from the followed road. */
const OFF_ROUTE: readonly [number, number] = [8.75, 50.2];
const DESTINATION = straightRoutePoint(-1);

/** A route between two points, with one step. */
function routeBetween(from: readonly [number, number], to: readonly [number, number]) {
  const geometry = Array.from({ length: 40 }, (_, index) => [
    from[0] + ((to[0] - from[0]) * index) / 39,
    from[1] + ((to[1] - from[1]) * index) / 39,
  ]);
  return {
    distance: 22_000,
    duration: 1_300,
    geometry,
    mode: "driving",
    steps: [
      {
        instruction: "Head south-east",
        verbalSuccinct: "Head south-east",
        verbalAlert: "Head south-east now",
        distance: 22_000,
        duration: 1_300,
        name: "Umleitung",
      },
    ],
  };
}

function directionsRequests(): number {
  return harness.phone.network.requests.filter((url) => url.includes(DIRECTIONS_PATH)).length;
}

/** The state of the reroute in the last message to the page. */
function lastRerouteSent(): unknown {
  const last = harness.sent.filter(({ type }) => type === "snapshot.update").at(-1);
  return (last?.payload as { snapshot?: { reroute?: unknown } } | undefined)?.snapshot?.reroute;
}

async function ground(): Promise<GroundMobileSession> {
  const session = await harness.session();
  if (session?.kind !== "ground") throw new Error("no ground session");
  return session;
}

/** Stands off route for `seconds`, one fix a second. */
async function offRouteFor(seconds: number, at: readonly [number, number] = OFF_ROUTE) {
  for (let second = 0; second < seconds; second += 1) {
    harness.phone.clock.advance(1_000);
    await harness.deliver([rawFix(harness.phone.clock, at, { speed: 10 })]);
  }
}

describe("reroute guards on the native session", () => {
  it("keeps one request open at a time while the answer is slow", async () => {
    harness = await startForegroundHarness();
    const held: Array<(response: Response) => void> = [];
    harness.phone.network.respond = (url) =>
      url.includes(DIRECTIONS_PATH)
        ? new Promise<Response>((resolve) => held.push(resolve))
        : Promise.reject(new TypeError("Network request failed"));
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);

    // Long enough for the engine to ask again several times, within the
    // request's own deadline.
    for (let second = 0; second < 12; second += 1) {
      harness.phone.clock.advance(1_000);
      await harness.navigation.coordinator.handleLocationBatch({
        locations: [rawFix(harness.phone.clock, OFF_ROUTE, { speed: 10 })],
      });
      await harness.navigation.coordinator.settle();
    }

    expect(directionsRequests()).toBe(1);
    expect((await ground()).payload.reroute.status).toBe("in-flight");

    nth(held, 0)(Response.json({ routes: [routeBetween(OFF_ROUTE, DESTINATION)] }));
    await harness.settle();
    const rerouted = await ground();
    expect(rerouted.payload.reroute.status).toBe("idle");
    expect(rerouted.payload.startPackage.route.geometry[0]).toEqual([...OFF_ROUTE]);
  });

  it("pauses after three reroutes in two minutes that keep reading off route", async () => {
    harness = await startForegroundHarness();
    // Every answer starts somewhere the driver is not, so each new route reads
    // off route again: the churn the guard exists for.
    const elsewhere: readonly [number, number] = [8.6, 50.0];
    harness.phone.network.respond = async (url) =>
      url.includes(DIRECTIONS_PATH)
        ? Response.json({ routes: [routeBetween(elsewhere, DESTINATION)] })
        : Promise.reject(new TypeError("Network request failed"));
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);

    let seconds = 0;
    while (directionsRequests() < 3 && seconds < 110) {
      await offRouteFor(1);
      seconds += 1;
    }
    expect(directionsRequests()).toBe(3);
    const churned = await ground();
    expect(churned.payload.rerouteChurn?.cooldownUntilMs).toBeGreaterThan(
      harness.phone.clock.now(),
    );

    // Off route throughout the cooldown, and still no fourth request.
    await offRouteFor(25);
    expect(directionsRequests()).toBe(3);

    // Once it is over, a reroute that is still needed is asked for again.
    await offRouteFor(40);
    expect(directionsRequests()).toBeGreaterThan(3);
  });

  it.each([
    ["a new route is being calculated", "online", "in-flight"],
    ["rerouting waits for a connection", "offline", "unavailable"],
  ] as const)("tells the page at once that %s", async (_, connectivity, status) => {
    harness = await startForegroundHarness();
    const held: Array<(response: Response) => void> = [];
    harness.phone.network.respond = (url) =>
      url.includes(DIRECTIONS_PATH)
        ? new Promise<Response>((resolve) => held.push(resolve))
        : Promise.reject(new TypeError("Network request failed"));
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);
    if (connectivity === "offline") {
      harness.phone.connectivity.set("offline");
      await harness.elapse(4_000);
    }

    while ((await ground()).payload.reroute.status === "idle") {
      // The answer to a setting makes the next fix ordinary progress that
      // follows too soon for the page to hear of it.
      await harness.command("settings.update", { keepScreenOn: true });
      harness.phone.clock.advance(990);
      await harness.navigation.coordinator.handleLocationBatch({
        locations: [rawFix(harness.phone.clock, OFF_ROUTE, { speed: 10 })],
      });
    }
    expect(lastRerouteSent()).toMatchObject({ status });
    for (const answer of held) answer(Response.json({ routes: [] }));
  });

  it("tells the page at once that a request failed", async () => {
    harness = await startForegroundHarness();
    harness.phone.network.respond = async () => {
      throw new TypeError("Network request failed");
    };
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);
    while (directionsRequests() === 0) await offRouteFor(1);
    await harness.elapse(0);

    // No later fix is needed: the last one may be the driver stopping.
    expect((await ground()).payload.reroute.status).toBe("pending");
    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "network" });
  });

  it("asks again once the failure delay is over, not after the engine's own backoff too", async () => {
    harness = await startForegroundHarness();
    const askedAt: number[] = [];
    harness.phone.network.respond = async (url) => {
      if (!url.includes(DIRECTIONS_PATH)) throw new TypeError("Network request failed");
      askedAt.push(harness.phone.clock.now());
      // The first three answers fail.
      if (askedAt.length <= 3) throw new TypeError("Network request failed");
      return Response.json({ routes: [routeBetween(OFF_ROUTE, DESTINATION)] });
    };
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);

    let seconds = 0;
    while (askedAt.length < 4 && seconds < 120) {
      await offRouteFor(1);
      seconds += 1;
    }

    expect(askedAt).toHaveLength(4);
    // After the third failure the delay is 12 s plus up to 1 s of jitter, and
    // fixes arrive once a second. The engine asks inside that delay; spending
    // its request there would add its own growing backoff, about 15 s more.
    expect(nth(askedAt, 3) - nth(askedAt, 2)).toBeLessThanOrEqual(14_000);
    expect((await ground()).payload.startPackage.route.geometry[0]).toEqual([...OFF_ROUTE]);
  });

  it("asks nothing while offline and asks once the connection is back", async () => {
    harness = await startForegroundHarness();
    harness.phone.network.respond = async (url) =>
      url.includes(DIRECTIONS_PATH)
        ? Response.json({ routes: [routeBetween(OFF_ROUTE, DESTINATION)] })
        : Promise.reject(new TypeError("Network request failed"));
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);
    harness.phone.connectivity.set("offline");
    await harness.elapse(4_000);

    await offRouteFor(20);

    expect(directionsRequests()).toBe(0);
    expect((await ground()).payload.reroute.status).toBe("unavailable");

    harness.phone.connectivity.set("online");
    await harness.elapse(4_000);

    expect(directionsRequests()).toBe(1);
    expect((await ground()).payload.startPackage.route.geometry[0]).toEqual([...OFF_ROUTE]);
  });

  async function relaunchWithUnansweredReroute() {
    harness = await startForegroundHarness();
    harness.phone.network.respond = (url) =>
      url.includes(DIRECTIONS_PATH)
        ? new Promise<Response>(() => {})
        : Promise.reject(new TypeError("Network request failed"));
    await harness.start(groundStartPackage());
    await driveStraightRoute(harness, 0, 5);
    for (let second = 0; second < 6; second += 1) {
      harness.phone.clock.advance(1_000);
      await harness.navigation.coordinator.handleLocationBatch({
        locations: [rawFix(harness.phone.clock, OFF_ROUTE, { speed: 10 })],
      });
      await harness.navigation.coordinator.settle();
    }
    expect(directionsRequests()).toBe(1);

    const pending = await ground();
    const { requestId } = pending.payload.reroute;
    if (!requestId) throw new Error("no pending reroute");
    // The process that sent it died with the request open.
    harness = await harness.relaunch();
    return { requestId, sessionId: pending.sessionId, baseRevision: pending.revision };
  }

  it("resumes guidance and coasting on route after losing an unanswered request", async () => {
    const pending = await relaunchWithUnansweredReroute();
    await driveStraightRoute(harness, 12, 14);
    expect((await ground()).payload.reroute.requestId).toBe(pending.requestId);

    harness.phone.clock.advance(REROUTE_IN_FLIGHT_STALE_MS);
    await driveStraightRoute(harness, 35, 37);
    const resumed = await ground();
    expect(resumed.payload.offRoute).toBe(false);
    expect(projectSurface(resumed, harness.phone.clock.now())?.instruction).toBe(
      "Turn left onto Zweite Straße",
    );
    expect(resumed.payload.reroute).toEqual({ status: "idle", attempts: 0 });
    expect(directionsRequests()).toBe(1);

    await harness.navigation.coordinator.applyReroute({
      requestId: pending.requestId,
      code: "timeout",
    });
    expect((await ground()).revision).toBe(resumed.revision);
    await harness.elapse(5_000);
    expect((await ground()).payload.coasting).toBe(true);
  });

  it("stops telling the page about a request that was lost, even to someone who has stopped", async () => {
    await relaunchWithUnansweredReroute();
    // The last fix comes within a second of the one before, when the page hears
    // of ordinary progress only once a second.
    harness.phone.clock.advance(REROUTE_IN_FLIGHT_STALE_MS - 1_500);
    await harness.deliver([rawFix(harness.phone.clock, OFF_ROUTE, { speed: 0 })]);
    expect(lastRerouteSent()).toMatchObject({ status: "in-flight" });
    harness.phone.clock.advance(900);
    await harness.deliver([rawFix(harness.phone.clock, OFF_ROUTE, { speed: 0 })]);

    expect(directionsRequests()).toBe(1);
    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
  });

  it("stops telling the page about a request that was lost when no position comes in", async () => {
    await relaunchWithUnansweredReroute();
    // Opening the app reviews the trip it finds.
    await harness.setVisible(true);
    await harness.elapse(REROUTE_IN_FLIGHT_STALE_MS / 2);
    expect((await ground()).payload.reroute.status).toBe("in-flight");

    await harness.elapse(REROUTE_IN_FLIGHT_STALE_MS / 2);

    expect((await ground()).payload.reroute.status).toBe("pending");
    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
  });

  it("drops a request that was already overdue when the app is opened", async () => {
    await relaunchWithUnansweredReroute();
    harness.phone.clock.advance(REROUTE_IN_FLIGHT_STALE_MS);
    await harness.setVisible(true);
    await harness.elapse(0);

    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
  });

  it("still ends a lost request when the clock is set back while it waits", async () => {
    await relaunchWithUnansweredReroute();
    await harness.setVisible(true);
    harness.phone.clock.setBack(5_000);
    await harness.elapse(REROUTE_IN_FLIGHT_STALE_MS);
    expect((await ground()).payload.reroute.status).toBe("in-flight");

    await harness.elapse(5_000);

    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
  });

  it.each([
    ["", 5_000],
    [" and before the start of the trip", 600_000],
  ])("drops a request that a clock set back puts in the future%s", async (_, ms) => {
    const { sessionId } = await relaunchWithUnansweredReroute();
    harness.phone.clock.setBack(ms);
    await harness.setVisible(true);
    await harness.elapse(0);

    expect((await ground()).sessionId).toBe(sessionId);
    expect(lastRerouteSent()).toMatchObject({ status: "pending", lastFailureCode: "timeout" });
  });

  it("asks again after a request whose answer never came back", async () => {
    await relaunchWithUnansweredReroute();
    harness.phone.network.respond = async (url) =>
      url.includes(DIRECTIONS_PATH)
        ? Response.json({ routes: [routeBetween(OFF_ROUTE, DESTINATION)] })
        : Promise.reject(new TypeError("Network request failed"));
    await offRouteFor(40);

    expect(directionsRequests()).toBe(2);
    expect((await ground()).payload.startPackage.route.geometry[0]).toEqual([...OFF_ROUTE]);
  });
});
