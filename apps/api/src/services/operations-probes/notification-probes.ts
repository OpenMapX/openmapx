import { db } from "../../db";
import { adminRecipients } from "../admin-recipients";
import { type NotificationSettings, readNotificationSettings } from "../attention-notifications";
import type { KeyRule, Reading } from "../attention-observations";
import type { Probe } from "../operations-sweep";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./item-text";

const UNCONFIGURED = "notifications-unconfigured";
const UNCONFIGURED_RULE: KeyRule = { raiseAfter: 1, clearAfter: 1 };

/** Bad when notifications are on and neither mail to an administrator nor a webhook can deliver them. */
export function notificationReadings(
  settings: NotificationSettings,
  recipients: readonly unknown[],
): Reading[] {
  const mail = settings.mailConfigured && settings.email && recipients.length > 0;
  const delivers = mail || settings.webhookUrl !== null;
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
 * The probe that raises `notifications-unconfigured`. Settings or administrators
 * that cannot be read, such as an undecryptable webhook URL, give no reading.
 */
export function createNotificationProbe(
  deps: {
    settings?: () => Promise<NotificationSettings>;
    recipients?: typeof adminRecipients;
  } = {},
): Probe {
  const settings = deps.settings ?? readNotificationSettings;
  const recipients = deps.recipients ?? adminRecipients;
  return {
    name: "notifications",
    prefixes: [UNCONFIGURED],
    async run({ now }) {
      try {
        const readings = notificationReadings(await settings(), await recipients(db, now));
        return { readings, gone: [] };
      } catch {
        return { readings: [], gone: [] };
      }
    },
  };
}
