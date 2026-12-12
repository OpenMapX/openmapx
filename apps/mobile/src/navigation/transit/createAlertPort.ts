import type { NotificationScheduler } from "../../notifications/NotificationScheduler";
import { isOpenMapXNotificationId } from "../../notifications/notificationIds";
import type { SessionRepository } from "../../storage/SessionRepository";
import type { AlertPort } from "../effects";
import { alertHasChanged, computeAlightAlert } from "./AlightAlertPolicy";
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
export function createAlertPort(deps: AlertPortDeps): AlertPort & { clear(): Promise<void> } {
  const { repository, scheduler, now } = deps;

  const reconcile = async (sessionId?: string, clear = false) => {
    const session = await repository.loadActive(now());
    // Termination deletes the session and its rows before cancellation runs.
    // A delayed cancellation must never clear a successor's alerts.
    if (session && sessionId !== undefined && session.sessionId !== sessionId) return;
    if (!clear && session?.kind !== "transit") return;

    const recorded = session ? await repository.listScheduledAlerts(session.sessionId) : [];
    const forget = async () => {
      if (session && recorded.length)
        await repository.replaceScheduledAlerts(session.sessionId, [], now());
    };
    try {
      const pending = (await scheduler.pending()).filter(
        ({ alertId }) => isOpenMapXNotificationId(alertId) && alertId.startsWith("omx-alight-"),
      );
      const desired =
        !clear && session?.kind === "transit" && deps.isAvailable()
          ? computeAlightAlert(session, now(), alightAlertCopy(session.locale), pending)
          : null;

      for (const { alertId } of pending) {
        if (alertId !== desired?.id) await scheduler.cancel(alertId);
      }
      if (!desired || !session) {
        await forget();
        return;
      }

      const held = pending.find(({ alertId }) => alertId === desired.id);
      const replace = alertHasChanged(held, desired);
      if (replace) await scheduler.schedule(desired);
      // Small shifts accumulate against the actual trigger, not the latest estimate.
      const triggerAtMs = replace
        ? desired.triggerAtMs
        : (held?.triggerAtMs ?? desired.triggerAtMs);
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
    reconcile: (sessionId) => reconcile(sessionId),
    cancelSession: (sessionId) => reconcile(sessionId, true),
    clear: () => reconcile(undefined, true),
  };
}
