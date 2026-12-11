import type postgres from "postgres";

export const NOTIFICATION_DELAY_MS = 300_000;

export type NotificationChannel = "email" | "webhook";

const DELIVERY_FAILING = "notification-delivery-failing";

/** Both channels, except a failing channel's own alert; reads no setting. */
export function channelsFor(key: string): Array<NotificationChannel> {
  return (["email", "webhook"] as const).filter(
    (channel) => key !== `${DELIVERY_FAILING}:${channel}`,
  );
}

/**
 * A raise is identified by the item's raise time and severity, so a replayed
 * raise writes no second row. An escalation keeps the raise time, so it adds
 * the time it was written: each escalation of a still-open item is an
 * occurrence of its own, and the dispatcher's daily rate rule de-duplicates.
 */
export function notificationOccurrence(item: {
  raisedAt: string;
  severity: string;
  escalatedAt?: string;
}): string {
  const base = `${item.raisedAt}|${item.severity}`;
  return item.escalatedAt ? `${base}|${item.escalatedAt}` : base;
}

/** Uses the raising transaction's savepoint; a canceled occurrence can be raised again. */
export async function enqueueNotifications(
  sql: Pick<postgres.Sql, "unsafe">,
  item: {
    key: string;
    severity: "warning" | "critical";
    raisedAt: string;
    escalatedAt?: string;
  },
  channels: ReadonlyArray<NotificationChannel>,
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
