import type { TripCommand } from "@openmapx/navigation-session";

export interface TripAnswer {
  type: string;
  payload: unknown;
}

/**
 * The way to the trip session: across the bridge to the installed app around
 * this page, or to the session that the page runs itself. Both answer the same
 * commands with the same replies.
 *
 * Rejects with a `BridgeError` when there is no answer, and with a
 * `NativeCommandError` when the answer is a refusal.
 */
export interface TripChannel {
  request(
    type: TripCommand["type"],
    payload: unknown,
    options?: { timeoutMs?: number; sessionId?: string; revision?: number },
  ): Promise<TripAnswer>;
}
