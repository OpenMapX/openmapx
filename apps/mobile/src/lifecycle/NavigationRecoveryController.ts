import type { MobileNavigationSession } from "@openmapx/core/navigation";
import type { LocationPermissionState } from "../location/LocationDriver";
import type { LocationProfileKind } from "../location/profiles";
import type { SerialExecutor } from "../navigation/serialExecutor";
import { profileForSession } from "../navigation/sessionProfile";
import type { AppVisibility } from "./useAppLifecycle";

/**
 * A system prompt may take focus while a prepared trip is starting. Allow
 * that visibility change without interrupting the permission flow.
 * A preparation older than this was abandoned: its
 * page reloaded or died before it could ask for the start.
 */
export const PREPARING_GRACE_MS = 5 * 60_000;

export type RecoveryEvent =
  | "session-started"
  | "session-ended"
  | "session-quarantined"
  | "permission-lost"
  | "resume-required";

export type RecoveryInspection =
  | { kind: "none" }
  | { kind: "quarantined" }
  | { kind: "active"; session: MobileNavigationSession };

export interface RecoverySessionStore {
  inspect(nowMs: number): Promise<RecoveryInspection>;
}

/**
 * How recovery ends a session: through the coordinator's one terminal path,
 * so the page, the shell state and keep-awake hear about it like any other
 * end. Each call takes the coordinator's queue, so it is made between, never
 * inside, this controller's own steps on the shared executor.
 */
export interface RecoverySessions {
  /** Ends the session if it is finished; keeps an arrival for the page until it is completed or expires. */
  closeFinished(sessionId: string): Promise<"ended" | "kept" | "active" | "gone">;
  /** Ends the session the user chose to end. */
  stop(sessionId: string): Promise<boolean>;
}

export interface RecoveryDriver {
  permission(): Promise<LocationPermissionState>;
  running(): Promise<boolean>;
  start(
    profile: LocationProfileKind,
    permissionMode: MobileNavigationSession["permissionMode"],
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface NavigationRecoveryDeps {
  store: RecoverySessionStore;
  sessions: RecoverySessions;
  driver: RecoveryDriver;
  stopAudio(): Promise<void>;
  ownsDeviceWork?(): Promise<boolean>;
  clearAlerts(): Promise<void>;
  recoverAlerts?(sessionId: string, running: boolean): Promise<void>;
  clearSurface?(): Promise<void>;
  reconcileSurface?(): Promise<void>;
  isAppActive(): boolean;
  isStartPromptOpen?(): boolean;
  now(): number;
  executor: SerialExecutor;
}

/**
 * Reconciles a session that outlived its process or the app's visibility.
 *
 * This controller cannot create or mutate a route. It can only reconcile an
 * already-active durable session, explicitly restart its one location stream,
 * ask the coordinator to end it, and release device resources nothing owns.
 * The shell never resumes tracking on its own: restarting a stream the system
 * stopped is the user's decision (`resume`).
 */
export class NavigationRecoveryController {
  constructor(private readonly deps: NavigationRecoveryDeps) {}

  async reconcile(visibility: AppVisibility): Promise<RecoveryEvent> {
    // Android permission activities can background the app while session.start
    // owns the queue. Only disregard that transition if the app came back.
    const duringPrompt = this.deps.isStartPromptOpen?.();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const step = await this.deps.executor.run(() =>
        this.reconcileNow(duringPrompt && this.deps.isAppActive() ? "active" : visibility),
      );
      if (typeof step === "string") return step;
      // Undone back to an active trip since it was read: look again, once.
      if ((await this.deps.sessions.closeFinished(step.close)) !== "active") break;
    }
    // Ended, kept as an arrival for the page, or already gone: guidance is over.
    return "session-ended";
  }

  resume(): Promise<RecoveryEvent> {
    return this.deps.executor.run<RecoveryEvent>(async () => {
      const inspected = await this.deps.store.inspect(this.deps.now());
      // An arrival owns its location until its release window closes.
      if (inspected.kind === "active" && inspected.session.status !== "active") {
        return "session-ended";
      }
      if (inspected.kind !== "active") {
        await this.cleanupDeviceWork();
        return inspected.kind === "quarantined" ? "session-quarantined" : "session-ended";
      }
      if (!this.deps.isAppActive()) return "resume-required";

      const permission = await this.deps.driver.permission();
      if (!permissionAllows(inspected.session, permission)) {
        await this.cleanupDeviceWork();
        return "permission-lost";
      }

      await this.deps.driver.start(
        profileForSession(inspected.session, this.deps.now()),
        inspected.session.permissionMode,
      );
      await this.recoverGuidance(inspected.session, true);
      return "session-started";
    });
  }

  async end(): Promise<RecoveryEvent> {
    const inspected = await this.deps.executor.run(() => this.deps.store.inspect(this.deps.now()));
    if (inspected.kind === "active") await this.deps.sessions.stop(inspected.session.sessionId);
    await this.deps.executor.run(async () => {
      // Whatever is still running belongs to no session now.
      if ((await this.deps.store.inspect(this.deps.now())).kind !== "active") {
        await this.cleanupDeviceWork();
      }
    });
    return "session-ended";
  }

  /** One step on the executor: an outcome, or a session the coordinator has to close. */
  private async reconcileNow(
    visibility: AppVisibility,
  ): Promise<RecoveryEvent | { close: string }> {
    const now = this.deps.now();
    const inspected = await this.deps.store.inspect(now);
    if (inspected.kind !== "active") {
      await this.cleanupDeviceWork();
      return inspected.kind === "quarantined" ? "session-quarantined" : "session-ended";
    }

    const { session } = inspected;
    if (session.status === "preparing" && session.expiresAtMs > now && preparing(session, now)) {
      // Nothing is guided yet, and the page that prepared it is still on its way to the start.
      return "session-ended";
    }
    if (session.status !== "active" || session.expiresAtMs <= now) {
      return { close: session.sessionId };
    }

    const permission = await this.deps.driver.permission();
    if (!permissionAllows(session, permission)) {
      await this.cleanupDeviceWork();
      return "permission-lost";
    }

    const running = await this.deps.driver.running();
    const suspended = session.permissionMode === "foreground-only" && visibility !== "active";
    if (suspended && running) await this.deps.driver.stop();
    const guiding = running && !suspended;
    await this.recoverGuidance(session, guiding);
    return guiding ? "session-started" : "resume-required";
  }

  private async recoverGuidance(session: MobileNavigationSession, running: boolean): Promise<void> {
    if (session.kind === "transit") {
      await this.deps.recoverAlerts?.(session.sessionId, running).catch(() => undefined);
    }
    if (running) await this.deps.reconcileSurface?.().catch(() => undefined);
    else await this.deps.clearSurface?.().catch(() => undefined);
  }

  private async cleanupDeviceWork(): Promise<void> {
    if (this.deps.ownsDeviceWork && !(await this.deps.ownsDeviceWork())) return;
    // Every cleanup is idempotent and independently attempted. A broken audio
    // module must never prevent location from stopping, and vice versa.
    await Promise.allSettled([
      this.deps.driver.stop(),
      this.deps.stopAudio(),
      this.deps.clearAlerts(),
      this.deps.clearSurface?.(),
    ]);
  }
}

function preparing(session: MobileNavigationSession, now: number): boolean {
  const age = now - session.startedAtMs;
  return age >= 0 && age < PREPARING_GRACE_MS;
}

function permissionAllows(
  session: MobileNavigationSession,
  permission: LocationPermissionState,
): boolean {
  if (session.permissionMode === "background") return permission === "background";
  return permission === "foreground" || permission === "background";
}
