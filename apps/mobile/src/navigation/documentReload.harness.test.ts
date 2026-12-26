import { MOBILE_PROTOCOL_MAX, MOBILE_PROTOCOL_MIN } from "@openmapx/core/navigation";
import type { SystemAuthResult } from "../auth/SystemAuthSession";
import { ChannelRegistry } from "../bridge/channel";
import { NativeBridge, type ShellDescription } from "../bridge/nativeBridge";
import { selectInstance } from "../instances/instances";
import type { ForegroundFixResult } from "../location/ForegroundLocationService";
import { createAuxiliaryCommandHandler } from "../shell/auxiliaryCommands";
import { SessionRepository } from "../storage/SessionRepository";
import {
  type ForegroundHarness,
  groundStartPackage,
  rawFix,
  startForegroundHarness,
  straightRoutePoint,
} from "./testing/foregroundHarness";

/**
 * A reply belongs to the document whose command it answers. A sign-in in the
 * system browser or a location prompt can outlast that document, and a reload
 * in the meantime must not hand the code, the verifier or the position to the
 * page that replaced it.
 *
 * The shipped foreground composition runs behind the real bridge here, so what
 * a document receives is what the bridge actually injects into it.
 */

const WEB_ORIGIN = "https://openmapx.com";

const SHELL: ShellDescription = {
  shellVersion: "1.0.0",
  shellBuild: "1",
  platform: "ios",
  capabilities: {
    groundNavigation: true,
    transitNavigation: true,
    backgroundLocation: true,
    localNotifications: true,
    speech: true,
  },
  permission: "background",
  locationDriver: "expo",
  activeSession: null,
};

interface Delivered {
  type: string;
  channelNonce: string;
  payload: Record<string, unknown>;
}

/** Undoes the outbound script's base64 literal to read the message a page received. */
function decode(script: string): Delivered {
  const encoded = script.match(/atob\("([A-Za-z0-9+/=]*)"\)/)?.[1];
  if (!encoded) throw new Error("not an outbound bridge script");
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Delivered;
}

/** A platform call that waits until the test answers it. */
function held<T>() {
  let answer: (value: T) => void = () => {};
  let asked = false;
  return {
    call: () => {
      asked = true;
      return new Promise<T>((resolve) => {
        answer = resolve;
      });
    },
    asked: () => asked,
    answer: (value: T) => answer(value),
  };
}

let harness: ForegroundHarness;
afterEach(async () => {
  await harness?.shutdown();
});

async function composeBehindBridge(
  auxiliary: Parameters<typeof createAuxiliaryCommandHandler>[0] = {
    locate: async () => ({ status: "unavailable" }),
    openSettings: async () => "unavailable",
    signIn: async () => ({ status: "unsupported" }),
  },
  webOrigin = WEB_ORIGIN,
  phoneInput?: ForegroundHarness["phone"],
) {
  let seed = phoneInput ? 42 : 0;
  const registry = new ChannelRegistry((byteLength) => {
    seed += 1;
    return new Uint8Array(byteLength).fill(seed);
  });
  const delivered: Delivered[] = [];
  let counter = 0;
  let bridge: NativeBridge | undefined;
  harness = await startForegroundHarness({
    ...(phoneInput ? { phone: phoneInput } : {}),
    webOrigin,
    apiOrigin: webOrigin,
    auxiliary: createAuxiliaryCommandHandler(auxiliary),
    send: (type, payload, stamp) => bridge?.send(type, payload, stamp) ?? "dropped",
  });
  const { navigation, phone } = harness;
  const live = new NativeBridge({
    webOrigin,
    registry,
    now: phone.clock.now,
    nextMessageId: () => {
      counter += 1;
      return `native-${counter}`;
    },
    inject: (script) => delivered.push(decode(script)),
    dispatch: (message) => navigation.dispatch(message),
    describeShell: async () => ({ ...SHELL, activeSession: await navigation.activeSession() }),
  });
  bridge = live;

  const post = (nonce: string, type: string, messageId: string, payload: unknown, extra = {}) =>
    live.receive({
      url: `${webOrigin}/`,
      data: JSON.stringify({
        protocolVersion: MOBILE_PROTOCOL_MAX,
        type,
        messageId,
        channelNonce: nonce,
        sentAtMs: phone.clock.now(),
        payload,
        ...extra,
      }),
    });

  /** A top-level load: a new document with its own nonce, handshaken. */
  const load = async (): Promise<string> => {
    const { nonce } = registry.beginDocumentLoad(phone.clock.now());
    live.discardQueue();
    await post(nonce, "web.hello", "hello", {
      webBuildId: "web-build-1",
      minProtocolVersion: MOBILE_PROTOCOL_MIN,
      maxProtocolVersion: MOBILE_PROTOCOL_MAX,
    });
    return nonce;
  };

  /** What one document received, apart from its handshake reply. */
  const receivedBy = (nonce: string) =>
    delivered.filter((m) => m.channelNonce === nonce && m.type !== "native.hello");

  return { post, load, receivedBy, delivered };
}

