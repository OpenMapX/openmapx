import type {
  GroundNavigationStartPackage,
  MobileNavigationSession,
  MobileTerminalAck,
  NativeSnapshot,
  NativeToWebPayload,
  WebToNativeMessage,
} from "@openmapx/core/navigation";
import type { ConnectivityState } from "./connectivity/ConnectivityDriver";
import type { DiagnosticSink, EffectRunner } from "./effects";
import type { NavigationProcessors } from "./processor";
import type { CommitResult, NavigationSessionStore, SessionMutation } from "./sessionStore";

const TRIP_COMMANDS = [
  "session.prepare",
  "session.start",
  "session.replace",
  "transit.action",
  "transit.walk-route",
  "route.offer",
  "settings.update",
  "sharing.update",
  "snapshot.request",
  "session.stop",
  "session.complete",
] as const satisfies readonly WebToNativeMessage["type"][];

export type TripCommandType = (typeof TRIP_COMMANDS)[number];

/** A message of the page's that is about its trip. */
export type TripMessage = Extract<WebToNativeMessage, { type: TripCommandType }>;

export function isTripMessage(message: WebToNativeMessage): message is TripMessage {
  return (TRIP_COMMANDS as readonly string[]).includes(message.type);
}

/** What a page asks of its trip, however it gets there. */
export type TripCommand = {
  [T in TripCommandType]: {
    type: T;
    payload: Extract<TripMessage, { type: T }>["payload"];
    /** The trip that the page had in view. */
    sessionId?: string;
  };
}[TripCommandType];

type TripReplyType =
  | "session.prepared"
  | "session.started"
  | "session.replaced"
  | "session.updated"
  | "session.stopped"
  | "snapshot.update"
  | "native.error";

/** The answer to a command. What the command changed is shown by a snapshot, not repeated here. */
export type TripReply = {
  [T in TripReplyType]: { type: T; payload: NativeToWebPayload<T> };
}[TripReplyType];

/** The page that shows the trip, if there is one. */
export interface PagePort {
  /** Whether the trip runs in this page, so that no message limits the size of its routes. */
  inPage?: boolean;
  /** Whether the page got the snapshot, or will. */
  show(snapshot: NativeSnapshot): boolean;
  /** The trip ended without the page asking for it; what it asked for is answered instead. */
  ended(ended: SessionEnded): void;
}

/** The location permission, where the session has to ask for it. */
export interface PermissionPort {
  /** The OS permission as last observed. Never triggers a prompt. */
  state(): Promise<"not-determined" | "foreground" | "background" | "denied" | "limited">;
  /** The disclosure-and-request flow. Resolves once the user has decided. */
  requestForStart(): Promise<"background" | "foreground-only" | "denied">;
}

export interface DriverPort {
  isRunning(): Promise<boolean>;
}

/** What every consumer of a session's end is told, once per end. */
export interface SessionEnded {
  sessionId: string;
  finalStatus: "arrived" | "stopped" | "expired" | "error";
  revision: number;
}

/** The connectivity state that has held long enough to act on. */
export interface ConnectivityPort {
  confirmed(): ConnectivityState;
}

export interface CoordinatorDeps {
  repository: NavigationSessionStore;
  processors: NavigationProcessors;
  effects: EffectRunner;
  page: PagePort;
  /** Whether the user can see the trip now. */
  isVisible(): boolean;
  /** Absent where the page gets its positions, and the permission for them, by itself. */
  permissions?: PermissionPort;
  driver?: DriverPort;
  diagnostics: DiagnosticSink;
  clock: () => number;
  /** Runs `callback` once after `delayMs`; returns a cancel function. Defaults to `setTimeout`. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
  newSessionId: () => string;
  /**
   * Confirmed connectivity. Optional so focused session tests need no stand-in;
   * without it a session's connectivity stays as it was committed.
   */
  connectivity?: ConnectivityPort;
  /** Whether the trip's positions are made up. Such a trip is not shared. */
  simulated?(session: MobileNavigationSession): boolean;
  /**
   * Told once after a session has ended and its device effects have run,
   * whoever ended it. The shell state, keep-awake and recovery follow this
   * rather than deciding for themselves that a trip is over.
   */
  onSessionEnded?(ended: SessionEnded): void;
}

/** A trip that starts from the car's screen, which has no page to prepare it. */
export interface CarTripStart {
  startPackage: GroundNavigationStartPackage;
  /** Whether the car's host and the operating system let a trip start now. */
  allowed(): boolean;
  /** Whether the start is still wanted. */
  valid(): boolean;
  /** The trip that this one takes the place of. Any other one under way refuses the start. */
  replaceSessionId?: string;
  /**
   * Whether the system would start a location stream now. If not, the trip goes
   * on with the one of the trip before it.
   */
  canStartLocation(): Promise<boolean>;
  /**
   * Stores the trip in the place of `previous` in one step, unless the start is
   * no longer valid. Tells whether it did.
   */
  commit(
    previous: MobileNavigationSession | null,
    active: MobileNavigationSession,
    valid: () => boolean,
    nowMs: number,
  ): Promise<boolean>;
  /**
   * Prepares the source of the trip's positions, once the trip is stored and
   * the one before it has let go of the location. If it fails, so does the start.
   */
  prepareLocation?(sessionId: string): Promise<void>;
}

/** Shared session-lifecycle operations owned by `NavigationCoordinator`. */
export interface CoordinatorSessionOps {
  commit(
    current: MobileNavigationSession,
    mutation: SessionMutation,
    now: number,
  ): Promise<CommitResult>;
  endSession(
    session: MobileNavigationSession,
    finalStatus: SessionEnded["finalStatus"],
    now: number,
    origin: "command" | "session",
  ): Promise<SessionEnded | null>;
  finishCarReplacement(
    previous: MobileNavigationSession,
    keepsLocation: boolean,
    now: number,
  ): Promise<void>;
  recoverTerminalAck(sessionId: string): Promise<MobileTerminalAck | null>;
  recoverArrival(session: MobileNavigationSession, now: number): Promise<void>;
}
