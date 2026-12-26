import {
  type FixInput,
  type GroundNavigationStartPackage,
  isMobileSessionExpired,
  type MobileNavigationSession,
  type MobileTerminalAck,
  type WebToNativeMessage,
} from "@openmapx/core/navigation";
import { locationReleaseAtMs } from "./arrival";
import { executeCarTripStart, handleCoordinatorCommand } from "./coordinatorCommands";
import {
  handleConnectivityChange,
  processCoastedFix,
  processLocationBatch,
  refreshActiveLocationProfile,
} from "./coordinatorLocation";
import {
  commitOverdueReroute,
  commitRerouteOutcome,
  commitRouteAnswer,
  commitTransitRefreshOutcome,
  settleDueOffer,
} from "./coordinatorRemoteResults";
import type { CoastOrigin } from "./ground/GroundCoastingScheduler";
import type { HazardOutcome } from "./ground/GroundHazardService";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import type { RouteCheckOutcome } from "./ground/GroundRouteCheckService";
import { applyGroundHazards } from "./ground/groundHazards";
import { applyGroundReferences } from "./ground/groundReferences";
import { applyRouteCheck } from "./ground/groundRouteCheck";
import type { RawLocation } from "./location/sanitiseFixes";
import type {
  CommandResponse,
  CoordinatorDeps,
  CoordinatorSessionOps,
  SessionEnded,
} from "./navigationCoordinatorTypes";
import type { ProcessorMutation } from "./processor";
import { SerialExecutor } from "./serialExecutor";
import { profileForSession } from "./sessionProfile";
import type { CommitResult, SessionEffect } from "./sessionStore";
import type { NavigationStartContext } from "./startContext";
import type { RefreshOutcome } from "./transit/TransitRefreshService";

/**
 * The single authority over an active navigation session.
 *
 * Every mutating path — a command from the page, a location batch from the
 * operating system, a connectivity change — enters the same FIFO queue and
 * leaves through the same three steps: check preconditions, commit, then run
 * effects. Nothing observable happens before the commit, so a process killed
 * mid-flight loses a prompt rather than repeating one or, worse, speaking a cue
 * for a state that was never persisted.
 */

function scheduleWithTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

export class NavigationCoordinator {
  private readonly remoteTasks = new Set<Promise<void>>();
  trackRemoteWork(work: Promise<void>): void {
    this.remoteTasks.add(work);
    void work.then(
      () => this.remoteTasks.delete(work),
      () => this.remoteTasks.delete(work),
    );
  }
  async settleRemoteWork(): Promise<void> {
    while (this.remoteTasks.size > 0) await Promise.allSettled([...this.remoteTasks]);
  }

  private cancelLocationRelease: (() => void) | null = null;

  private readonly sessionOps: CoordinatorSessionOps = {
    commit: (current, mutation, now) => this.commit(current, mutation, now),
    endSession: (session, finalStatus, now, origin) =>
      this.endSession(session, finalStatus, now, origin),
    finishCarReplacement: async (previous, now) => {
      // Storage already contains the new active trip. Nothing shows it before
      // its own start effects, so only the previous driver is cleaned up here.
      await this.finishSessionEnd(
        {
          sessionId: previous.sessionId,
          kind: previous.kind,
          finalStatus: "stopped",
          finalRevision: previous.revision,
          completedAtMs: now,
        },
        [
          { kind: "stop-location" },
          { kind: "stop-audio" },
          { kind: "cancel-session-alerts", sessionId: previous.sessionId },
        ],
        "session",
      );
    },
    recoverTerminalAck: (sessionId) => this.recoverTerminalAck(sessionId),
    recoverArrival: (session, now) => this.recoverArrival(session, now),
  };

  get instance(): string {
    return this.deps.repository.instance;
  }

  constructor(
    private readonly deps: CoordinatorDeps,
    private readonly queue = new SerialExecutor(),
  ) {}

  /**
   * Ends the trip the user confirmed natively: End on the trip card or on the
   * recovery screen. Bound to the trip that was shown, so a stale confirmation
   * cannot end whichever trip happens to be current.
   */
  stopNatively(expectedSessionId: string): Promise<boolean> {
    return this.queue.run(async () => {
      const now = this.deps.clock();
      const current = await this.deps.repository.loadActive(now);
      if (!current) {
        await this.recoverTerminalAck(expectedSessionId);
        return false;
      }
      if (current.sessionId !== expectedSessionId) return false;
      return (await this.endSession(current, "stopped", now, "session")) !== null;
    });
  }