/** Lets the work a command started reach its first real wait. */
async function turns(count = 5): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((r) => setImmediate(r));
}

describe("a reload while a sign-in is open", () => {
  const completed: SystemAuthResult = {
    status: "ok",
    callbackCode: "c".repeat(43),
    state: "s".repeat(22),
    codeVerifier: "v".repeat(43),
  };

  it("never hands the sign-in result to the next document", async () => {
    const signIn = held<SystemAuthResult>();
    const page = await composeBehindBridge({
      locate: async () => ({ status: "unavailable" }),
      openSettings: async () => "unavailable",
      signIn: signIn.call,
    });
    const first = await page.load();

    const answered = page.post(first, "auth.open", "auth-1", {
      requestId: "sign-in-1",
      purpose: "sign-in",
    });
    await turns();
    expect(signIn.asked()).toBe(true);
    const second = await page.load();
    signIn.answer(completed);
    await answered;

    // The reply was built for the first document and refused at the bridge.
    expect(harness.sent).toContainEqual(
      expect.objectContaining({ type: "auth.result", channelNonce: first }),
    );
    expect(page.receivedBy(second)).toEqual([]);
    expect(page.receivedBy(first)).toEqual([]);
  });

  it("delivers the result to the document that is still open", async () => {
    const signIn = held<SystemAuthResult>();
    const page = await composeBehindBridge({
      locate: async () => ({ status: "unavailable" }),
      openSettings: async () => "unavailable",
      signIn: signIn.call,
    });
    const document = await page.load();

    const answered = page.post(document, "auth.open", "auth-1", {
      requestId: "sign-in-1",
      purpose: "sign-in",
    });
    await turns();
    signIn.answer(completed);
    await answered;

    expect(page.receivedBy(document)).toEqual([
      expect.objectContaining({
        type: "auth.result",
        payload: expect.objectContaining({
          requestId: "sign-in-1",
          status: "ok",
          codeVerifier: completed.status === "ok" ? completed.codeVerifier : "",
          forMessageId: "auth-1",
        }),
      }),
    ]);
  });
});

describe("a reload while a location fix is pending", () => {
  const fix: ForegroundFixResult = {
    status: "ok",
    fix: {
      coords: [13.4, 52.5],
      accuracy: 5,
      timestampMs: 1_700_000_100_000,
    } as Extract<ForegroundFixResult, { status: "ok" }>["fix"],
  };
  const request = { requestId: "fix-1", accuracy: "precise", timeoutMs: 30_000, maxAgeMs: 0 };

  it("never hands the position to the next document", async () => {
    const locate = held<ForegroundFixResult>();
    const page = await composeBehindBridge({
      locate: locate.call,
      openSettings: async () => "unavailable",
      signIn: async () => ({ status: "unsupported" }),
    });
    const first = await page.load();

    const answered = page.post(first, "location.request", "loc-1", request);
    await turns();
    expect(locate.asked()).toBe(true);
    const second = await page.load();
    locate.answer(fix);
    await answered;

    expect(harness.sent).toContainEqual(
      expect.objectContaining({ type: "location.result", channelNonce: first }),
    );
    expect(page.receivedBy(second)).toEqual([]);
  });

  it("delivers the position to the document that is still open", async () => {
    const locate = held<ForegroundFixResult>();
    const page = await composeBehindBridge({
      locate: locate.call,
      openSettings: async () => "unavailable",
      signIn: async () => ({ status: "unsupported" }),
    });
    const document = await page.load();

    const answered = page.post(document, "location.request", "loc-1", request);
    await turns();
    locate.answer(fix);
    await answered;

    expect(page.receivedBy(document)).toEqual([
      expect.objectContaining({
        type: "location.result",
        payload: expect.objectContaining({
          requestId: "fix-1",
          status: "ok",
          forMessageId: "loc-1",
        }),
      }),
    ]);
  });
});

