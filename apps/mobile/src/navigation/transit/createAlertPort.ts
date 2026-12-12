import type { NotificationScheduler } from "../../notifications/NotificationScheduler";
import { isOpenMapXNotificationId } from "../../notifications/notificationIds";
import type { SessionRepository } from "../../storage/SessionRepository";
import type { AlertPort } from "../effects";
import { alertHasChanged, computeAlightAlert, MIN_LEAD_MS } from "./AlightAlertPolicy";
import { alightAlertCopy } from "./alightAlertCopy";

export interface AlertPortDeps {
  repository: SessionRepository;
  scheduler: NotificationScheduler;
  now: () => number;
  isAvailable: () => boolean;
}

/**
 * The session determines what we want, Expo tells us what it holds, and the
 * alert table records only acknowledged requests for snapshot projection.
 * All three are reconciled on the coordinator's serial executor.
 */
export function createAlertPort(deps: AlertPortDeps): AlertPort & {
  clear(): Promise<void>;
  verify(sessionId: string): Promise<void>;
} {
  const { repository, scheduler, now } = deps;

  const reconcile = async (
    sessionId: string | undefined,
    mode: "schedule" | "verify" | "clear",
  ) => {
    const session = await repository.loadActive(now());
    // Termination deletes the session and its rows before cancellation runs.
    // A delayed cancellation must never clear a successor's alerts.
    if (session && sessionId !== undefined && session.sessionId !== sessionId) return;
    if (mode !== "clear" && session?.kind !== "transit") return;

    const recorded = session ? await repository.listScheduledAlerts(session.sessionId) : [];
    const forget = async () => {
      if (session && recorded.length)
        await repository.replaceScheduledAlerts(session.sessionId, [], now());
    };
    try {
      const pending = (await scheduler.pending()).filter(
        ({ alertId }) => isOpenMapXNotificationId(alertId) && alertId.startsWith("omx-alight-"),
      );
      if (pending.length || session) {
        // Separate runtimes share SQLite, but each process has its own queue.
        // Another process may have started a new trip or undone an arrival
        // while Expo was reading the requests.
        const current = await repository.loadActive(now());
        if (current?.sessionId !== session?.sessionId || current?.revision !== session?.revision)
          return;
      }
      const desired =
        mode !== "clear" && session?.kind === "transit" && deps.isAvailable()
          ? computeAlightAlert(session, now(), alightAlertCopy(session.locale), pending)
          : null;

      const held = pending.find(({ alertId }) => alertId === desired?.id);
      const replace = alertHasChanged(held, desired);
      // Suspended guidance may keep a confirmed backup, but must never arm a
      // new one until the rider resumes. Cancel an obsolete time instead.
      const keep = desired && (mode === "schedule" || !replace);
      for (const { alertId } of pending) {
        if (!keep || alertId !== desired.id) await scheduler.cancel(alertId);
      }
      if (!keep || !session) {
        await forget();
        return;
      }

      const { triggerAtMs } = desired;
      const textChanged = held?.title !== desired.title || held.body !== desired.body;
      if (mode === "schedule" && (replace || textChanged)) {
        // Recheck after asynchronous cleanup. A copy change must never disarm
        // an imminent or already delivering request, nor schedule one in the past.
        if (triggerAtMs - now() >= MIN_LEAD_MS) await scheduler.schedule(desired);
        else if (replace) {
          if (held) await scheduler.cancel(held.alertId);
          await forget();
          return;
        }
      }
      const previous = recorded[0];
      if (
        recorded.length === 1 &&
        previous?.state === "scheduled" &&
        previous.alertId === desired.id &&
        previous.triggerAtMs === triggerAtMs &&
        previous.legIndex === desired.legIndex
      )
        return;
      await repository.replaceScheduledAlerts(
        session.sessionId,
        [{ alertId: desired.id, legIndex: desired.legIndex, triggerAtMs }],
        now(),
      );
    } catch (error) {
      // If the platform cannot confirm the request, never advertise it as armed.
      // Retrying reads the pending requests again, even if a write was interrupted.
      await forget();
      throw error;
    }
  };

  return {
    reconcile: (sessionId) => reconcile(sessionId, "schedule"),
    verify: (sessionId) => reconcile(sessionId, "verify"),
    cancelSession: (sessionId) => reconcile(sessionId, "clear"),
    clear: () => reconcile(undefined, "clear"),
  };
}
