import { type NotificationSettings, readNotificationSettings } from "../attention-notifications";
import type { KeyRule, Reading } from "../attention-observations";
import type { Probe } from "../operations-sweep";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

const UNCONFIGURED = "notifications-unconfigured";
const UNCONFIGURED_RULE: KeyRule = { raiseAfter: 1, clearAfter: 1 };

/** Bad when notifications are on and neither mail nor a webhook can deliver them. */
export function notificationReadings(settings: NotificationSettings): Reading[] {
  const delivers = (settings.mailConfigured && settings.email) || settings.webhookUrl !== null;
  if (settings.severity === "off" || delivers)
    return [{ key: UNCONFIGURED, kind: "good", rule: UNCONFIGURED_RULE }];
  return [
    {
      key: UNCONFIGURED,
      kind: "bad",
      rule: UNCONFIGURED_RULE,
      item: operationsItem(UNCONFIGURED, "info", OPERATIONS_ITEM_TEXT[UNCONFIGURED]()),
    },
  ];
}

/**
 * The probe that raises `notifications-unconfigured`. Settings that cannot be
 * read, such as an undecryptable webhook URL, give no reading.
 */
export function createNotificationProbe(
  deps: { settings?: () => Promise<NotificationSettings> } = {},
): Probe {
  const settings = deps.settings ?? readNotificationSettings;
  return {
    name: "notifications",
    prefixes: [UNCONFIGURED],
    async run() {
      let current: NotificationSettings;
      try {
        current = await settings();
      } catch {
        return { readings: [], gone: [] };
      }
      return { readings: notificationReadings(current), gone: [] };
    },
  };
}
