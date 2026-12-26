/**
 * The only way the page changes the trip under way, wherever its session runs.
 *
 * Two properties matter here and neither is negotiable.
 *
 * First, mutations are serialized. Two `session.start` calls racing each other
 * produce two sessions, one of which nobody is watching but which is still
 * holding a location subscription. Every mutation therefore queues behind the
 * previous one, and a failed mutation does not poison the queue.
 *
 * Second, the session decides. The page shows a trip only once the session
 * has published it.
 */

import type { WebToNativePayload } from "@openmapx/core/navigation";
import { BridgeError, NativeCommandError } from "../../mobile/bridgeClient";
import type { TripChannel } from "./tripChannel";

/** How long a prepare may take, matching the client's slow-path budget. */
export const PREPARE_TIMEOUT_MS = 15_000;
/** The app may wait ten minutes for a settings round trip; allow its reply time. */
const START_TIMEOUT_MS = 10 * 60_000 + PREPARE_TIMEOUT_MS;
/** How often a route is sent to a session that positions keep moving on. */
const REPLACE_ATTEMPTS = 3;

export interface StartedSession {
  sessionId: string;
  revision: number;
}

export type CommandFailure =
  "unavailable" | "incompatible" | "permission-denied" | "rejected" | "timeout" | "aborted";

export class CommandError extends Error {
  readonly code: CommandFailure;
  /** The session's own reason, when it refused rather than failed to answer. */
  readonly nativeCode?: string;

  constructor(code: CommandFailure, nativeCode?: string) {
    super(`navigation command failed: ${code}`);
    this.name = "CommandError";
    this.code = code;
    if (nativeCode !== undefined) this.nativeCode = nativeCode;
  }
}

/** The settings of a trip that changed, each with its new value. */
export type TripSettingsPatch = WebToNativePayload<"settings.update">;

/**
 * Whether the answer was that there is no session. For a stop or a settings
 * change that is an outcome, not a failure: there is nothing left to end, and
 * the next start reads the stored preference.
 */
function isNoSession(error: unknown): boolean {
  return error instanceof NativeCommandError && error.code === "no-session";
}

/** What the commands need to know about the session the page is rendering. */
export interface AcknowledgedRevision {
  sessionId: string | null;
  revision: number | null;
}

/**
 * Translates a transport failure into something a caller can act on.
 *
 * A timeout and a refusal are genuinely different: one means try again, the
 * other means this session will never do it.
 */
function asCommandError(error: unknown): CommandError {
  if (error instanceof NativeCommandError) {
    return new CommandError(
      error.code === "permission-denied" ? "permission-denied" : "rejected",
      error.code,
    );
  }
  if (error instanceof BridgeError) {
    if (error.code === "incompatible") return new CommandError("incompatible");
    if (error.code === "timeout") return new CommandError("timeout");
    if (error.code === "no-transport" || error.code === "channel-reset") {
      return new CommandError("unavailable");
    }
  }
  if (error instanceof CommandError) return error;
  return new CommandError("rejected");
}

export class TripCommands {
  /** Mutations queue behind this; reads deliberately do not. */
  private queue: Promise<unknown> = Promise.resolve();
  private pendingMutations = 0;
  get isMutating(): boolean {
    return this.pendingMutations > 0;
  }

  constructor(
    private readonly channel: TripChannel,
    private readonly acknowledged: () => AcknowledgedRevision,
  ) {}

  /**
   * Runs `task` after every mutation queued before it.
   *
   * The queue is advanced with a swallowed rejection so one failed command does
   * not strand every later one, while the caller still sees its own failure.
   */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    this.pendingMutations++;
    const result = this.queue.then(task, task).finally(() => {
      this.pendingMutations--;
    });
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * The app's start owns its permission screens, so it gets a longer deadline.
   * `prepared` is called once the session has accepted the trip, before it starts,
   * and can still give the start up.
   */
  start(startPackage: unknown, prepared?: () => Promise<void>): Promise<StartedSession> {
    return this.serialize(async () => {
      let startRequested = false;
      try {
        const accepted = await this.channel.request(
          "session.prepare",
          { startPackage },
          { timeoutMs: PREPARE_TIMEOUT_MS },
        );
        if (accepted.type !== "session.prepared") throw new CommandError("rejected");
        await prepared?.();

        startRequested = true;
        const started = await this.channel.request(
          "session.start",
          {},
          { timeoutMs: START_TIMEOUT_MS },
        );
        if (started.type !== "session.started") throw new CommandError("rejected");
        const payload = started.payload as { sessionId: string; revision: number };
        return { sessionId: payload.sessionId, revision: payload.revision };
      } catch (error) {
        const failure = asCommandError(error);
        // A deadline is not proof that the start stopped. Its eventual snapshot
        // remains authoritative, including a start completed after permission UI.
        if (startRequested && failure.code === "timeout") void this.requestSnapshot();
        throw failure;
      }
    });
  }

