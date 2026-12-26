import type {
  MobileNavigationSession,
  MobileTerminalAck,
  NativeToWebPayload,
  NativeToWebType,
} from "@openmapx/core/navigation";
import type { ConnectivityState } from "./connectivity/ConnectivityDriver";
import type { DiagnosticSink, EffectRunner } from "./effects";
import type { ProcessorMutation, ProcessorRegistry } from "./processor";
import type { CommitResult, NavigationSessionStore } from "./sessionStore";
import type { NavigationStartContext } from "./startContext";

/** A reply to the page: one message type with its payload. */
export type CommandResponse = {
  [T in NativeToWebType]: {
    type: T;
    payload: NativeToWebPayload<T>;
    sessionId?: string;
    revision?: number;
  };
}[NativeToWebType];

/** What became of a message: sent, held for a loading page, lost, or refused by its schema. */
export type SendOutcome = "sent" | "queued" | "dropped" | "invalid";

export interface SendStamp {
  sessionId?: string;
  revision?: number;
  forMessageId?: string;
  /** The document a reply answers; the bridge drops it once that document is gone. */
  channelNonce?: string;
  channelGeneration?: number;
}

/** The command a reply answers, and the document that sent it. */
export interface ReplyTarget {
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

export interface BridgePort {
  /** `invalid` means the message failed its schema and was not sent. */
  send<T extends NativeToWebType>(
    type: T,
    payload: NativeToWebPayload<T>,
    options?: SendStamp,
  ): SendOutcome;
}

/**
 * Sends a reply built elsewhere. Its type and payload were paired when the
 * reply was built; TypeScript cannot follow that pairing through a union, so it
 * is widened here, once.
 */
export function sendResponse(
  send: BridgePort["send"],
  response: CommandResponse,
  stamp: SendStamp,
): SendOutcome {
  return (send as (type: NativeToWebType, payload: unknown, options?: SendStamp) => SendOutcome)(
    response.type,
    response.payload,
    {
      ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
      ...(response.revision === undefined ? {} : { revision: response.revision }),
      ...stamp,
    },
  );
}

export interface PermissionPort {
  /** The OS permission as last observed. Never triggers a prompt. */
  state(): Promise<"not-determined" | "foreground" | "background" | "denied" | "limited">;
  /** Whether the app is foregrounded, which Android requires to start a service. */
  isAppActive(): boolean;
  startContext?(): NavigationStartContext;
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
  processors: ProcessorRegistry;
  effects: EffectRunner;
  bridge: BridgePort;
  permissions: PermissionPort;
  driver: DriverPort;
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
  /**
   * Told once after a session has ended and its device effects have run,
   * whoever ended it. The shell state, keep-awake and recovery follow this
   * rather than deciding for themselves that a trip is over.
   */
  onSessionEnded?(ended: SessionEnded): void;
}

/**
 * The channel of commands the app issues itself, such as the car's start and
 * stop. No page sent them, so their answer is news for whichever page is open
 * rather than a reply bound to one document.
 */
export const NATIVE_CHANNEL = "car-native";

/** Shared session-lifecycle operations owned by `NavigationCoordinator`. */
export interface CoordinatorSessionOps {
  commit(
    current: MobileNavigationSession,
    mutation: ProcessorMutation,
    now: number,
  ): Promise<CommitResult>;
  endSession(
    session: MobileNavigationSession,
    finalStatus: SessionEnded["finalStatus"],
    now: number,
    origin: "command" | "session",
  ): Promise<SessionEnded | null>;
  finishCarReplacement(previous: MobileNavigationSession, now: number): Promise<void>;
  recoverTerminalAck(sessionId: string): Promise<MobileTerminalAck | null>;
  recoverArrival(session: MobileNavigationSession, now: number): Promise<void>;
}
