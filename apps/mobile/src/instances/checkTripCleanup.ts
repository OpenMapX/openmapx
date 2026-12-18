import { createLocationDriver } from "../location/createLocationDriver";
import { ExpoNotificationScheduler } from "../notifications/ExpoNotificationScheduler";
import { isOpenMapXNotificationId } from "../notifications/notificationIds";

/**
 * Called under the navigation executor with no active trip. Termination commits
 * before device effects, so verify OS state even after a successful stop. On
 * the next selection attempt there is no trip row left to drive cleanup.
 */
export async function checkTripCleanup(retry: boolean): Promise<boolean> {
  const driver = createLocationDriver();
  const scheduler = new ExpoNotificationScheduler(Date.now);
  const alarms = async () =>
    (await scheduler.pending()).filter(
      ({ alertId }) => isOpenMapXNotificationId(alertId) && alertId.startsWith("omx-alight-"),
    );
  const running = await driver.isRunning();
  const pending = await alarms();
  if (!running && pending.length === 0) return true;
  if (!retry) return false;
  if (running) await driver.stop();
  for (const { alertId } of pending) await scheduler.cancel(alertId);
  return !(await driver.isRunning()) && (await alarms()).length === 0;
}
