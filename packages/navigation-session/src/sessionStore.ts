import type { MobileNavigationSession, MobileTerminalAck } from "@openmapx/core/navigation";
import type { LocationProfileKind } from "./location/profileKinds";

/**
 * The single writer of trip authority, as the coordinator needs it.
 *
 * The installed app keeps it in SQLite, where it survives the process and is
 * shared with the background task; the browser keeps it in memory with a
 * checkpoint. Two rules give everything above it its guarantees:
 *
 *  - **Compare and swap.** Every mutation names the revision it was computed
 *    from. A command derived from stale state loses instead of overwriting newer
 *    progress, which is what makes a late command and a concurrent location
 *    batch safe to race.
 *  - **Persist before effects.** A mutation returns typed post-commit intents;
 *    the store never speaks, notifies or publishes. If the process dies between
 *    commit and effect, a prompt is lost rather than repeated.
 */

/**
 * Post-commit intents. Data only — a serialised closure could not survive the
 * process recreation these records exist to tolerate.
 */
export type SessionEffect =
  | { kind: "reconcile-surface" }
  | { kind: "start-location"; permissionMode: "background" | "foreground-only" }
  | { kind: "stop-location" }
  | { kind: "update-location-profile"; profile: LocationProfileKind }
  /** With `wait`, after a prompt still being spoken instead of cutting it off. */
  | { kind: "speak"; cueId: string; text: string; locale: "en" | "de"; wait?: true }
  | { kind: "stop-audio" }
  | { kind: "reconcile-alerts"; sessionId: string }
  | { kind: "cancel-session-alerts"; sessionId: string }
  | { kind: "publish-snapshot"; immediate: boolean }
  | { kind: "request-reroute"; requestId: string }
  /** What the map knows about the roads of the route with this fingerprint. */
  | { kind: "request-references"; requestId: string }
  /** What lies on the road ahead on the route with this fingerprint. */
  | { kind: "request-hazards"; requestId: string }
  /** What the router would plan now instead of the route with this fingerprint. */
  | { kind: "request-route-check"; requestId: string }
  | { kind: "request-transit-refresh"; requestId: string };

export interface SessionMutation {
  session: MobileNavigationSession;
  effects?: SessionEffect[];
}

export type CommitFailure =
  "revision-conflict" | "no-active-session" | "session-active" | "corrupt-session";

export type CommitResult =
  | { ok: true; session: MobileNavigationSession; effects: SessionEffect[] }
  | { ok: false; code: CommitFailure };

export interface ScheduledAlertInput {
  alertId: string;
  legIndex: number;
  triggerAtMs: number;
}

export interface ScheduledAlert extends ScheduledAlertInput {
  state: "scheduled" | "fired" | "cancelled";
}

export interface NavigationSessionStore {
  /** The server this store's trips belong to. */
  readonly instance: string;
  /** Whether location, alerts and other device work belong to this server's trip. */
  ownsDeviceWork(): Promise<boolean>;

  loadActive(nowMs: number): Promise<MobileNavigationSession | null>;
  readTerminalAck(sessionId: string): Promise<MobileTerminalAck | null>;

  /**
   * Writes the first revision of a session. A live session is never displaced
   * implicitly; a finished one is cleared first.
   */
  createPreparing(session: MobileNavigationSession): Promise<CommitResult>;
  /**
   * Replaces `previous` with an already active trip in one step, unless `valid`
   * says that the start is no longer wanted.
   */
  commitCarStart(
    previous: MobileNavigationSession | null,
    active: MobileNavigationSession,
    valid: () => boolean,
    nowMs: number,
  ): Promise<boolean>;
  /**
   * Applies a mutation only if the expected revision is still current. The
   * mutation must advance the revision by exactly one.
   */
  compareAndSwap(
    sessionId: string,
    expectedRevision: number,
    mutate: (current: MobileNavigationSession) => SessionMutation,
  ): Promise<CommitResult>;
  /**
   * Ends a session: keeps an acknowledgement without locations and removes
   * everything else. Ending an unknown or already ended session does nothing.
   */
  terminate(
    sessionId: string,
    finalStatus: MobileTerminalAck["finalStatus"],
    nowMs: number,
  ): Promise<{ ack: MobileTerminalAck | null; effects: SessionEffect[] }>;

  /** Remembers a command's reply so a repeated message is answered, not run again. */
  rememberCommand(
    messageId: string,
    sessionId: string | null,
    response: unknown,
    nowMs: number,
  ): Promise<void>;
  lookupCommand(messageId: string, nowMs: number): Promise<unknown | null>;

  listScheduledAlerts(sessionId: string): Promise<ScheduledAlert[]>;
  /** Records what the platform accepted, only for the revision that asked for it. */
  replaceScheduledAlerts(
    session: Pick<MobileNavigationSession, "sessionId" | "revision">,
    alerts: readonly ScheduledAlertInput[],
    nowMs: number,
  ): Promise<boolean>;
  invalidateScheduledAlerts(sessionId: string): Promise<void>;
}

export const TERMINAL_SESSION_STATUSES: ReadonlySet<MobileNavigationSession["status"]> = new Set([
  "arrived",
  "stopped",
  "expired",
  "error",
]);

/** The device effects of a session's end, whichever store it ended in. */
export function sessionEndEffects(sessionId: string): SessionEffect[] {
  return [
    { kind: "stop-location" },
    { kind: "stop-audio" },
    { kind: "cancel-session-alerts", sessionId },
    { kind: "reconcile-surface" },
    { kind: "publish-snapshot", immediate: true },
  ];
}
