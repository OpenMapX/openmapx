import type {
  AdminAttentionTestNotification,
  AdminOverview,
  AdminSettingsGroup,
  AttentionItem,
} from "@openmapx/core/api-contracts";

export const NOTIFICATION_STATES = [
  "email-only",
  "webhook",
  "test-sent",
  "test-failed",
  "delivery-failing",
  "mail-not-configured",
] as const;
export type NotificationState = (typeof NOTIFICATION_STATES)[number];
const RAISED_AT = "2026-11-25T09:40:00.000Z";

const withWebhook = (state: NotificationState) =>
  state !== "email-only" && state !== "mail-not-configured";

/** The test button's answer in each state; `email-only` keeps the webhook skipped. */
const TEST_RESULTS: Record<NotificationState, AdminAttentionTestNotification> = {
  "email-only": { email: "sent", webhook: "skipped" },
  webhook: { email: "sent", webhook: "sent" },
  "test-sent": { email: "sent", webhook: "sent" },
  "test-failed": { email: "sent", webhook: "failed" },
  "delivery-failing": { email: "failed", webhook: "sent" },
  "mail-not-configured": { email: "skipped", webhook: "skipped" },
};

/** The settings view's operations group, as the API answers it in `state`. */
export function notificationSettingsGroup(state: NotificationState): AdminSettingsGroup {
  const setting = (
    key: string,
    label: string,
    rest: Pick<AdminSettingsGroup["settings"][number], "type" | "value" | "source"> &
      Partial<AdminSettingsGroup["settings"][number]>,
  ): AdminSettingsGroup["settings"][number] => ({
    group: "operations",
    key,
    label,
    secret: false,
    envVar: key.replace(/[A-Z.]/g, (match) => (match === "." ? "_" : `_${match}`)).toUpperCase(),
    envOverride: false,
    ...rest,
  });
  return {
    id: "operations",
    label: "Operations",
    settings: [
      setting("operations.notifySeverity", "Notify about problems", {
        description: "Lowest severity to notify administrators about; Off disables notifications.",
        type: "select",
        options: ["warning", "critical", "off"],
        value: "warning",
        source: "default",
      }),
      setting("operations.notifyEmail", "Email notifications", {
        description:
          "Send operational alerts to active administrators through the configured mail provider.",
        type: "boolean",
        value: true,
        source: "default",
      }),
      setting("operations.notifyWebhookUrl", "Notification webhook URL", {
        description:
          "Optional HTTP or HTTPS endpoint. Stored as a secret; empty disables webhooks.",
        type: "string",
        secret: true,
        // A configured secret is only ever the redaction marker.
        value: withWebhook(state) ? "***" : "",
        source: withWebhook(state) ? "database" : "default",
      }),
      // Only the host sets it.
      setting("operations.watchdog", "Restart unhealthy services", {
        description:
          "Allow the watchdog to restart persistently unhealthy services within its limits.",
        type: "boolean",
        value: true,
        source: "default",
        envOverride: true,
      }),
    ],
    ...(state === "mail-not-configured" ? { notices: ["mail-not-configured" as const] } : {}),
  };
}

export function deliveryFailingItem(): AttentionItem {
  return {
    key: "notification-delivery-failing:email",
    severity: "warning",
    source: "operations",
    title: "Notifications by email are failing",
    detail: null,
    action: { label: "Open notification settings", href: "/admin/settings/notifications" },
    clearance: "condition",
    acknowledgedAt: null,
    raisedAt: RAISED_AT,
    updatedAt: RAISED_AT,
  };
}

export function notificationState(state: string | undefined): NotificationState {
  if (state === undefined || state === "") return "email-only";
  const known = NOTIFICATION_STATES.find((entry) => entry === state);
  if (!known)
    throw new Error(
      `FIXTURE_NOTIFICATIONS_STATE must be one of ${NOTIFICATION_STATES.join(", ")}.`,
    );
  return known;
}

/** The overview the attention fixture starts from: `delivery-failing` adds the email channel's item. */
export function notificationsOverview(state: NotificationState, overview: unknown): AdminOverview {
  const base = overview as AdminOverview;
  return state === "delivery-failing"
    ? { ...base, attention: [...base.attention, deliveryFailingItem()] }
    : base;
}

/**
 * Answers the settings view with the operations group of `state` and the test
 * notification with that state's per-channel outcome.
 */
export function createNotificationsFixture(state: NotificationState, baseSettings: unknown) {
  const groups = (baseSettings as { groups: AdminSettingsGroup[] }).groups.filter(
    (group) => group.id !== "operations",
  );
  return (pathname: string, method: string): { body: object; status?: number } | undefined => {
    if (method === "GET" && pathname === "/api/admin/settings")
      return { body: { groups: [...groups, notificationSettingsGroup(state)] } };
    if (method === "POST" && pathname === "/api/admin/attention/test-notification")
      return { body: TEST_RESULTS[state] };
    return undefined;
  };
}
