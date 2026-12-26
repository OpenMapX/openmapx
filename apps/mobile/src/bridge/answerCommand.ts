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
 * Runs a command about the trip. One that arrives again, even in another
 * process, gets the answer of the first time instead of running twice.
 */
export async function answerTripCommand(
  message: TripMessage,
  { coordinator, repository, now, send }: TripCommandPorts,
): Promise<void> {
  if (ANSWERED_ANEW.has(message.type)) {
    sendReply(send, await coordinator.dispatch(message), message);
    return;
  }
  const { messageId } = message;
  const known = (await repository.lookupCommand(messageId, now())) as TripReply | null;
  if (known) {
    sendReply(send, known, message);
    return;
  }
  const reply = await coordinator.dispatch(message);
  const { sessionId = message.sessionId ?? null } = reply.payload as { sessionId?: string };
  await repository.rememberCommand(messageId, sessionId, reply, now());
  sendReply(send, reply, message);
}
