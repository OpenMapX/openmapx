import type { WebToNativeMessage } from "@openmapx/core/navigation";
import type { TripMessage, TripReply } from "@openmapx/navigation-session";
import { answerCommand, createTripCommandAnswerer } from "./answerCommand";
import type { SendOutcome } from "./bridgePort";

const message = (type: string, messageId: string) =>
  ({ type, messageId, channelNonce: "document-1", payload: {} }) as unknown as WebToNativeMessage;

/** Records what the page is sent, by type and by the command it answers. */
function page(outcome: (type: string) => SendOutcome = () => "sent") {
  const sent: unknown[] = [];
  return {
    sent,
    send: (type: string, payload: unknown, stamp?: { forMessageId?: string }) => {
      sent.push([type, payload, stamp?.forMessageId]);
      return outcome(type);
    },
  };
}

function trip() {
  const answers = new Map<string, unknown>();
  let revision = 0;
  const dispatch = jest.fn(async (): Promise<TripReply> => {
    revision += 1;
    return { type: "session.updated", payload: { sessionId: "trip", revision } };
  });
  return {
    dispatch,
    ports: {
      coordinator: { dispatch },
      repository: {
        lookupCommand: async (messageId: string) => answers.get(messageId) ?? null,
        rememberCommand: async (messageId: string, _sessionId: string | null, reply: unknown) => {
          answers.set(messageId, reply);
        },
      },
      now: () => 0,
    },
  };
}

it("answers a command that arrives again with the first answer, and does it once", async () => {
  const { dispatch, ports } = trip();
  const { sent, send } = page();
  const update = message("settings.update", "m1") as TripMessage;

  const answer = createTripCommandAnswerer({ ...ports, send });
  await answer(update);
  // Another process has only what was stored.
  await createTripCommandAnswerer({ ...ports, send })(update);

  const first = ["session.updated", { sessionId: "trip", revision: 1 }, "m1"];
  expect(sent).toEqual([first, first]);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("runs a command once that arrives again while it still runs, and answers both", async () => {
  const { dispatch, ports } = trip();
  const { sent, send } = page();
  const answer = createTripCommandAnswerer({ ...ports, send });
  const update = message("settings.update", "m1") as TripMessage;

  await Promise.all([answer(update), answer(update)]);

  const first = ["session.updated", { sessionId: "trip", revision: 1 }, "m1"];
  expect(sent).toEqual([first, first]);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it.each(["snapshot.request", "session.stop", "session.complete"])(
  "answers %s anew each time",
  async (type) => {
    const { dispatch, ports } = trip();
    const { send } = page();
    const answer = createTripCommandAnswerer({ ...ports, send });
    await answer(message(type, "m1") as TripMessage);
    await answer(message(type, "m1") as TripMessage);
    expect(dispatch).toHaveBeenCalledTimes(2);
  },
);

it("refuses instead of leaving the page waiting when an answer fails its schema", async () => {
  const { sent, send } = page((type) => (type === "native.error" ? "sent" : "invalid"));
  await answerCommand(
    message("location.request", "m1"),
    async () => ({ type: "location.result", payload: { requestId: "fix", status: "denied" } }),
    send,
  );
  expect(sent.at(-1)).toEqual(["native.error", { code: "internal-error" }, "m1"]);
});

it("refuses a command that nothing in this shell handles", async () => {
  const { sent, send } = page();
  await answerCommand(message("intake.list", "m1"), async () => null, send);
  expect(sent).toEqual([["native.error", { code: "unsupported-capability" }, "m1"]]);
});
