import type {
  FixInput,
  MobileNavigationSession,
  NavigationStartPackage,
  TransitMobileSession,
  TransitRiderAction,
  WebToNativeMessage,
} from "@openmapx/core/navigation";
import type { SessionEffect } from "./sessionStore";
import type { RefreshOutcome } from "./transit/TransitRefreshService";

/** A walking route for a transit leg, as the page sent it and the bridge validated it. */
export type WalkRepairRoute = Extract<
  WebToNativeMessage,
  { type: "transit.walk-route" }
>["payload"]["route"];

/**
 * The mode boundary.
 *
 * Ground and transit differ in almost everything that matters — what a fix
 * means, when a cue is due, what "off course" is, whether a schedule can stand
 * in for a signal — and nothing about that belongs in the coordinator. A
 * processor decides *what the session becomes*; the coordinator decides *when*
 * and persists the result.
 *
 * Processors are pure with respect to storage: they receive a session and
 * return the next one. They never write, speak, notify or fetch. That is what
 * lets the same code run identically against a recorded trace and a live device.
 */

export interface ProcessorMutation<S extends MobileNavigationSession = MobileNavigationSession> {
  session: S;
  effects?: SessionEffect[];
}

type SessionOf<K extends "ground" | "transit"> = Extract<MobileNavigationSession, { kind: K }>;

export type ProcessorPreparation =
  { ok: true; session: MobileNavigationSession } | { ok: false; code: string };

export interface NavigationProcessor<K extends "ground" | "transit"> {
  readonly kind: K;

  /**
   * Whether a wake-up carrying no usable position still deserves a tick.
   *
   * True for transit, where freshness must still change while the rider is
   * underground and producing nothing. False for ground, where position is the
   * only evidence there is — ticking without one would advance nothing and
   * commit a revision saying so.
   */
  readonly needsScheduleTicks: boolean;

  /** Validates a start package and builds revision 1 of a `preparing` session. */
  prepare(
    startPackage: Extract<NavigationStartPackage, { kind: K }>,
    context: { sessionId: string; nowMs: number; permissionMode: "background" | "foreground-only" },
  ): ProcessorPreparation;

  /** Advances the session by one committed revision for a sanitised batch. */
  processFixes(
    session: SessionOf<K>,
    fixes: readonly FixInput[],
    nowMs: number,
  ): ProcessorMutation<SessionOf<K>>;

  /**
   * Applies a replacement route or itinerary.
   *
   * The replacement is `unknown` because it arrived over the bridge; the
   * processor validates it against its own schema before returning a mutation,
   * so an invalid replacement never reaches the repository.
   */
  replace(
    session: SessionOf<K>,
    replacement: unknown,
    nowMs: number,
  ): ProcessorMutation<SessionOf<K>> | { ok: false; code: string };

  /** What a confirmed loss of the connection means for what is known, as the next revision. */
  onConnectivityLost(session: SessionOf<K>, nowMs: number): ProcessorMutation<SessionOf<K>>;
  /** A confirmed offline-to-online transition; may refresh or replan. */
  onConnectivityRestored(session: SessionOf<K>, nowMs: number): ProcessorMutation<SessionOf<K>>;
}

/** What only a public transport trip can do. */
export interface TransitProcessor extends NavigationProcessor<"transit"> {
  repairTransitWalk(
    session: TransitMobileSession,
    legIndex: number,
    route: WalkRepairRoute,
    nowMs: number,
  ): ProcessorMutation<TransitMobileSession> | { ok: false; code: string };
  transitAction(
    session: TransitMobileSession,
    action: TransitRiderAction,
    nowMs: number,
  ): ProcessorMutation<TransitMobileSession> | { ok: false; code: string };
  /**
   * Applies the answer to an itinerary refresh, or returns null when the
   * session is no longer waiting on that request.
   */
  applyRefresh(
    session: TransitMobileSession,
    outcome: RefreshOutcome,
    nowMs: number,
  ): ProcessorMutation<TransitMobileSession> | null;
}

export interface NavigationProcessors {
  ground: NavigationProcessor<"ground">;
  transit: TransitProcessor;
}

/** Runs `fn` with the processor for the session's mode and the session typed for it. */
export function withProcessor<R>(
  processors: NavigationProcessors,
  session: MobileNavigationSession,
  fn: <K extends "ground" | "transit">(
    processor: NavigationProcessor<K>,
    session: SessionOf<K>,
  ) => R,
): R {
  return session.kind === "ground"
    ? fn(processors.ground, session)
    : fn(processors.transit, session);
}
