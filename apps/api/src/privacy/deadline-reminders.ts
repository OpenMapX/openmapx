import { ACTIVE_REQUEST_STATUSES } from "@openmapx/core/privacy";
import { and, inArray, lte } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import { dataSubjectRequest } from "../db/schema.js";
import { queuePrivacyMail } from "./notification-outbox.js";
import { privacyAlertRecipients } from "./request-service.js";

/** An active request is due soon once its deadline is this close. */
export const DEADLINE_REMINDER_WINDOW_MS = 72 * 60 * 60 * 1_000;

/**
 * Queue one `admin_deadline` reminder per administrator for each active
 * request that is due soon or overdue. The outbox key includes the recipient
 * and the deadline, so every administrator gets one reminder per deadline
 * however often this runs; an extension sets a new deadline, which gets its
 * own reminder. A reminder that was canceled before its delivery, because the
 * case was closed for a while, is queued again. The payload carries no subject
 * content or identifiers.
 */
export async function schedulePrivacyDeadlineReminders(
  input: { database?: typeof defaultDb; now?: Date } = {},
): Promise<{ scheduled: number; recipients: number }> {
  const database = input.database ?? defaultDb;
  const now = input.now ?? new Date();
  const recipients = await privacyAlertRecipients(database, now);
  const requests = await database
    .select({ id: dataSubjectRequest.id, dueAt: dataSubjectRequest.dueAt })
    .from(dataSubjectRequest)
    .where(
      and(
        inArray(dataSubjectRequest.status, [...ACTIVE_REQUEST_STATUSES]),
        lte(dataSubjectRequest.dueAt, new Date(now.getTime() + DEADLINE_REMINDER_WINDOW_MS)),
      ),
    )
    .limit(50_000);
  let scheduled = 0;
  for (const request of requests) {
    if (!recipients.length) break;
    scheduled += await queuePrivacyMail(database, {
      requestId: request.id,
      recipients,
      template: "admin_deadline",
      dueAt: request.dueAt,
      at: now,
    });
  }
  return { scheduled, recipients: recipients.length };
}