  /**
   * Ends a session that is no longer being guided, if it is finished: past its
   * lifetime, or a preparation that was never started. An arrival is kept
   * whatever the app's visibility: the page ends it when the user is done.
   * Its release window governs location only. Inside the window (the
   * announcement grace, or the transit undo window) the release is scheduled
   * in this process, so opening the app neither cuts the window short nor lets
   * it run past its end; past it, location is released now.
   */
  closeFinishedSession(expectedSessionId: string): Promise<"ended" | "kept" | "active" | "gone"> {
    return this.queue.run(async () => {
      const now = this.deps.clock();
      const session = await this.deps.repository.loadActive(now);
      if (!session || session.sessionId !== expectedSessionId) return "gone";
      if (isMobileSessionExpired(session, now)) {
        await this.endSession(session, "expired", now, "session");
        return "ended";
      }
      if (session.status === "active") return "active";
      if (session.status === "arrived") {
        await this.recoverArrival(session, now);
        return "kept";
      }
      await this.endSession(session, "stopped", now, "session");
      return "ended";
    });
  }

  async dispatch(command: WebToNativeMessage): Promise<CommandResponse | null> {
    const response = await this.queue.run(() =>
      handleCoordinatorCommand(this.deps, this.sessionOps, command),
    );
    if (response?.type === "session.started" || response?.type === "session.replaced") {
      const session = await this.deps.repository.loadActive(this.deps.clock());
      // A public transport trip can begin underground, where the first position is a long wait.
      // A repeated command gets its old reply, whose revision the trip has left behind.
      if (
        session?.kind === "transit" &&
        session.sessionId === response.sessionId &&
        session.revision === response.revision
      )
        await this.handleLocationBatch({ locations: [] });
    }
    return response;
  }

  /** Car starts enter the same executor; authorization is checked again after planning. */
  startCarTrip(
    startPackage: GroundNavigationStartPackage,
    context: () => NavigationStartContext,
    valid: () => boolean,
    replaceSessionId?: string,
  ): Promise<CommandResponse | null> {
    return this.queue.run(() =>
      executeCarTripStart(
        this.deps,
        this.sessionOps,
        startPackage,
        context,
        valid,
        replaceSessionId,
      ),
    );
  }

  /**
   * The one entry point for fixes, used identically by the foreground app and
   * the headless background task.
   *
   * A revision conflict here means a command committed while the batch was in
   * flight. Reloading and retrying once is safe precisely because a batch is
   * commutative with respect to the newer state — unlike a user's stop or route
   * replacement, which is never replayed against a revision it did not see.
   */
  async handleLocationBatch(batch: {
    locations: readonly RawLocation[];
    errorCode?: string;
  }): Promise<void> {
    await this.queue.run(async () => {
      try {
        await processLocationBatch(this.deps, this.sessionOps, batch, true);
      } catch {
        // A throwing OS task callback is retried aggressively; swallowing keeps
        // a transient failure from becoming a wake-up loop.
        this.deps.diagnostics.record("typed.error", { scope: "location-batch" });
      }
    });
  }

