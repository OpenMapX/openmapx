import type { GroundMobileSession } from "@openmapx/core/navigation";
import {
  FIXTURE_FINGERPRINT,
  transitItineraryFixture,
  transitStartPackageFixture,
} from "@openmapx/navigation-session/testing";
import { buildDiagnosticExport } from "../diagnostics/exportDiagnostics";
import { selectInstance } from "../instances/instances";
import { SessionRepository } from "../storage/SessionRepository";
import { CURRENT_INSTANCE, SELECT_INSTANCE } from "../storage/sql";
import { nth } from "../testing/nth";
import {
  createFakePhone,
  driveStraightRoute,
  type ForegroundHarness,
  groundStartPackage,
  type HeadlessHarness,
  rawFix,
  startForegroundHarness,
  straightRoutePoint,
} from "./testing/foregroundHarness";

/**
 * The operating system can kill the app mid-trip and start the process again
 * for a location batch, with no app and no page. That process composes
 * navigation from the same ports as the visible app, so an off-route driver
 * still gets a new route there.
 */

let foreground: ForegroundHarness | null = null;
let headless: HeadlessHarness | null = null;
afterEach(async () => {
  if (headless) await headless.shutdown();
  else await foreground?.shutdown();
  foreground = null;
  headless = null;
});

const DIRECTIONS_PATH = "/api/integrations/routing/directions";
const REFRESH_PATH = "/api/integrations/transit/plan/refresh";
/** Well away from the followed road. */
const OFF_ROUTE: readonly [number, number] = [8.75, 50.2];
const DESTINATION = straightRoutePoint(-1);

