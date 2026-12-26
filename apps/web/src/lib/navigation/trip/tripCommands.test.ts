import { describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import type { BridgeClient } from "../../mobile/bridgeClient";
import { BridgeError, NativeCommandError } from "../../mobile/bridgeClient";
import { CommandError, TripCommands } from "./tripCommands";

interface Call {
  type: string;
  payload: unknown;
  options: { sessionId?: string; revision?: number; timeoutMs?: number };
}

/**
 * A client that answers whatever the test queues, recording every request. Each
 * answer may be a message, an error to throw, or a deferred handle the test
 * settles by hand — the last is how ordering is observed.
 */
function fakeClient() {
  const calls: Call[] = [];
  const answers = new Map<string, () => Promise<unknown>>();

  const reply = (type: string, payload: unknown = {}) => ({ type, payload });

  const client = {
    request: (type: string, payload: unknown, options: Call["options"] = {}) => {
      calls.push({ type, payload, options });
      const answer = answers.get(type);
      if (answer) return answer() as Promise<never>;
      return Promise.resolve(reply(replyTypeFor(type), { sessionId: "s1", revision: 1 }) as never);
    },
  } as unknown as BridgeClient;

  return { client, calls, answers, reply };
}

function replyTypeFor(type: string): string {
  switch (type) {
    case "session.prepare":
      return "session.prepared";
    case "session.start":
      return "session.started";
    case "session.replace":
      return "session.replaced";
    case "session.stop":
    case "session.complete":
      return "session.stopped";
    case "snapshot.request":
      return "snapshot.update";
    default:
      return "session.updated";
  }
}

const acknowledged =
  (sessionId: string | null = "s1", revision: number | null = 4) =>
  () => ({
    sessionId,
    revision,
  });

function deferred<T>() {
  let settle!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

describe("TripCommands start", () => {
  it("starts the trip that it prepared", async () => {
    const { client, calls, answers, reply } = fakeClient();
    answers.set("session.prepare", async () =>
      reply("session.prepared", { sessionId: "new", revision: 1 }),
    );
    const prepared = vi.fn(async () => {
      expect(calls.map((call) => call.type)).toEqual(["session.prepare"]);
    });
    const start = new TripCommands(client, acknowledged("shown")).start({ any: 1 }, { prepared });

    await expect(start).resolves.toBe("new");
    expect(prepared).toHaveBeenCalledOnce();
    expect(calls.map((call) => [call.type, call.options.sessionId])).toEqual([
      ["session.prepare", undefined],
      ["session.start", "new"],
    ]);
  });

  it("prepares nothing that was given up before its turn", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("settings.update", () => slow.promise);
    let wanted = true;
    const commands = new TripCommands(client, acknowledged(null, null));
    const settings = commands.updateSettings({ voiceEnabled: false });
    const start = commands.start({}, { wanted: () => wanted });
    wanted = false;
    slow.settle(reply("session.updated"));

    await settings;
    await expect(start).rejects.toMatchObject({ code: "aborted" });
    expect(calls.map(({ type }) => type)).toEqual(["settings.update"]);
  });

  it("reconciles a timed-out start without holding the caller on the snapshot", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const snapshot = deferred<unknown>();
    answers.set("session.start", async () => {
      throw new BridgeError("timeout");
    });
    answers.set("snapshot.request", () => snapshot.promise);
    const commands = new TripCommands(client, acknowledged());

    await expect(commands.start({})).rejects.toMatchObject({ code: "timeout" });
    expect(calls.map((call) => call.type)).toEqual([
      "session.prepare",
      "session.start",
      "snapshot.request",
    ]);
    snapshot.settle(reply("snapshot.update"));
  });
});

describe("TripCommands failure classification", () => {
  it.each([
    { label: "incompatible", from: "incompatible", to: "incompatible" },
    { label: "a timeout", from: "timeout", to: "timeout" },
    { label: "a lost transport", from: "no-transport", to: "unavailable" },
    { label: "a channel reset", from: "channel-reset", to: "unavailable" },
  ])("maps $label", async ({ from, to }) => {
    const { client, answers } = fakeClient();
    answers.set("session.prepare", async () => {
      throw new BridgeError(from as never);
    });

    // "Try again" and "this shell will never do it" need different UI.
    const code = await new TripCommands(client, acknowledged()).start({}).then(
      () => "resolved",
      (error: CommandError) => error.code,
    );

    expect(code).toBe(to);
  });
});