  /** Swaps the followed itinerary on the running session. */
  replace(startPackage: unknown, expectedItineraryFingerprint?: string): Promise<StartedSession> {
    return this.serialize(() =>
      this.sendReplacement({
        startPackage,
        ...(expectedItineraryFingerprint ? { expectedItineraryFingerprint } : {}),
      }),
    );
  }

  /**
   * Swaps the followed road route on the running session while `wanted` says so.
   *
   * Every position moves the session's revision on, so a route sent just as one
   * arrives is refused. It is then sent again on the state the session reports.
   */
  replaceRoute(startPackage: unknown, wanted: () => boolean): Promise<StartedSession> {
    return this.serialize(async () => {
      for (let attempt = 1; ; attempt++) {
        if (!wanted()) throw new CommandError("rejected");
        try {
          return await this.sendReplacement({ startPackage });
        } catch (error) {
          await this.requestSnapshot();
          const conflict =
            error instanceof CommandError && error.nativeCode === "revision-conflict";
          if (!conflict || attempt === REPLACE_ATTEMPTS) throw error;
        }
      }
    });
  }

  private async sendReplacement(payload: Record<string, unknown>): Promise<StartedSession> {
    try {
      const replaced = await this.channel.request("session.replace", payload, {
        ...this.stamp(),
        timeoutMs: PREPARE_TIMEOUT_MS,
      });
      if (replaced.type !== "session.replaced") throw new CommandError("rejected");
      const { sessionId, revision } = replaced.payload as { sessionId: string; revision: number };
      return { sessionId, revision };
    } catch (error) {
      throw asCommandError(error);
    }
  }

  /** Takes or dismisses the faster route on offer. */
  answerOffer(offerId: string, answer: "accept" | "dismiss"): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.channel.request(
          "route.offer",
          { offerId, answer },
          { sessionId: this.acknowledged().sessionId ?? undefined },
        );
      } catch (error) {
        throw asCommandError(error);
      }
    });
  }

  repairTransitWalk(itineraryFingerprint: string, legIndex: number, route: unknown): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.channel.request(
          "transit.walk-route",
          { itineraryFingerprint, legIndex, route },
          { sessionId: this.acknowledged().sessionId ?? undefined },
        );
      } catch (error) {
        throw asCommandError(error);
      }
    });
  }

  transitAction(payload: {
    actionId: string;
    itineraryFingerprint: string;
    expectedPhase: "walking" | "waiting-to-board" | "riding" | "transferring" | "arrived";
    type: "board" | "alight" | "continue" | "undo";
    legIndex: number;
  }): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.channel.request("transit.action", payload, {
          sessionId: this.acknowledged().sessionId ?? undefined,
        });
      } catch (error) {
        throw asCommandError(error);
      }
    });
  }

  /**
   * Ends the session. `arrived` reports a trip that finished on its own.
   * Rejects when the session refuses, because the trip is then still running.
   */
  stop(arrived = false): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.channel.request(arrived ? "session.complete" : "session.stop", {}, this.stamp());
      } catch (error) {
        if (isNoSession(error)) return;
        throw asCommandError(error);
      }
    });
  }

  /** Applies a settings change to the trip, if there is one. */
  updateSettings(patch: TripSettingsPatch): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.channel.request("settings.update", patch, this.stamp());
      } catch (error) {
        if (isNoSession(error)) return;
        throw asCommandError(error);
      }
    });
  }

  /**
   * Asks for the whole session state.
   *
   * Not serialized: it mutates nothing, and making it wait behind a slow prepare
   * is exactly the case where the page most needs to know where it stands.
   */
  requestSnapshot(): Promise<void> {
    return this.channel.request("snapshot.request", {}, {}).then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * The session and revision this page has actually rendered.
   *
   * Sent with every mutation so the session can refuse a command issued against a
   * state the user was no longer looking at.
   */
  private stamp(): { sessionId?: string; revision?: number } {
    const { sessionId, revision } = this.acknowledged();
    return {
      ...(sessionId === null ? {} : { sessionId }),
      ...(revision === null ? {} : { revision }),
    };
  }
}