it("rejects a buffered fix from the previous server before this trip's first fix", async () => {
  const a = await composeBehindBridge();
  await a.load();
  const trip = await harness.start(groundStartPackage());
  const { phone } = harness;
  const old = rawFix(phone.clock, [13.4, 52.5]);
  await harness.navigation.coordinator.stopNatively(trip.sessionId);
  harness.navigation.dispose();
  phone.clock.advance(1000);
  const other = "https://second.test";
  await selectInstance(phone.storage.file, other, phone.clock.now());
  const b = await composeBehindBridge(undefined, other, phone);
  const nonce = await b.load();
  await harness.start(groundStartPackage());
  await harness.deliver([old]);
  expect((await harness.session())?.lastAcceptedFix).toBeFalsy();
  await b.post(nonce, "snapshot.request", "snapshot-1", {});
  expect(JSON.stringify(b.receivedBy(nonce))).not.toContain("[13.4,52.5]");
  await harness.deliver([rawFix(phone.clock, straightRoutePoint(1))]);
  expect((await harness.session())?.lastAcceptedFix?.timestampMs).toBe(phone.clock.now());
});

describe("a remembered answer", () => {
  it("executes a stop even when another server already used its message ID", async () => {
    const a = await composeBehindBridge();
    await selectInstance(harness.phone.storage.file, WEB_ORIGIN, harness.phone.clock.now());
    const first = await a.load();
    const tripA = await harness.start(groundStartPackage());
    await a.post(first, "session.stop", "stop-1", {}, tripA);
    await harness.settle();
    expect(await harness.session()).toBeNull();
    expect(harness.phone.location.running).toBe(false);
    harness.navigation.dispose();

    const other = "https://second.test";
    expect(await selectInstance(harness.phone.storage.file, other, harness.phone.clock.now())).toBe(
      "selected",
    );
    const b = await composeBehindBridge(undefined, other, harness.phone);
    const second = await b.load();
    expect(second).not.toBe(first);
    await b.post(second, "session.stop", "foreign-stop", {}, tripA);
    expect(b.receivedBy(second)).toContainEqual(
      expect.objectContaining({
        type: "native.error",
        payload: expect.objectContaining({ code: "no-session", forMessageId: "foreign-stop" }),
      }),
    );
    const tripB = await harness.start(groundStartPackage());
    expect(tripB.sessionId).not.toBe(tripA.sessionId);
    await b.post(second, "session.stop", "stop-1", {}, tripB);
    await harness.settle();
    expect(b.receivedBy(second).find((m) => m.payload.forMessageId === "stop-1")).toMatchObject({
      type: "session.stopped",
      payload: { sessionId: tripB.sessionId },
    });
    expect(await harness.session()).toBeNull();
    expect(harness.phone.location.running).toBe(false);
  });

  it("reaches the page that asks again after a reload, without starting the trip twice", async () => {
    const page = await composeBehindBridge();
    const first = await page.load();
    const prepare = { startPackage: groundStartPackage() };
    await page.post(first, "session.prepare", "prepare-1", prepare);
    const trip = page.receivedBy(first)[0]?.payload as { sessionId: string; revision: number };

    // The page reloads while the driver reads the location disclosure.
    const disclosure = held<"accept">();
    harness.phone.location.permission = "not-determined";
    harness.phone.permissionScreens.showDisclosure = disclosure.call;
    const starting = page.post(first, "session.start", "start-1", {}, trip);
    await turns();
    expect(disclosure.asked()).toBe(true);
    const second = await page.load();
    harness.phone.location.permission = "background";
    disclosure.answer("accept");
    await starting;
    await harness.settle();
    const answers = () =>
      page.receivedBy(second).filter((m) => m.payload.forMessageId !== undefined);
    expect(answers()).toEqual([]);

    await page.post(second, "session.prepare", "prepare-1", prepare);
    await page.post(second, "session.start", "start-1", {}, trip);
    expect(answers()).toEqual([
      expect.objectContaining({
        type: "session.prepared",
        payload: { ...trip, forMessageId: "prepare-1" },
      }),
      expect.objectContaining({
        type: "session.started",
        payload: expect.objectContaining({
          sessionId: trip.sessionId,
          forMessageId: "start-1",
        }),
      }),
    ]);
    expect((await harness.session())?.sessionId).toBe(trip.sessionId);
    expect(harness.phone.location.calls).toEqual(["start"]);
  });

  it("goes to the page that repeats a start before the user has decided on it", async () => {
    const page = await composeBehindBridge();
    const first = await page.load();
    await page.post(first, "session.prepare", "prepare-1", { startPackage: groundStartPackage() });
    const { sessionId } = page.receivedBy(first)[0]?.payload as { sessionId: string };
    const disclosure = held<"accept">();
    harness.phone.location.permission = "not-determined";
    harness.phone.permissionScreens.showDisclosure = disclosure.call;
    const starting = page.post(first, "session.start", "start-1", {}, { sessionId });
    await turns();
    expect(disclosure.asked()).toBe(true);

    const second = await page.load();
    const repeated = page.post(second, "session.start", "start-1", {}, { sessionId });
    await turns();
    harness.phone.location.permission = "background";
    disclosure.answer("accept");
    await Promise.all([starting, repeated]);
    await harness.settle();

    expect(page.receivedBy(second).filter((m) => m.payload.forMessageId === "start-1")).toEqual([
      expect.objectContaining({
        type: "session.started",
        payload: expect.objectContaining({ sessionId }),
      }),
    ]);
    expect((await harness.session())?.status).toBe("active");
    expect(harness.phone.location.calls).toEqual(["start"]);
  });
});

