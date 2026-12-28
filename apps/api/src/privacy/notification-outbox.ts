import { defaultLocale, resolveLocale } from "@openmapx/i18n";
import { eq } from "drizzle-orm";
import type { db } from "../db/index.js";
import type { PRIVACY_SUBJECT_NOTIFICATION_TEMPLATES } from "../db/privacy-schema.js";
import { dataSubjectRequestNotification as outbox } from "../db/schema.js";

type SubjectUpdate = Exclude<
  (typeof PRIVACY_SUBJECT_NOTIFICATION_TEMPLATES)[number],
  "acknowledgement"
>;
type Mail = { requestId: string; at: Date } & (
  | ({ recipientUserId: string; locale: string } & (
      | { template: "acknowledgement" }
      | { template: SubjectUpdate; version: number }
    ))
  | ({ recipients: readonly string[] } & (
      | { template: "admin_new_request" }
      | { template: "admin_deadline"; dueAt: Date }
    ))
);

/** Ties a reminder to the deadline it is for. */
export const deadlineOccurrence = (dueAt: Date) => `deadline:${dueAt.toISOString()}`;

/**
 * The caller owns the transaction. A request can return to the same state
 * or acquire a new deadline. Replays of the same occurrence must stay silent,
 * unless its mail was canceled: a reopened case needs its reminder again.
 * The dispatcher resolves the current address at delivery time.
 */
export async function queuePrivacyMail(
  writer: Pick<typeof db, "insert">,
  mail: Mail,
): Promise<number> {
  const recipients = "recipients" in mail ? mail.recipients : [mail.recipientUserId];
  if (!recipients.length) return 0;
  const locale = "locale" in mail ? resolveLocale(mail.locale) : defaultLocale;
  const occurrenceKey =
    "version" in mail
      ? `version:${mail.version}`
      : "dueAt" in mail
        ? deadlineOccurrence(mail.dueAt)
        : "";
  const inserted = await writer
    .insert(outbox)
    .values(
      recipients.map((recipientUserId) => ({
        requestId: mail.requestId,
        recipientUserId,
        template: mail.template,
        channel: "email" as const,
        locale,
        payload: {},
        status: "pending" as const,
        attempts: 0,
        nextAttemptAt: mail.at,
        occurrenceKey,
        createdAt: mail.at,
        updatedAt: mail.at,
      })),
    )
    .onConflictDoUpdate({
      target: [
        outbox.requestId,
        outbox.template,
        outbox.channel,
        outbox.recipientUserId,
        outbox.occurrenceKey,
      ],
      set: {
        status: "pending",
        attempts: 0,
        nextAttemptAt: mail.at,
        lastErrorCode: null,
        updatedAt: mail.at,
      },
      setWhere: eq(outbox.status, "canceled"),
    })
    .returning({ id: outbox.id });
  return inserted.length;
}