describe("TripCommands refusals", () => {
  function refusing(type: string, code: string) {
    const { client, answers } = fakeClient();
    answers.set(type, async () => {
      throw new NativeCommandError(code);
    });
    return new TripCommands(client, acknowledged());
  }

  it("rejects End when the shell refuses, keeping the shell's reason", async () => {
    const failure = await refusing("session.stop", "internal-error")
      .stop()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CommandError);
    expect(failure).toMatchObject({ code: "rejected", nativeCode: "internal-error" });
  });

  it.each(["transit.action", "transit.walk-route"])(
    "rejects %s when the shell refuses",
    async (type) => {
      const commands = refusing(type, "invalid-state");
      const action =
        type === "transit.action"
          ? commands.transitAction({
              actionId: "a1",
              itineraryFingerprint: "f",
              expectedPhase: "riding",
              type: "alight",
              legIndex: 1,
            })
          : commands.repairTransitWalk("f", 0, {});

      await expect(action).rejects.toMatchObject({ code: "rejected", nativeCode: "invalid-state" });
    },
  );

  it("reports a denied permission at start as such", async () => {
    const { client, answers } = fakeClient();
    answers.set("session.start", async () => {
      throw new NativeCommandError("permission-denied");
    });

    await expect(new TripCommands(client, acknowledged()).start({})).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("treats no session as done for End and for a settings change", async () => {
    await expect(refusing("session.stop", "no-session").stop()).resolves.toBeUndefined();
    await expect(
      refusing("settings.update", "no-session").updateSettings({ voiceEnabled: false }),
    ).resolves.toBeUndefined();
  });

  it("rejects a settings change the shell refuses for another reason", async () => {
    await expect(
      refusing("settings.update", "revision-conflict").updateSettings({ voiceEnabled: false }),
    ).rejects.toMatchObject({ nativeCode: "revision-conflict" });
  });
});

describe("TripCommands road route replacement", () => {
  const conflict = async () => {
    throw new NativeCommandError("revision-conflict");
  };

  it("sends the route again on the state a position moved the session to", async () => {
    const { client, calls, answers, reply } = fakeClient();
    let revision = 4;
    answers.set("session.replace", conflict);
    answers.set("snapshot.request", async () => {
      revision = 5;
      answers.set("session.replace", async () =>
        reply("session.replaced", { sessionId: "s1", revision: 6 }),
      );
      return reply("snapshot.update");
    });
    const commands = new TripCommands(client, () => ({ sessionId: "s1", revision }));

    await commands.replaceRoute({ any: 1 }, () => true);
    expect(calls.map((call) => [call.type, call.options.revision])).toEqual([
      ["session.replace", 4],
      ["snapshot.request", undefined],
      ["session.replace", 5],
    ]);
  });

  it("gives up after three conflicts, and at once on any other refusal", async () => {
    const { client, calls, answers } = fakeClient();
    const sent = () => calls.filter((call) => call.type === "session.replace").length;
    const commands = new TripCommands(client, acknowledged());

    answers.set("session.replace", conflict);
    await expect(commands.replaceRoute({}, () => true)).rejects.toMatchObject({
      nativeCode: "revision-conflict",
    });
    expect(sent()).toBe(3);

    answers.set("session.replace", async () => {
      throw new BridgeError("timeout");
    });
    await expect(commands.replaceRoute({}, () => true)).rejects.toMatchObject({ code: "timeout" });
    expect(sent()).toBe(4);
    expect(nth(calls, calls.length - 1).type).toBe("snapshot.request");
  });

  it("sends nothing once the change is no longer wanted", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("settings.update", () => slow.promise);
    let wanted = true;
    const commands = new TripCommands(client, acknowledged());
    const settings = commands.updateSettings({ voiceEnabled: false });
    const replacing = commands.replaceRoute({}, () => wanted);
    wanted = false;
    slow.settle(reply("session.updated"));

    await settings;
    await expect(replacing).rejects.toBeInstanceOf(CommandError);
    expect(calls.map((call) => call.type)).toEqual(["settings.update"]);
  });
});

