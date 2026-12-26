import type { WebToNativeMessage } from "@openmapx/core/navigation";
import type { NavigationCoordinator, TripMessage, TripReply } from "@openmapx/navigation-session";
import type { SessionRepository } from "../storage/SessionRepository";
import { type BridgePort, type BridgeReply, sendReply } from "./bridgePort";

/**
 * Answers one of the page's one-shot requests, a location fix, opening OS
 * settings and a system-browser sign-in, or declines the command with null.
 */
export type AuxiliaryCommandHandler = (command: WebToNativeMessage) => Promise<BridgeReply | null>;

/**
 * Answers a command that is not about the trip. It can wait on the user for as
 * long as a prompt or a browser is open, so it is answered beside the
 * navigation queue, never inside it. One that nothing in this shell handles is
 * refused.
 */
export async function answerCommand(
  message: WebToNativeMessage,
  handle: AuxiliaryCommandHandler,
  send: BridgePort["send"],
): Promise<void> {
  const reply = await handle(message);
  sendReply(
    send,
    reply ?? { type: "native.error", payload: { code: "unsupported-capability" } },
    message,
  );
}

/** A snapshot is always the present one, and a trip's acknowledgement answers its stop again. */
const ANSWERED_ANEW: ReadonlySet<TripMessage["type"]> = new Set([
  "snapshot.request",
  "session.stop",
  "session.complete",
]);

interface TripCommandPorts {
  coordinator: Pick<NavigationCoordinator, "dispatch">;
  repository: Pick<SessionRepository, "lookupCommand" | "rememberCommand">;
  now(): number;
  send: BridgePort["send"];
}

/**
 * Answers the commands about the trip. One that arrives again, even in another
 * process, gets the answer of the first time instead of running twice, and one
 * that arrives while the first still runs waits for the same answer.
 */
export function createTripCommandAnswerer({
  coordinator,
  repository,
  now,
  send,
}: TripCommandPorts): (message: TripMessage) => Promise<void> {
  const running = new Map<string, Promise<TripReply>>();

  const answerOnce = async (message: TripMessage): Promise<TripReply> => {
    const { messageId } = message;
    const known = (await repository.lookupCommand(messageId, now())) as TripReply | null;
    if (known) return known;
    const reply = await coordinator.dispatch(message);
    const { sessionId = message.sessionId ?? null } = reply.payload as { sessionId?: string };
    await repository.rememberCommand(messageId, sessionId, reply, now());
    return reply;
  };

  return async (message) => {
    if (ANSWERED_ANEW.has(message.type)) {
      sendReply(send, await coordinator.dispatch(message), message);
      return;
    }
    const { messageId } = message;
    let answer = running.get(messageId);
    if (!answer) {
      answer = answerOnce(message).finally(() => running.delete(messageId));
      running.set(messageId, answer);
    }
    sendReply(send, await answer, message);
  };
}
