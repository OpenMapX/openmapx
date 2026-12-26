import type { MobileNavigationSession, MobileTerminalAck } from "@openmapx/core/navigation";
import {
  type CommitResult,
  type NavigationSessionStore,
  type ScheduledAlert,
  type ScheduledAlertInput,
  type SessionEffect,
  type SessionMutation,
  sessionEndEffects,
  TERMINAL_SESSION_STATUSES,
} from "./sessionStore";

const MAX_COMMANDS = 256;

/**
 * A trip that lives in the memory of the page that guides it. What of it
 * survives a reload is up to the host, which reads `current` after a commit.
 */
export class MemorySessionStore implements NavigationSessionStore {
  private ack: MobileTerminalAck | null = null;
  private alerts: ScheduledAlert[] = [];
  private readonly commands = new Map<string, unknown>();

  constructor(
    readonly instance: string,
    private session: MobileNavigationSession | null = null,
  ) {}

  get current(): MobileNavigationSession | null {
    return this.session;
  }

  async ownsDeviceWork(): Promise<boolean> {
    return true;
  }

  async loadActive(): Promise<MobileNavigationSession | null> {
    return this.session;
  }

  async readTerminalAck(sessionId: string): Promise<MobileTerminalAck | null> {
    return this.ack?.sessionId === sessionId ? this.ack : null;
  }

  async createPreparing(session: MobileNavigationSession): Promise<CommitResult> {
    if (this.session && !TERMINAL_SESSION_STATUSES.has(this.session.status)) {
      return { ok: false, code: "session-active" };
    }
    this.replace(session);
    return { ok: true, session, effects: [] };
  }

  async commitCarStart(
    previous: MobileNavigationSession | null,
    active: MobileNavigationSession,
    valid: () => boolean,
    nowMs: number,
  ): Promise<boolean> {
    if (this.session?.sessionId !== previous?.sessionId) return false;
    if (this.session?.revision !== previous?.revision || !valid()) return false;
    if (previous) await this.terminate(previous.sessionId, "stopped", nowMs);
    this.replace(active);
    return true;
  }

  async compareAndSwap(
    sessionId: string,
    expectedRevision: number,
    mutate: (current: MobileNavigationSession) => SessionMutation,
  ): Promise<CommitResult> {
    const { session } = this;
    if (!session) return { ok: false, code: "no-active-session" };
    if (session.sessionId !== sessionId || session.revision !== expectedRevision) {
      return { ok: false, code: "revision-conflict" };
    }
    const mutation = mutate(session);
    if (mutation.session.sessionId !== sessionId) {
      throw new Error("a mutation must not change the session identity");
    }
    if (mutation.session.revision !== expectedRevision + 1) {
      throw new Error("a committed mutation must advance the revision by exactly one");
    }
    this.session = mutation.session;
    return { ok: true, session: mutation.session, effects: mutation.effects ?? [] };
  }

  async terminate(
    sessionId: string,
    finalStatus: MobileTerminalAck["finalStatus"],
    nowMs: number,
  ): Promise<{ ack: MobileTerminalAck | null; effects: SessionEffect[] }> {
    const { session } = this;
    if (session?.sessionId !== sessionId) return { ack: null, effects: [] };
    this.ack = {
      sessionId,
      kind: session.kind,
      finalStatus,
      finalRevision: session.revision,
      completedAtMs: nowMs,
    };
    this.replace(null);
    return { ack: this.ack, effects: sessionEndEffects(sessionId) };
  }

  async rememberCommand(
    messageId: string,
    _sessionId: string | null,
    response: unknown,
  ): Promise<void> {
    this.commands.set(messageId, response);
    const [oldest] = this.commands.keys();
    if (this.commands.size > MAX_COMMANDS && oldest !== undefined) this.commands.delete(oldest);
  }

  async lookupCommand(messageId: string): Promise<unknown | null> {
    return this.commands.get(messageId) ?? null;
  }

  async listScheduledAlerts(sessionId: string): Promise<ScheduledAlert[]> {
    return this.session?.sessionId === sessionId ? this.alerts : [];
  }

  async replaceScheduledAlerts(
    { sessionId, revision }: Pick<MobileNavigationSession, "sessionId" | "revision">,
    alerts: readonly ScheduledAlertInput[],
  ): Promise<boolean> {
    if (this.session?.sessionId !== sessionId || this.session.revision !== revision) return false;
    this.alerts = alerts.map((alert) => ({ ...alert, state: "scheduled" }));
    return true;
  }

  async invalidateScheduledAlerts(sessionId: string): Promise<void> {
    if (this.session?.sessionId === sessionId) this.alerts = [];
  }

  private replace(session: MobileNavigationSession | null): void {
    this.session = session;
    this.alerts = [];
  }
}