  /**
   * Moves a public transport trip on by the time alone. One that is not
   * tracked, because it waits to be resumed, stands still. Recovery decides
   * that on the same queue.
   */
  passTime(): Promise<void> {
    return this.queue.run(async () => {
      try {
        if (await this.deps.driver.isRunning())
          await processLocationBatch(this.deps, this.sessionOps, { locations: [] }, true);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "pass-time" });
      }
    });
  }

  /**
   * A position estimated along the route while no real fix arrives. It takes
   * the same queue, commit and effects as a real batch, and is dropped if the
   * session has moved on from the real fix it was estimated from: a newer
   * real fix, a new route, an end, or anything that rules coasting out.
   */
  async handleCoastedFix(fix: FixInput, origin: CoastOrigin): Promise<void> {
    await this.queue.run(async () => {
      try {
        await processCoastedFix(this.deps, this.sessionOps, fix, origin);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "coasted-fix" });
      }
    });
  }

  /**
   * Applies the confirmed connectivity to the active session. Called when the
   * confirmed state changes; a location batch applies it too.
   */
  connectivityChanged(): Promise<void> {
    return this.queue.run(async () => {
      try {
        await handleConnectivityChange(this.deps, this.sessionOps);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "connectivity" });
      }
    });
  }

  /**
   * Applies a reroute answer.
   *
   * The request ran outside the queue, so by now the session may have moved on:
   * fixes advanced the revision, the user stopped, or a newer reroute replaced
   * this one. Only an answer to the session's current request is committed; a
   * stale one is dropped. Fixes that arrived while it was in flight do not make
   * it stale, because the new route starts from where the user actually is.
   */
  async applyReroute(outcome: RerouteOutcome): Promise<void> {
    await this.queue.run(async () => {
      try {
        await commitRerouteOutcome(this.deps, this.sessionOps, outcome);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "reroute" });
      }
    });
  }

  /** Ends a reroute request that is overdue, also while no position comes in. */
  expireOverdueReroute(): Promise<void> {
    return this.queue.run(async () => {
      try {
        await commitOverdueReroute(this.deps, this.sessionOps);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "reroute" });
      }
    });
  }

  /** Applies what the map knows about the roads of the followed route. */
  applyReferences(outcome: ReferenceOutcome): Promise<void> {
    return this.applyRouteAnswer("references", (session, nowMs) =>
      applyGroundReferences(session, outcome, nowMs),
    );
  }

  /** Applies what lies on the road ahead. */
  applyHazards(outcome: HazardOutcome): Promise<void> {
    return this.applyRouteAnswer("hazards", (session, nowMs) =>
      applyGroundHazards(session, outcome, nowMs),
    );
  }

  /** Applies what the router would plan now. */
  applyRouteCheck(outcome: RouteCheckOutcome): Promise<void> {
    return this.applyRouteAnswer("route-check", (session, nowMs) =>
      applyRouteCheck(session, outcome, nowMs, this.deps.permissions.isAppActive()),
    );
  }

  /**
   * An answer about the followed route. Like a reroute it ran outside the
   * queue; it is committed only for the session and route it was asked for.
   */
  private applyRouteAnswer(
    scope: string,
    apply: (session: MobileNavigationSession, nowMs: number) => ProcessorMutation | null,
  ): Promise<void> {
    return this.queue.run(async () => {
      try {
        await commitRouteAnswer(this.deps, this.sessionOps, apply);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope });
      }
    });
  }

  /** Takes an offered route whose time is up, and withdraws an offer nobody can see. */
  settleOffer(): Promise<void> {
    return this.queue.run(async () => {
      try {
        await settleDueOffer(this.deps, this.sessionOps);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "route-offer" });
      }
    });
  }

  /**
   * Applies an itinerary refresh answer. Like a reroute it ran outside the
   * queue, so only an answer for the trip still running is passed on; the
   * transit processor drops one its session no longer waits for.
   */
  async applyTransitRefresh(outcome: RefreshOutcome): Promise<void> {
    await this.queue.run(() => commitTransitRefreshOutcome(this.deps, this.sessionOps, outcome));
  }

  /**
   * Puts a running stream on the cadence the committed session wants now.
   *
   * On Android a cadence change cannot restart the stream while the app is in
   * the background, so a change asked for then is not applied, and the runtime
   * that asked may be gone by the time the app is opened. Called when the app
   * becomes active, this derives the cadence again from the session, which is
   * the only thing that survives.
   */
  refreshLocationProfile(): Promise<void> {
    return this.queue.run(async () => {
      try {
        await refreshActiveLocationProfile(this.deps);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "location-profile" });
      }
    });
  }

  private async recoverTerminalAck(sessionId: string): Promise<MobileTerminalAck | null> {
    const ack = await this.deps.repository.readTerminalAck(sessionId);
    // The alert port checks that no successor owns the platform requests.
    if (ack?.kind === "transit")
      await this.deps.effects.run([{ kind: "cancel-session-alerts", sessionId }]);
    return ack;
  }

  /**
   * The one way a session ends. It removes the row, runs the device effects
   * (location, audio, alerts, surface, snapshot), then tells every consumer
   * once. The page hears it as the reply to its own command, or, when the
   * session ended the trip, as an unsolicited `session.stopped`: never both, so a page
   * neither misses an end nor hears it twice. A page that is not loaded learns
   * it from the next handshake, which reports no active session.
   */
  private async endSession(
    session: MobileNavigationSession,
    finalStatus: SessionEnded["finalStatus"],
    now: number,
    origin: "command" | "session",
  ): Promise<SessionEnded | null> {
    const { ack, effects } = await this.deps.repository.terminate(
      session.sessionId,
      finalStatus,
      now,
    );
    if (!ack) return null;
    return this.finishSessionEnd(ack, effects, origin);
  }

  private async finishSessionEnd(
    ack: MobileTerminalAck,
    effects: SessionEffect[],
    origin: "command" | "session",
  ): Promise<SessionEnded> {
    this.cancelLocationRelease?.();
    this.cancelLocationRelease = null;
    const { failed } = await this.deps.effects.run(effects);
    if (failed && ack.kind === "transit") {
      // The driver may already be stopped. Give cleanup one bounded retry now
      // rather than depending on another location batch or a page replay.
      await this.deps.effects.run([{ kind: "cancel-session-alerts", sessionId: ack.sessionId }]);
    }
    const ended: SessionEnded = {
      sessionId: ack.sessionId,
      finalStatus: ack.finalStatus,
      revision: ack.finalRevision,
    };
    if (origin === "session") {
      this.deps.bridge.send(
        "session.stopped",
        { sessionId: ended.sessionId, finalStatus: ended.finalStatus, revision: ended.revision },
        { sessionId: ended.sessionId },
      );
    }
    try {
      this.deps.onSessionEnded?.(ended);
    } catch {
      this.deps.diagnostics.record("typed.error", { scope: "session-ended" });
    }
    return ended;
  }

  /** Retry alert cancellation immediately. Only location has an undo window. */
  private async recoverArrival(session: MobileNavigationSession, now: number): Promise<void> {
    const releaseAt = locationReleaseAtMs(session);
    const effects: SessionEffect[] = [{ kind: "reconcile-surface" }];
    if (session.kind === "transit")
      effects.push({ kind: "cancel-session-alerts", sessionId: session.sessionId });
    if (releaseAt !== null && releaseAt <= now) effects.push({ kind: "stop-location" });
    else this.scheduleLocationRelease(session, now);
    await this.deps.effects.run(effects);
  }

  /**
   * Arranges for the location stream to stop when an arrived session's release
   * window closes. The timer is the prompt path where JavaScript timers run: in
   * the foreground, and on iOS while background location keeps the app running.
   * Android pauses a backgrounded app's JavaScript timers even under a
   * foreground service, so there the release comes from the next batch, which
   * Android's profiles guarantee by requesting updates on time with no distance
   * filter. A process that dies first is covered the same way, or by recovery
   * when the app opens.
   */
  private scheduleLocationRelease(session: MobileNavigationSession, now: number): void {
    const releaseAt = locationReleaseAtMs(session);
    // An undo made the trip active again, so a pending release has nothing to do.
    if (releaseAt === null && session.status === "active") {
      this.cancelLocationRelease?.();
      this.cancelLocationRelease = null;
    }
    if (releaseAt === null || releaseAt <= now) return;
    this.cancelLocationRelease?.();
    const schedule = this.deps.schedule ?? scheduleWithTimer;
    this.cancelLocationRelease = schedule(() => {
      this.cancelLocationRelease = null;
      void this.releaseLocationIfDue(session.sessionId);
    }, releaseAt - now);
  }

  /**
   * Stops the stream for this arrived session if its window has closed. An undo
   * since then made it active again, and an end or a new trip made it a
   * different row; both leave the stream to whoever owns it now.
   */
  private releaseLocationIfDue(sessionId: string): Promise<void> {
    return this.queue.run(async () => {
      try {
        const now = this.deps.clock();
        const session = await this.deps.repository.loadActive(now);
        if (session?.sessionId !== sessionId) return;
        if (session.status === "arrived") await this.recoverArrival(session, now);
      } catch {
        this.deps.diagnostics.record("typed.error", { scope: "location-release" });
      }
    });
  }

  /**
   * Commits a mutation of a trip that is under way. The cadence of positions
   * follows what the trip has become, and time alone can change it, so it is
   * compared with what the last commit wanted. A change is a profile update on
   * the one existing stream, never a second one. On Android a running stream is
   * not restarted while the app is in the background; the session's cadence is
   * applied when the app is next opened. An arrival keeps the stream as it is
   * until it is released.
   */
  private async commit(
    current: MobileNavigationSession,
    { session, effects = [] }: ProcessorMutation,
    now: number,
  ): Promise<CommitResult> {
    const profile = profileForSession(session, now);
    const changed =
      session.status === "active" && profile !== profileForSession(current, current.updatedAtMs);
    const committed = await this.deps.repository.compareAndSwap(
      current.sessionId,
      current.revision,
      () => ({
        session,
        effects: changed ? [...effects, { kind: "update-location-profile", profile }] : effects,
      }),
    );
    if (committed.ok) this.scheduleLocationRelease(committed.session, now);
    return committed;
  }

  /** Resolves once every queued operation has settled. */
  async settle(): Promise<void> {
    await this.queue.drain();
  }
}
