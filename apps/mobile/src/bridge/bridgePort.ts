import type { NativeToWebPayload, NativeToWebType } from "@openmapx/core/navigation";

/** What became of a message: sent, held for a loading page, lost, or refused by its schema. */
export type SendOutcome = "sent" | "queued" | "dropped" | "invalid";

/** The command a reply answers and the document that sent it. The bridge drops it once that is gone. */
export interface SendStamp {
  forMessageId?: string;
  channelNonce?: string;
  channelGeneration?: number;
}

export interface BridgePort {
  /** `invalid` means the message failed its schema and was not sent. */
  send<T extends NativeToWebType>(
    type: T,
    payload: NativeToWebPayload<T>,
    stamp?: SendStamp,
  ): SendOutcome;
}

/** A reply to the page: one message type with its payload. */
export type BridgeReply = {
  [T in NativeToWebType]: { type: T; payload: NativeToWebPayload<T> };
}[NativeToWebType];

interface ReplyTarget {
  messageId: string;
  channelNonce: string;
  channelGeneration?: number;
}

export function replyTo({ messageId, channelNonce, channelGeneration }: ReplyTarget) {
  return {
    forMessageId: messageId,
    channelNonce,
    ...(channelGeneration === undefined ? {} : { channelGeneration }),
  };
}

/**
 * Answers a command. An answer that fails its schema is refused instead, so the
 * page is not left waiting out its deadline.
 */
export function sendReply(send: BridgePort["send"], reply: BridgeReply, target: ReplyTarget): void {
  const stamp = replyTo(target);
  // The type and payload were paired when the reply was built; TypeScript cannot
  // follow that pairing through a union.
  const outcome = send(reply.type, reply.payload as NativeToWebPayload<typeof reply.type>, stamp);
  if (outcome === "invalid" && reply.type !== "native.error")
    send("native.error", { code: "internal-error" }, stamp);
}
