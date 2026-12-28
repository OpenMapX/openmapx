import type { AlertPort } from "../effects";
import type { NavigationSessionStore, ScheduledAlertStore } from "../sessionStore";
import { alertHasChanged, computeAlightAlert, MIN_LEAD_MS } from "./AlightAlertPolicy";
import { alightAlertCopy } from "./alightAlertCopy";
import type { NotificationScheduler } from "./NotificationScheduler";
import { isOpenMapXNotificationId } from "./notificationIds";

export interface AlertPortDeps {
  repository: NavigationSessionStore & ScheduledAlertStore;
  scheduler: NotificationScheduler;
  now: () => number;
  isAvailable: () => boolean;
  canSchedule: () => boolean;
}

// Separate runtimes have separate executors. Limit repairs so continuous
// updates cannot indefinitely block stopping guidance on this executor.
const MAX_ATTEMPTS = 4;

/**
 * The session determines what we want, Expo tells us what it holds, and the
 * alert table records only acknowledged requests, so that one the platform no
 * longer holds is known to have been shown.
 */
export function createAlertPort(deps: AlertPortDeps): AlertPort & {
  clear(): Promise<void>;
} {
  const { repository, scheduler, now } = deps;

  const reconcile = async (sessionId: string | undefined, clear: boolean) => {
    let writtenId: string | undefined;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const session = await repository.loadActive(now());
      if (sessionId !== undefined && session?.sessionId !== sessionId) {
        // A late completion can outlive the session and its rows. Only the
        // identifier we wrote belongs to us once a successor is active.
        if (writtenId) await scheduler.cancel(writtenId);
        if (session || attempt > 0) return;
      }
      if (!clear && session?.kind !== "transit") return;
      const recorded = session ? await repository.listScheduledAlerts(session.sessionId) : [];
      try {
        const pending = (await scheduler.pending()).filter(
          ({ alertId }) => isOpenMapXNotificationId(alertId) && alertId.startsWith("omx-alight-"),
        );
        if (!pending.length && !session) return;
        const current = await repository.loadActive(now());
        if (current?.sessionId !== session?.sessionId) {
          if (writtenId) await scheduler.cancel(writtenId);
          return;
        }
        // A filtered-out successor still owns its OS requests.
        if (!current && !(await repository.ownsDeviceWork())) return;
        // A cancellation for a prior revision (e.g. arrival followed by undo)
        // must yield to the new desired state. Recovery clear has no trip ID.
        if (current?.revision !== session?.revision) {
          if (sessionId === undefined) return;
          clear = false;
          continue;
        }
        // A request that is due and no longer held by the platform has been shown.
        const delivered = recorded.find(
          (row) =>
            row.triggerAtMs <= now() && !pending.some(({ alertId }) => alertId === row.alertId),
        );
        const desired =
          !clear && session?.kind === "transit" && deps.isAvailable()
            ? computeAlightAlert(
                session,
                now(),
                alightAlertCopy(session.locale),
                pending,
                delivered,
              )
            : null;

        const held = pending.find(({ alertId }) => alertId === desired?.id);
        const replace = alertHasChanged(held, desired);
        // Suspended guidance may keep a confirmed backup, but must never
        // arm a new one until the rider resumes.
        const canSchedule = deps.canSchedule();
        let keep = desired && (canSchedule || !replace);
        let mutated = false;
        for (const { alertId } of pending) {
          if (!keep || alertId !== desired?.id) {
            await scheduler.cancel(alertId);
            mutated = true;
          }
        }
        if (!session) return;
        if (
          keep &&
          desired &&
          canSchedule &&
          (replace || held?.title !== desired.title || held.body !== desired.body)
        ) {
          // A copy change must never disarm an imminent request.
          if (
            desired.triggerAtMs - now() >= MIN_LEAD_MS &&
            deps.canSchedule() &&
            deps.isAvailable()
          ) {
            await scheduler.schedule(desired);
            writtenId = desired.id;
            mutated = true;
            if (!deps.canSchedule() || !deps.isAvailable()) {
              await scheduler.cancel(desired.id);
              keep = false;
            }
          } else if (replace) {
            if (held) {
              await scheduler.cancel(held.alertId);
              mutated = true;
            }
            keep = false;
          }
        }
        const receipt =
          keep && desired
            ? { alertId: desired.id, legIndex: desired.legIndex, triggerAtMs: desired.triggerAtMs }
            : clear
              ? null
              : delivered;
        const previous = recorded[0];
        if (
          !mutated &&
          (receipt
            ? recorded.length === 1 &&
              previous?.state === "scheduled" &&
              previous.alertId === receipt.alertId &&
              previous.triggerAtMs === receipt.triggerAtMs &&
              previous.legIndex === receipt.legIndex
            : !recorded.length)
        )
          return;

        if (await repository.replaceScheduledAlerts(session, receipt ? [receipt] : [], now()))
          return;
        if (sessionId === undefined) return;
        clear = false;
      } catch (error) {
        // What is still to come is no longer confirmed, what was due stays on record:
        // without it the rider would be reminded of the same stop again.
        if (session)
          await repository.replaceScheduledAlerts(
            session,
            recorded.filter((row) => row.triggerAtMs <= now()),
            now(),
          );
        throw error;
      }
    }
    // Never claim that a device request is armed when we couldn't confirm
    // ownership. The next coordinator event will read Expo again.
    if (sessionId) {
      await repository.invalidateScheduledAlerts(sessionId);
      if (writtenId && (await repository.loadActive(now()))?.sessionId !== sessionId) {
        await scheduler.cancel(writtenId);
        return;
      }
    }
    throw new Error("Alert ownership changed during reconciliation");
  };

  return {
    reconcile: (sessionId) => reconcile(sessionId, false),
    cancelSession: (sessionId) => reconcile(sessionId, true),
    clear: () => reconcile(undefined, true),
  };
}
