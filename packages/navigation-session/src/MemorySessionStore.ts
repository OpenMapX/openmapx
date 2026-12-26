import type { MobileNavigationSession, MobileTerminalAck } from "@openmapx/core/navigation";
import {
  type CommitResult,
  type NavigationSessionStore,
  type SessionEffect,
  type SessionMutation,
  sessionEndEffects,
  TERMINAL_SESSION_STATUSES,
} from "./sessionStore";

/** A trip that lives in the memory of the page that guides it. */
export class MemorySessionStore implements NavigationSessionStore {
  private session: MobileNavigationSession | null = null;
  private ack: MobileTerminalAck | null = null;

  constructor(readonly instance: string) {}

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
    this.session = session;
    return { ok: true, session, effects: [] };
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
    this.session = null;
    return { ack: this.ack, effects: sessionEndEffects(sessionId) };
  }
}
