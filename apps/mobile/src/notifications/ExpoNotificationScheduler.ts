import type {
  NotificationScheduler,
  PendingNotification,
  ScheduledNotification,
} from "@openmapx/navigation-session";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

/**
 * `expo-notifications`, restricted to local scheduling.
 *
 * No push token is requested and no remote credential is configured; the module
 * is used purely as a wrapper around the platforms' local alarm APIs.
 */

// Alerts are for a phone in a pocket. Without this, `expo-notifications` also
// shows a banner and plays a sound while the app is open.
Notifications.setNotificationHandler(null);

export const ANDROID_NAVIGATION_CHANNEL = "openmapx-navigation-alerts";

export class ExpoNotificationScheduler implements NotificationScheduler {
  private prepared = false;

  constructor(private readonly now: () => number) {}

  private async prepare(): Promise<void> {
    if (this.prepared || Platform.OS !== "android") {
      this.prepared = true;
      return;
    }
    await Notifications.setNotificationChannelAsync(ANDROID_NAVIGATION_CHANNEL, {
      name: "Navigation alerts",
      importance: Notifications.AndroidImportance.HIGH,
      // A vibration pattern matters here: an alighting alert is often felt
      // rather than seen, because the phone is in a pocket.
      vibrationPattern: [0, 250, 250, 250],
      enableVibrate: true,
      showBadge: false,
    });
    this.prepared = true;
  }

  async schedule(request: ScheduledNotification): Promise<void> {
    await this.prepare();
    if (request.triggerAtMs <= this.now()) throw new Error("notification trigger expired");
    await Notifications.scheduleNotificationAsync({
      identifier: request.id,
      content: {
        title: request.title,
        body: request.body,
        sound: true,
        // Expo returns a relative interval on iOS, not the original absolute
        // trigger. Keep just that timestamp on the local request so recovery
        // can verify a replacement even if we died before acknowledging it.
        data: { triggerAtMs: request.triggerAtMs },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(request.triggerAtMs),
        ...(Platform.OS === "android" ? { channelId: ANDROID_NAVIGATION_CHANNEL } : {}),
      },
    });
  }

  async pending(): Promise<PendingNotification[]> {
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    return scheduled.map(({ identifier, content }) => {
      const time = content.data?.triggerAtMs;
      return {
        alertId: identifier,
        title: content.title ?? "",
        body: content.body ?? "",
        ...(typeof time === "number" && Number.isSafeInteger(time) ? { triggerAtMs: time } : {}),
      };
    });
  }

  async cancel(id: string): Promise<void> {
    await Notifications.cancelScheduledNotificationAsync(id);
  }
}
