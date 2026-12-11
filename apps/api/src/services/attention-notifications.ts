import {
  type PersonalDataContext,
  removeLinks,
  scrubPersonalData,
} from "@openmapx/core/diagnostics";
import type postgres from "postgres";

export const NOTIFICATION_DELAY_MS = 300_000;
export const NOTIFICATION_RATE_WINDOW_MS = 86_400_000;

export interface NotificationSettings {
  severity: "warning" | "critical" | "off";
  email: boolean;
  webhookUrl: string | null;
  mailConfigured: boolean;
}

/** Delivery settings are read at send time, never while an item is raised. */
export async function readNotificationSettings(): Promise<NotificationSettings> {
  const { resolveSetting } = await import("./settings");
  const { mailConfigured } = await import("../utils/email");
  const [severity, email, webhookUrl, configured] = await Promise.all([
    resolveSetting("operations.notifySeverity"),
    resolveSetting("operations.notifyEmail"),
    resolveSetting("operations.notifyWebhookUrl"),
    mailConfigured(),
  ]);
  return {
    severity: severity as NotificationSettings["severity"],
    email: email as boolean,
    webhookUrl: (webhookUrl as string) || null,
    mailConfigured: configured,
  };
}

export function channelsFor(key: string): Array<"email" | "webhook"> {
  return (["email", "webhook"] as const).filter(
    (channel) => key !== `notification-delivery-failing:${channel}`,
  );
}

export function notificationOccurrence(item: { raisedAt: string; severity: string }): string {
  return `${item.raisedAt}|${item.severity}`;
}

/** Uses the raising transaction's savepoint; a canceled occurrence can be raised again. */
export async function enqueueNotifications(
  sql: Pick<postgres.Sql, "unsafe">,
  item: { key: string; severity: "warning" | "critical"; raisedAt: string },
  channels: ReadonlyArray<"email" | "webhook">,
  now: Date,
): Promise<void> {
  const dueAt = new Date(now.getTime() + NOTIFICATION_DELAY_MS).toISOString();
  const at = now.toISOString();
  for (const channel of channels) {
    await sql.unsafe(
      `INSERT INTO attention_notification
        (attention_key, occurrence, channel, severity, due_at, created_at, updated_at)
      VALUES ($1::text, $2::text, $3::text, $4::text, $5::timestamptz, $6::timestamptz, $6::timestamptz)
      ON CONFLICT (attention_key, occurrence, channel) DO UPDATE
      SET status = 'pending', due_at = EXCLUDED.due_at, attempts = 0,
        sent_at = NULL, last_error_code = NULL,
        created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at
      WHERE attention_notification.status = 'canceled'`,
      [item.key, notificationOccurrence(item), channel, item.severity, dueAt, at],
    );
  }
}

/** Titles are untrusted extension text; no detail is included in notifications. */
export function notificationTitle(title: string, context: PersonalDataContext): string {
  return scrubPersonalData(removeLinks(title), context);
}