/** A route from where the driver actually is to the destination. */
function detour() {
  const geometry = Array.from({ length: 40 }, (_, index) => [
    OFF_ROUTE[0] + ((DESTINATION[0] - OFF_ROUTE[0]) * index) / 39,
    OFF_ROUTE[1] + ((DESTINATION[1] - OFF_ROUTE[1]) * index) / 39,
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

async function groundSession(harness: { session(): Promise<unknown> }) {
  const session = (await harness.session()) as GroundMobileSession | null;
  if (session?.kind !== "ground") throw new Error("no ground session");
  return session;
}

/** A rider who is on board, whom the system will remind to get off. */
async function rideWithReminder(harness: ForegroundHarness) {
  const { sessionId } = await harness.start(transitStartPackageFixture());
  await harness.command(
    "transit.action",
    {
      type: "board",
      legIndex: 1,
      expectedPhase: "walking",
      actionId: "board",
      itineraryFingerprint: FIXTURE_FINGERPRINT,
    },
    { sessionId },
  );
}

/** An update of the app drops a trip it can no longer read; the system keeps its reminders. */
describe("the reminders of a trip that did not survive an update", () => {
  async function lostTrip() {
    foreground = await startForegroundHarness();
    foreground.phone.clock.advance(
      Date.parse("2026-08-09T08:20:00Z") - foreground.phone.clock.now(),
    );
    await rideWithReminder(foreground);
    const { scheduled } = foreground.phone.notifications;
    expect(scheduled.size).toBe(1);
    return { app: foreground, scheduled };
  }
  const drop = (harness: ForegroundHarness) =>
    harness.phone.storage.file.runAsync("DELETE FROM active_navigation");

  it("are cleared by a process that no app belongs to", async () => {
    const { app, scheduled } = await lostTrip();
    await drop(app);
    headless = await app.relaunchHeadless();
    await headless.settle();
    expect(scheduled.size).toBe(0);
  });

  it("are cleared when the app is opened", async () => {
    const { app, scheduled } = await lostTrip();
    await drop(app);
    foreground = await app.relaunch();
    await foreground.navigation.recovery.reconcile("active");
    expect(scheduled.size).toBe(0);
  });

  it("stay while the trip does", async () => {
    const { app, scheduled } = await lostTrip();
    headless = await app.relaunchHeadless();
    await headless.settle();
    expect(scheduled.size).toBe(1);
  });
});

describe("a process the system started for a location batch", () => {
  it("keeps a location failure count without retaining the platform error text", async () => {
    foreground = await startForegroundHarness();
    await foreground.start(groundStartPackage());
    headless = await foreground.relaunchHeadless();
    await headless.coordinator.handleLocationBatch({
      locations: [],
      errorCode: "location 50.11,8.68 with private token",
    });
    await headless.settle();

    const rows = await new SessionRepository(
      headless.phone.storage.file,
      "https://openmapx.com",
    ).listDiagnostics();
    expect(JSON.stringify(rows)).not.toMatch(/50\.11|8\.68|private token/);
    const report = buildDiagnosticExport(rows, {
      appVersion: "1.0.0",
      platform: "ios",
      screen: "load-error",
    });
    expect(report.locationBatches.failed).toBe(1);
  });

  it.each(["ios", "android"] as const)("reroutes an off-route driver (%s)", async (os) => {
    const device = createFakePhone({ os });
    const origin = "https://trip.example";
    await selectInstance(await device.storage.open(), origin, device.clock.now());
    foreground = await startForegroundHarness({
      phone: device,
      webOrigin: origin,
      apiOrigin: origin,
    });
    await foreground.start(groundStartPackage());
    await driveStraightRoute(foreground, 0, 10);
    await device.storage.file.runAsync(SELECT_INSTANCE, ["https://openmapx.com"]);
    device.network.requests.length = 0;
    headless = await foreground.relaunchHeadless();
    expect(await device.storage.file.getFirstAsync(CURRENT_INSTANCE)).toEqual({ origin });
    const { phone } = headless;
    phone.clock.timersPaused = os === "android";
    phone.network.respond = async (url) =>
      url.includes(DIRECTIONS_PATH)
        ? Response.json({ routes: [detour()] })
        : Promise.reject(new TypeError("Network request failed"));

    for (let fix = 0; fix < 20; fix += 1) {
      phone.clock.advance(1_000);
      expect(await headless.deliver([rawFix(phone.clock, OFF_ROUTE)])).toBe(true);
    }

    const session = await groundSession(headless);
    expect(phone.network.requests.some((url) => url.startsWith(origin + DIRECTIONS_PATH))).toBe(
      true,
    );
    expect(phone.network.requests.every((url) => new URL(url).origin === origin)).toBe(true);
    expect(session.payload.startPackage.route.geometry[0]).toEqual([...OFF_ROUTE]);
    expect(session.payload.reroute.status).not.toBe("pending");
    expect(phone.location.running).toBe(true);
    // Never prompts, never holds the screen and never restarts the stream.
    expect(phone.permissionScreens.shown).toEqual([]);
    expect(phone.keepAwake.held).toBe(false);
    expect(phone.location.calls).toEqual(["start"]);
  });

  it("hands batches to the visible app's composition once the app is opened", async () => {
    foreground = await startForegroundHarness();
    await foreground.start(groundStartPackage());
    headless = await foreground.relaunchHeadless();
    await headless.deliver([rawFix(headless.phone.clock, straightRoutePoint(1))]);

    const reopened = await headless.openApp();
    headless.phone.clock.advance(1_000);
    // The background task's own choice: the visible app's composition, now that it exists.
    await headless.deliver([rawFix(headless.phone.clock, straightRoutePoint(2))]);

    expect(reopened.sent.some((message) => message.type === "snapshot.update")).toBe(true);
    reopened.navigation.dispose();
  });
});

describe("a refresh in flight when the visible app takes over", () => {
  it.each(["guiding", "grant-revoked", "suspended", "disposed"] as const)(
    "commits the rotated token and uses only current ports after takeover (%s)",
    async (state) => {
      const device = createFakePhone();
      device.clock.advance(Date.parse("2026-08-09T08:20:00Z") - device.clock.now());
      foreground = await startForegroundHarness({ phone: device });
      foreground.phone.network.respond = async (url) =>
        url.includes(REFRESH_PATH)
          ? Response.json({ data: { itinerary: transitItineraryFixture() } })
          : Response.json({ data: { stops: [] } });
      await rideWithReminder(foreground);
      await foreground.elapse(5_000);
      const first = nth([...device.notifications.scheduled.values()], 0);
      expect(first.triggerAtMs).toBe(Date.parse("2026-08-09T08:37:00Z"));

      headless = await foreground.relaunchHeadless();
      const { phone } = headless;
      let answer: (response: Response) => void = () => {};
      phone.network.respond = (url) =>
        url.includes(REFRESH_PATH)
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : Promise.resolve(Response.json({ data: { stops: [] } }));
      const before = phone.network.requests.filter((url) => url.includes(REFRESH_PATH)).length;
      for (let tick = 0; tick < 8; tick += 1) {
        phone.clock.advance(5_000);
        await headless.coordinator.handleLocationBatch({ locations: [] });
        await headless.coordinator.settle();
      }
      expect(phone.network.requests.filter((url) => url.includes(REFRESH_PATH)).length).toBe(
        before + 1,
      );

      if (state === "grant-revoked") phone.notifications.granted = false;
      if (state === "suspended") phone.location.running = false;
      // Register the visible app on this process's executor, disposing the old owner.
      const reopened = await headless.openApp();
      try {
        await reopened.navigation.recovery.reconcile("active");
        if (state === "disposed") reopened.navigation.dispose();
        const itinerary = transitItineraryFixture();
        nth(itinerary.legs, 1).endTime = "2026-08-09T08:42:00Z";
        const beforeAnswer = reopened.sent.length;
        answer(
          Response.json({
            data: { itinerary: { ...itinerary, refreshToken: "tok_after_takeover" } },
          }),
        );
        await headless.settle();

        const session = await reopened.session();
        expect(session?.kind === "transit" && session.payload.refreshToken).toBe(
          "tok_after_takeover",
        );
        expect(session?.kind === "transit" && session.payload.refresh).toMatchObject({
          status: "ready",
          attempts: 0,
        });
        expect(
          session?.kind === "transit" && session.payload.refresh.ambiguousAttempts,
        ).toBeFalsy();
        const updates = reopened.sent.slice(beforeAnswer);
        if (state === "disposed") {
          expect(updates).toEqual([]);
          expect(phone.notifications.scheduled.get(first.id)).toEqual(first);
          return;
        }
        if (state === "guiding") {
          expect(phone.notifications.scheduled.size).toBe(1);
          expect(phone.notifications.scheduled.get(first.id)?.triggerAtMs).toBe(
            Date.parse("2026-08-09T08:39:00Z"),
          );
        } else {
          expect(phone.notifications.scheduled.size).toBe(0);
        }
        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({
          type: "snapshot.update",
          payload: { snapshot: { revision: session?.revision } },
        });
        expect(JSON.stringify(updates)).not.toContain("tok_after_takeover");
      } finally {
        reopened.navigation.dispose();
      }
    },
  );
});