describe("TripCommands serialization", () => {
  it("runs mutations one at a time", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("session.prepare", () => slow.promise);

    const commands = new TripCommands(client, acknowledged());
    const starting = commands.start({});
    const stopping = commands.stop();
    // The queue is a promise chain, so the first task runs a microtask later.
    await Promise.resolve();

    // Two sessions racing means one nobody is watching still holds a location
    // subscription.
    expect(calls.map((call) => call.type)).toEqual(["session.prepare"]);
    slow.settle(reply("session.prepared", { sessionId: "s1", revision: 1 }));
    await starting;
    await stopping;
    expect(calls.map((call) => call.type)).toEqual([
      "session.prepare",
      "session.start",
      "session.stop",
    ]);
  });

  it("sends a settings change made during a start once the session exists", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("session.prepare", () => slow.promise);

    // Before the first snapshot the page knows no session to stamp.
    const commands = new TripCommands(client, acknowledged(null, null));
    const starting = commands.start({});
    const settings = commands.updateSettings({ keepScreenOn: false });
    await Promise.resolve();
    slow.settle(reply("session.prepared", { sessionId: "s1", revision: 1 }));
    await starting;
    await settings;

    expect(calls.map((call) => call.type)).toEqual([
      "session.prepare",
      "session.start",
      "settings.update",
    ]);
    expect(nth(calls, 2).options.sessionId).toBeUndefined();
  });

  it("does not strand later mutations behind a failed one", async () => {
    const { client, calls, answers } = fakeClient();
    answers.set("session.prepare", async () => {
      throw new BridgeError("timeout");
    });

    const commands = new TripCommands(client, acknowledged());
    const failing = commands.start({});
    const settings = commands.updateSettings({ voiceEnabled: false });

    await expect(failing).rejects.toBeInstanceOf(CommandError);
    await settings;
    expect(calls.map((call) => call.type)).toContain("settings.update");
  });

  it("lets a snapshot request overtake a slow mutation", async () => {
    const { client, calls, answers } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("session.prepare", () => slow.promise);

    const commands = new TripCommands(client, acknowledged());
    void commands.start({}).catch(() => undefined);
    await commands.requestSnapshot();

    // A page that does not know where it stands is exactly the page that most
    // needs to ask.
    expect(calls.map((call) => call.type)).toContain("snapshot.request");
    slow.fail(new BridgeError("timeout"));
  });
});

describe("TripCommands revision stamping", () => {
  it("replaces the trip in the state that is shown", async () => {
    const { client, calls } = fakeClient();

    await new TripCommands(client, acknowledged("s7", 12)).replace({}, "it-1");

    expect(nth(calls, 0)).toMatchObject({
      payload: { expectedItineraryFingerprint: "it-1" },
      options: { sessionId: "s7", revision: 12 },
    });
  });

  it("ends the trip that was shown when End was pressed, not the one after it", async () => {
    const { client, calls, answers, reply } = fakeClient();
    const slow = deferred<unknown>();
    answers.set("settings.update", () => slow.promise);
    let shown = "first";
    const commands = new TripCommands(client, () => ({ sessionId: shown, revision: 3 }));
    const settings = commands.updateSettings({ voiceEnabled: false });
    const stop = commands.stop();
    shown = "second";
    slow.settle(reply("session.updated"));

    await Promise.all([settings, stop]);
    expect(nth(calls, 1)).toMatchObject({ type: "session.stop", options: { sessionId: "first" } });
  });

  it("tells a setting to whichever trip there is", async () => {
    const { client, calls } = fakeClient();

    await new TripCommands(client, acknowledged("s7", 12)).updateSettings({ voiceEnabled: true });

    expect(nth(calls, 0).options.sessionId).toBeUndefined();
  });

  it("sends arrival as its own command", async () => {
    const { client, calls } = fakeClient();

    await new TripCommands(client, acknowledged()).stop(true);

    expect(nth(calls, 0).type).toBe("session.complete");
  });
});