it("remembers no position with the answers it keeps", async () => {
  harness = await startForegroundHarness();
  const { sessionId } = await harness.start(groundStartPackage());
  await harness.deliver([rawFix(harness.phone.clock, straightRoutePoint(3))]);
  await harness.command("settings.update", { voiceEnabled: false }, { sessionId });
  await harness.replace(groundStartPackage());
  await harness.command("snapshot.request");

  const kept = await harness.phone.storage.file.getAllAsync<{ response_json: string }>(
    "SELECT response_json FROM processed_commands",
  );
  expect(kept.map((row) => JSON.parse(row.response_json).type).sort()).toEqual([
    "session.prepared",
    "session.replaced",
    "session.started",
    "session.updated",
  ]);
  expect(JSON.stringify(kept)).not.toMatch(/50\.11|8\.68|geometry|coords|instruction/);
});

it("keeps a foreign trip out of hello, snapshots, recovery and session commands", async () => {
  const a = await composeBehindBridge();
  await a.load();
  const trip = await harness.start(groundStartPackage());
  const { phone } = harness;
  harness.navigation.dispose();
  const b = await composeBehindBridge(undefined, "https://second.test", phone);
  const nonce = await b.load();
  expect(b.delivered[0]).toMatchObject({ type: "native.hello", payload: { activeSession: null } });
  await harness.navigation.recovery.reconcile("active");
  await b.post(nonce, "snapshot.request", "snapshot-1", {});
  await b.post(nonce, "session.stop", "stop-1", {}, trip);
  await b.post(nonce, "session.prepare", "prepare-1", { startPackage: groundStartPackage() });
  await harness.settle();
  const reply = (id: string) => b.receivedBy(nonce).find((m) => m.payload.forMessageId === id);
  expect(reply("snapshot-1")).toMatchObject({ type: "snapshot.update", payload: { snapshot: {} } });
  expect(reply("snapshot-1")?.payload.snapshot).toEqual({});
  expect(reply("stop-1")).toMatchObject({ type: "native.error", payload: { code: "no-session" } });
  expect(reply("prepare-1")).toMatchObject({
    type: "native.error",
    payload: { code: "session-active" },
  });
  expect(phone.location.running).toBe(true);
  const owner = new SessionRepository(phone.storage.file, WEB_ORIGIN);
  expect((await owner.loadActive(phone.clock.now()))?.sessionId).toBe(trip.sessionId);
});

it("ends only the trip the car showed, and tells whichever page is open", async () => {
  const page = await composeBehindBridge();
  await page.load();
  const trip = await harness.start(groundStartPackage());
  const second = await page.load();
  const { coordinator } = harness.navigation;

  await coordinator.stopNatively("the-trip-before");
  expect((await harness.session())?.sessionId).toBe(trip.sessionId);

  await coordinator.stopNatively(trip.sessionId);
  await harness.settle();
  expect(await harness.session()).toBeNull();
  expect(page.receivedBy(second)).toContainEqual(
    expect.objectContaining({ type: "session.stopped" }),
  );
});

it("keeps a trip that has not started from every page", async () => {
  const page = await composeBehindBridge();
  const first = await page.load();
  await page.post(first, "session.prepare", "prepare-1", { startPackage: groundStartPackage() });

  const second = await page.load();
  await page.post(second, "snapshot.request", "snapshot-1", {});
  await harness.navigation.recovery.reconcile("active");
  await harness.settle();

  expect(page.delivered.at(-2)).toMatchObject({
    type: "native.hello",
    channelNonce: second,
    payload: { activeSession: null },
  });
  expect(page.receivedBy(second)).toEqual([
    expect.objectContaining({
      type: "snapshot.update",
      payload: { snapshot: {}, forMessageId: "snapshot-1" },
    }),
  ]);
  expect(harness.phone.location.running).toBe(false);
});
