import type { TripProgressUpdate } from "@openmapx/core/navigation/api";
import { startTestDrive, stopTestDrive } from "../car/testDrive";
import { selectInstance } from "../instances/instances";
import { SessionRepository } from "../storage/SessionRepository";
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

/** A trip whose arrival is shared, on the phone: with a locked screen, from the car, on two servers. */

let foreground: ForegroundHarness | null = null;
let headless: HeadlessHarness | null = null;
afterEach(async () => {
  await stopTestDrive();
  if (headless) await headless.shutdown();
  else await foreground?.shutdown();
  foreground = null;
  headless = null;
});

const SHARING = { publishKey: "K".repeat(43), token: "T".repeat(43), ownerId: "me" };
const START = { action: "start", sharing: SHARING };
const PROGRESS_PATH = "/api/shares/trips/progress";

/** What the server hears about the trip, and from which address it is asked. */
function listen({ phone }: ForegroundHarness) {
  const heard: { url: string; update: TripProgressUpdate; credentials?: RequestCredentials }[] = [];
  phone.network.respond = async (url, init) => {
    if (!url.endsWith(PROGRESS_PATH)) throw new TypeError("Network request failed");
    heard.push({
      url,
      update: JSON.parse(String(init?.body)),
      ...(init?.credentials && { credentials: init.credentials }),
    });
    return Response.json({ ok: true });
  };
  return heard;
}

async function sharedTrip(options: Parameters<typeof startForegroundHarness>[0] = {}) {
  const app = await startForegroundHarness(options);
  foreground = app;
  const heard = listen(app);
  const { sessionId } = await app.start(groundStartPackage());
  await driveStraightRoute(app, 0, 2);
  const reply = await app.command("sharing.update", START, { sessionId });
  expect(reply?.type).toBe("session.updated");
  return { app, heard, sessionId };
}
const statuses = (heard: ReturnType<typeof listen>) =>
  heard.map(({ update }) => update.progress.status);

describe("a shared trip on the phone", () => {
  it("tells the page that it can share, and shows it nothing but the link", async () => {
    const { app } = await sharedTrip();
    expect(app.navigation.capabilities().tripSharing).toBe(true);
    await driveStraightRoute(app, 2, 25);
    const sent = JSON.stringify(app.sent);
    expect(sent).toContain(SHARING.token);
    expect(sent).not.toContain(SHARING.publishKey);
  });

  it("keeps the key in the stored trip alone, and no longer than the trip", async () => {
    const { app, sessionId, heard } = await sharedTrip();
    const { file } = app.phone.storage;
    const holding = async () => {
      const tables = await file.getAllAsync<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      );
      const rows = await Promise.all(
        tables.map(({ name }) => file.getAllAsync(`SELECT * FROM "${name}"`)),
      );
      return tables.flatMap(({ name }, i) =>
        JSON.stringify(rows[i]).includes(SHARING.publishKey) ? [name] : [],
      );
    };
    app.phone.network.respond = async () => {
      throw new TypeError(`failed for ${SHARING.publishKey}`);
    };
    await driveStraightRoute(app, 2, 25);
    expect(await holding()).toEqual(["active_navigation"]);
    await app.command("session.stop", {}, { sessionId });
    expect(await holding()).toEqual([]);
    expect(heard).toHaveLength(1);
  });

  it("goes on behind a locked screen, without an account", async () => {
    const { app } = await sharedTrip();
    headless = await app.relaunchHeadless();
    const heard = listen(app);
    const { phone } = headless;
    phone.clock.advance(20_000);
    await headless.deliver([rawFix(phone.clock, straightRoutePoint(4))]);
    expect(statuses(heard)).toEqual(["active"]);
    expect(heard[0]?.credentials).toBe("omit");
  });

  it("tells nothing more once it was stopped without a connection, also behind a locked screen", async () => {
    const { app, sessionId } = await sharedTrip();
    app.phone.network.respond = async () => {
      throw new TypeError("Network request failed");
    };
    const end = { action: "end", token: SHARING.token };
    const reply = await app.command("sharing.update", end, { sessionId });
    expect(reply?.type).toBe("session.updated");
    const heard = listen(app);
    await driveStraightRoute(app, 2, 25);
    headless = await app.relaunchHeadless();
    const { phone } = headless;
    phone.clock.advance(20_000);
    await headless.deliver([rawFix(phone.clock, straightRoutePoint(27))]);
    expect(heard).toEqual([]);
  });

  it("tells the server it was shared on that it is over", async () => {
    const phone = createFakePhone();
    const origin = "https://trip.example";
    await selectInstance(await phone.storage.open(), origin, phone.clock.now());
    const { app, heard, sessionId } = await sharedTrip({
      phone,
      webOrigin: origin,
      apiOrigin: origin,
    });
    expect(await app.navigation.coordinator.stopNatively(sessionId)).toBe(true);
    app.navigation.dispose();
    await app.navigation.coordinator.settleRemoteWork();
    expect(statuses(heard)).toEqual(["active", "ended"]);
    expect(heard.at(-1)?.url).toBe(`${origin}${PROGRESS_PATH}`);
  });

  it("is no longer shared once the car drives it by itself", async () => {
    const { app, heard, sessionId } = await sharedTrip();
    const { coordinator } = app.navigation;
    const repository = new SessionRepository(app.phone.storage.file, "https://openmapx.com");
    jest.spyOn(Date, "now").mockImplementation(app.phone.clock.now);
    await startTestDrive(async () => coordinator, repository);
    await driveStraightRoute(app, 40, 80);
    expect(statuses(heard)).toEqual(["active", "ended"]);
    const again = await app.command("sharing.update", START, { sessionId });
    expect(again).toMatchObject({ type: "native.error", payload: { code: "invalid-state" } });
    jest.restoreAllMocks();
  });
});
