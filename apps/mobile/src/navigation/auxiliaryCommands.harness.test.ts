import type { WebToNativeMessage } from "@openmapx/core/navigation";
import type { BridgeReply } from "../bridge/bridgePort";
import { withPermissionPrompt } from "../permissions/permissionPromptLock";
import {
  createFakePhone,
  type ForegroundHarness,
  groundStartPackage,
  rawFix,
  startForegroundHarness,
  straightRoutePoint,
} from "./testing/foregroundHarness";

/**
 * A one-shot request can wait on the user: a location prompt, a settings page
 * or a sign-in in the system browser. None of it is about the trip, so none of
 * it may hold up the location batches that keep guidance moving.
 */

let harness: ForegroundHarness;
afterEach(async () => {
  await harness?.shutdown();
});

/** An auxiliary handler whose answer waits until the test releases it. */
function heldAuxiliary() {
  const asked: WebToNativeMessage["type"][] = [];
  let release: () => void = () => {};
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler = async (command: WebToNativeMessage): Promise<BridgeReply | null> => {
    asked.push(command.type);
    await answered;
    return {
      type: "location.result",
      payload: { requestId: "fix-1", status: "denied" },
    };
  };
  return { handler, asked, release: () => release() };
}

describe("one-shot requests during a trip", () => {
  it("does not hold a location batch behind a pending permission prompt", async () => {
    const prompt = heldAuxiliary();
    harness = await startForegroundHarness({ auxiliary: prompt.handler });
    await harness.start(groundStartPackage());
    const before = (await harness.session())?.revision ?? 0;

    const reply = harness.command("location.request", {
      requestId: "fix-1",
      accuracy: "precise",
      timeoutMs: 30_000,
      maxAgeMs: 10_000,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(prompt.asked).toEqual(["location.request"]);

    harness.phone.clock.advance(1_000);
    expect(await harness.deliver([rawFix(harness.phone.clock, straightRoutePoint(1))])).toBe(true);

    const session = await harness.session();
    expect(session?.revision).toBeGreaterThan(before);
    expect(session?.lastAcceptedFix).not.toBeNull();

    prompt.release();
    expect(await reply).toMatchObject({
      type: "location.result",
      payload: { requestId: "fix-1", status: "denied" },
    });
  });

  it("refuses a one-shot request the shell cannot answer", async () => {
    harness = await startForegroundHarness();

    const reply = await harness.command("settings.open", { target: "application" });

    expect(reply).toMatchObject({
      type: "native.error",
      payload: { code: "unsupported-capability" },
    });
  });
});

describe("permission prompts during a start", () => {
  it.each(["location", "notification"])(
    "keeps foreground guidance after the Android %s prompt returns",
    async (prompt) => {
      const phone = createFakePhone({ os: "android" });
      phone.location.permission = "foreground";
      phone.permissionScreens.disclosure = "foreground-only";
      phone.notifications.granted = false;
      const transitions: Promise<string>[] = [];
      const showPrompt = () => {
        // AppState changes while session.start still owns the navigation queue.
        phone.app.setVisible(false);
        transitions.push(harness.navigation.recovery.reconcile("background"));
        phone.app.setVisible(true);
        transitions.push(harness.navigation.recovery.reconcile("active"));
      };
      if (prompt === "location") {
        phone.location.requestForegroundPermission = async () => {
          showPrompt();
          return "foreground";
        };
      } else {
        phone.notifications.request = async () => {
          showPrompt();
          return true;
        };
      }

      harness = await startForegroundHarness({ phone });
      await harness.start(groundStartPackage());
      expect(await Promise.all(transitions)).toEqual(["session-started", "session-started"]);
      expect(phone.location.calls).toEqual(["start"]);

      await harness.setVisible(false);
      expect(phone.location.running).toBe(false);
      expect(harness.recoveryEvents.at(-1)).toBe("resume-required");
    },
  );

  it("keeps any other permission prompt waiting until the start flow is answered", async () => {
    harness = await startForegroundHarness();
    harness.phone.location.permission = "not-determined";
    let answerDisclosure: (answer: "dismiss") => void = () => {};
    harness.phone.permissionScreens.showDisclosure = () =>
      new Promise((resolve) => {
        answerDisclosure = resolve;
      });
    const order: string[] = [];
    expect(harness.navigation.isAskingToStart()).toBe(false);

    const starting = harness
      .command("session.prepare", { startPackage: groundStartPackage() })
      .then((prepared) => {
        const { sessionId } = prepared?.payload as { sessionId: string };
        return harness.command("session.start", {}, { sessionId });
      });
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const other = withPermissionPrompt(async () => {
      order.push("other prompt");
    });
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    expect(harness.navigation.isAskingToStart()).toBe(true);

    order.push("disclosure answered");
    answerDisclosure("dismiss");
    await starting;
    await other;
    expect(order).toEqual(["disclosure answered", "other prompt"]);
    expect(harness.navigation.isAskingToStart()).toBe(false);
  });
});
