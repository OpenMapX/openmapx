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
import { BridgeError, NativeCommandError, PREPARE_TIMEOUT_MS } from "../../mobile/bridgeClient";
import type { TripChannel } from "./tripChannel";

/** The app may wait ten minutes for a settings round trip; allow its reply time. */
const START_TIMEOUT_MS = 10 * 60_000 + PREPARE_TIMEOUT_MS;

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
 * That there is no session is an outcome for a stop, the end of a share or a
 * settings change, not a failure: there is nothing left to end, and the next
 * start reads the stored preference.
 */
function unlessNoSession(error: unknown): void {
  if (!(error instanceof CommandError) || error.nativeCode !== "no-session") throw error;
}

/** A trip and the route or itinerary that it follows, as the navigation store names them. */
export interface FollowedPlan {
  tripSessionId: string | null;
  tripPlanId: string | null;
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
    /** The id of the trip shown. */
    private readonly shown: () => string | null,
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

  /** Sends one command and returns what the answer says, or throws why there is none. */
  private async send(...request: Parameters<TripChannel["request"]>): Promise<unknown> {
    try {
      return (await this.channel.request(...request)).payload;
    } catch (error) {
      throw asCommandError(error);
    }
  }

  /**
   * Starts a trip and returns its session id. `wanted` is asked before each of its
   * steps, and `prepared` is called once the session has accepted the trip.
   *
   * The app's start owns its permission screens, so it gets a longer deadline.
   */
  start(
    startPackage: unknown,
    {
      wanted = () => true,
      prepared,
    }: { wanted?: () => boolean; prepared?: () => Promise<void> } = {},
  ): Promise<string> {
    return this.serialize(async () => {
      if (!wanted()) throw new CommandError("aborted");
      const { sessionId } = (await this.send(
        "session.prepare",
        { startPackage },
        { timeoutMs: PREPARE_TIMEOUT_MS },
      )) as { sessionId: string };
      await prepared?.();
      if (!wanted()) {
        // Nobody else knows of this preparation. A later one takes its place anyway.
        await this.send("session.stop", {}, { sessionId }).catch(() => undefined);
        throw new CommandError("aborted");
      }
      try {
        await this.send("session.start", {}, { sessionId, timeoutMs: START_TIMEOUT_MS });
      } catch (error) {
        // A deadline is not proof that the start stopped. Its eventual snapshot
        // remains authoritative, including a start completed after permission UI.
        if (error instanceof CommandError && error.code === "timeout") void this.requestSnapshot();
        throw error;
      }
      return sessionId;
    });
  }

  /**
   * Has the trip follow another route or itinerary instead of the `followed` one,
   * while `wanted` says so. The session refuses when it follows something else by
   * then, such as a new route of its own; that a position has moved it on does not matter.
   */
  replace(
    startPackage: unknown,
    { tripSessionId, tripPlanId }: FollowedPlan,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    return this.serialize(async () => {
      if (!wanted()) throw new CommandError("aborted");
      try {
        await this.send(
          "session.replace",
          { startPackage, replaces: tripPlanId },
          { sessionId: tripSessionId ?? undefined, timeoutMs: PREPARE_TIMEOUT_MS },
        );
      } catch (error) {
        // The page may be behind, and a deadline is not proof that nothing changed.
        void this.requestSnapshot();
        throw error;
      }
    });
  }

  /** A change to the trip shown now, not to one that follows it before its turn comes. */
  private change(
    type: Parameters<TripChannel["request"]>[0],
    payload: unknown,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    const sessionId = this.shown() ?? undefined;
    return this.serialize(async () => {
      if (!wanted()) throw new CommandError("aborted");
      await this.send(type, payload, { sessionId });
    });
  }

  /**
   * Answers the offer of a faster route. `switch` says that the page takes it by
   * itself, so the route followed then is still the router's choice.
   */
  answerOffer(offerId: string, answer: WebToNativePayload<"route.offer">["answer"]): Promise<void> {
    return this.change("route.offer", { offerId, answer });
  }

  repairTransitWalk(itineraryFingerprint: string, legIndex: number, route: unknown): Promise<void> {
    return this.change("transit.walk-route", { itineraryFingerprint, legIndex, route });
  }

  transitAction(payload: WebToNativePayload<"transit.action">): Promise<void> {
    return this.change("transit.action", payload);
  }

  /**
   * Ends the trip shown now. `arrived` reports a trip that finished on its own.
   * Rejects when the session refuses, because the trip is then still running.
   */
  stop(arrived = false): Promise<void> {
    return this.change(arrived ? "session.complete" : "session.stop", {}).catch(unlessNoSession);
  }

  /**
   * Shares the trip shown now under a link the server made, or takes the link it
   * names back, if `wanted` still says so by the time its turn comes.
   */
  share(change: WebToNativePayload<"sharing.update">, wanted?: () => boolean): Promise<void> {
    const changed = this.change("sharing.update", change, wanted);
    return change.action === "end" ? changed.catch(unlessNoSession) : changed;
  }

  /** Applies a settings change to the trip, if there is one by the time its turn comes. */
  updateSettings(patch: TripSettingsPatch): Promise<void> {
    return this.serialize(async () => {
      await this.send("settings.update", patch);
    }).catch(unlessNoSession);
  }

  /**
   * Asks for the whole session state.
   *
   * Not serialized: it mutates nothing, and making it wait behind a slow prepare
   * is exactly the case where the page most needs to know where it stands.
   */
  requestSnapshot(): Promise<void> {
    return this.channel.request("snapshot.request", {}).then(
      () => undefined,
      () => undefined,
    );
  }
}
