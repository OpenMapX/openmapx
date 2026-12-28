import { isActiveRequestStatus, shortRequestId } from "@openmapx/core/privacy";
import { resolveLocale } from "@openmapx/i18n";
import { and, asc, eq, exists, gt, inArray, isNull, lt, lte, notIlike, or, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/index.js";
import { PRIVACY_ADMIN_NOTIFICATION_TEMPLATES } from "../db/privacy-schema.js";
import {
  attentionItem,
  dataSubjectRequest,
  dataSubjectRequestEvent,
  dataSubjectRequestNotification,
  user,
} from "../db/schema.js";
import { processLogger } from "../process-logger.js";
import { activeAdminRecipient } from "../services/admin-recipients.js";
import { raiseAttention } from "../services/attention.js";
import { failedDelivery, NOTIFICATION_MAX_ATTEMPTS } from "../services/attention-notifications.js";
import { sendMail } from "../utils/email.js";
import { privacyRequestEmail } from "../utils/emailTemplates.js";
import { errorNameCode } from "./error-name-code.js";
import { idempotencyFingerprint } from "./idempotency.js";
import { deadlineOccurrence } from "./notification-outbox.js";

function safeErrorCode(error: unknown): string {
  return errorNameCode(error, "NOTIFICATION_DELIVERY_FAILED");
}

export interface PrivacyNotificationDispatcherOptions {
  database?: typeof defaultDb;
  now?: () => Date;
  batchSize?: number;
  /** A `sending` row whose claim (`updatedAt`) is older than this is treated
   * as interrupted: requeued, then failed once attempts are exhausted.  Keep it
   * well above the longest possible send (provider timeouts are 30 s). */
  staleSendingMs?: number;
  send?: typeof sendMail;
}

type Mail = typeof dataSubjectRequestNotification.$inferSelect;

/**
 * Claimed mails that were accepted but not yet recorded as sent. While this
 * process runs, only the recording is repeated.
 */
const accepted = new Map<Mail, Date>();

const MAIL_FAILED = "privacy-mail-failed";
const caseLink = (requestId: string) => `/admin/privacy?case=${requestId}`;

/** Removes the notices whose case was deleted; only their link names it. */
export async function forgetFailedMails(database: typeof defaultDb): Promise<void> {
  await database
    .delete(attentionItem)
    .where(
      and(
        eq(attentionItem.code, MAIL_FAILED),
        sql`not exists (select 1 from ${dataSubjectRequest} where ${caseLink("")}::text || ${dataSubjectRequest.id} = ${attentionItem.action}->>'href')`,
      ),
    );
}

/**
 * Tells the administrators which case has a mail that will not be sent again.
 * False when that failed. The alert can leave this server, so its key names
 * the mail only by a digest; it is one for all recipients of a reminder.
 */
async function raiseMailFailed(
  database: typeof defaultDb,
  { requestId, template, occurrenceKey }: Mail,
  lastErrorCode: string,
): Promise<boolean> {
  const mail = `email “${template}” for case ${shortRequestId(requestId)}`;
  const outcome =
    lastErrorCode === "DELIVERY_INTERRUPTED"
      ? `OpenMapX could not confirm the delivery of the ${mail} and does not send it again.`
      : `The ${mail} failed for a day and is not sent again (${lastErrorCode}).`;
  try {
    await raiseAttention(
      {
        key: `${MAIL_FAILED}:${idempotencyFingerprint([requestId, template, occurrenceKey])}`,
        severity: "warning",
        source: "privacy",
        clearance: "acknowledge",
        code: MAIL_FAILED,
        title: "An email about a privacy request may not have arrived",
        detail: `${outcome} Check the email settings and the deadline of the case. If the email was meant for the person who made the request, inform them another way.`,
        action: { label: "Open privacy requests", href: caseLink(requestId) },
      },
      database,
    );
    return true;
  } catch (error) {
    processLogger.warn(
      { code: errorNameCode(error, "ATTENTION_FAILED") },
      "Could not raise the attention item for a failed privacy email",
    );
    return false;
  }
}

/** Whether the case still is as the mail says. The mail can have waited for a day. */
function stillTrue(
  mail: Mail,
  request: Pick<typeof dataSubjectRequest.$inferSelect, "status" | "dueAt"> & {
    statusChangedSince: unknown;
  },
): boolean {
  switch (mail.template) {
    case "admin_deadline":
      return (
        isActiveRequestStatus(request.status) &&
        mail.occurrenceKey === deadlineOccurrence(request.dueAt)
      );
    case "extension":
      return isActiveRequestStatus(request.status);
    case "waiting_on_requester":
    case "completed":
    case "refused":
      // These templates are named after the status they tell of.
      return request.status === mail.template && !request.statusChangedSince;
    default:
      return true;
  }
}

/**
 * Deliver a bounded batch from the durable outbox.  Claiming uses a compare-
 * and-set update, and only a generic template is sent after the subject email
 * is looked up.  No request ID, archive link or case payload is put in mail.
 * A failed send is repeated as patiently as an operations alert. Delivery is
 * at least once: a mail can arrive again after an interruption.
 */
export async function dispatchPrivacyNotifications(
  options: PrivacyNotificationDispatcherOptions = {},
): Promise<{ sent: number; retried: number; failed: number; canceled: number }> {
  const database = options.database ?? defaultDb;
  const now = options.now ?? (() => new Date());
  const batchSize = options.batchSize ?? 16;
  const staleSendingMs = options.staleSendingMs ?? 15 * 60_000;
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 100 ||
    !Number.isSafeInteger(staleSendingMs) ||
    staleSendingMs < 60_000 ||
    staleSendingMs > 86_400_000
  )
    throw new Error("invalid notification dispatcher bounds");
  let sent = 0;
  let retried = 0;
  let failed = 0;
  let canceled = 0;
  const due = () =>
    and(
      inArray(dataSubjectRequestNotification.status, ["pending", "retryable"]),
      or(
        isNull(dataSubjectRequestNotification.nextAttemptAt),
        lte(dataSubjectRequestNotification.nextAttemptAt, now()),
      ),
    );
  /**
   * Records the result of this claim. A send can outlast its claim; the mail
   * then belongs to a later attempt, whose result counts. Returns the number
   * of recorded results: 1, or 0 for such a late one.
   */
  const finish = async (
    claim: Mail,
    values: Partial<typeof dataSubjectRequestNotification.$inferInsert>,
  ) => {
    const recorded = await database
      .update(dataSubjectRequestNotification)
      .set({ ...values, updatedAt: now() })
      .where(
        and(
          eq(dataSubjectRequestNotification.id, claim.id),
          eq(dataSubjectRequestNotification.attempts, claim.attempts),
          eq(dataSubjectRequestNotification.status, "sending"),
        ),
      )
      .returning({ id: dataSubjectRequestNotification.id });
    return recorded.length;
  };
  const cancel = async (claim: Mail, lastErrorCode: string) => {
    canceled += await finish(claim, { status: "canceled", lastErrorCode });
  };
  const recordAccepted = async () => {
    for (const [claim, sentAt] of accepted) {
      sent += await finish(claim, { status: "sent", sentAt, lastErrorCode: null });
      accepted.delete(claim);
    }
  };
  // The notice comes first: when the row cannot be written after it, the claim
  // goes stale, and the next one repeats the notice under the same key.
  const giveUp = async (claim: Mail, lastErrorCode: string) => {
    if (!(await raiseMailFailed(database, claim, lastErrorCode))) return;
    failed += await finish(claim, { status: "failed", nextAttemptAt: null, lastErrorCode });
  };
  await recordAccepted();
  // A claim is a durable `sending` row; if the process died or a query threw
  // before the terminal update, nothing else would ever move it on.  The
  // `status = 'sending'` guard keeps the update atomic against a live
  // dispatcher's terminal write and against other instances' sweeps.
  await database
    .update(dataSubjectRequestNotification)
    .set({
      status: "retryable",
      nextAttemptAt: now(),
      lastErrorCode: "DELIVERY_INTERRUPTED",
      updatedAt: now(),
    })
    .where(
      and(
        eq(dataSubjectRequestNotification.status, "sending"),
        lt(dataSubjectRequestNotification.updatedAt, new Date(now().getTime() - staleSendingMs)),
      ),
    );
  const candidates = await database
    .select({ id: dataSubjectRequestNotification.id })
    .from(dataSubjectRequestNotification)
    .where(due())
    .orderBy(asc(dataSubjectRequestNotification.createdAt))
    .limit(batchSize);
  for (const candidate of candidates) {
    const [claimed] = await database
      .update(dataSubjectRequestNotification)
      .set({
        status: "sending",
        attempts: sql`${dataSubjectRequestNotification.attempts} + 1`,
        updatedAt: now(),
      })
      .where(and(eq(dataSubjectRequestNotification.id, candidate.id), due()))
      .returning();
    if (!claimed) continue;
    const [recipient] = await database
      .select({
        email: user.email,
        status: dataSubjectRequest.status,
        dueAt: dataSubjectRequest.dueAt,
        // Not the version, which other changes of the case raise too.
        statusChangedSince: exists(
          database
            .select({ id: dataSubjectRequestEvent.id })
            .from(dataSubjectRequestEvent)
            .where(
              and(
                eq(dataSubjectRequestEvent.requestId, dataSubjectRequest.id),
                eq(dataSubjectRequestEvent.eventType, "status_changed"),
                gt(dataSubjectRequestEvent.createdAt, dataSubjectRequestNotification.createdAt),
              ),
            ),
        ),
      })
      .from(dataSubjectRequestNotification)
      .innerJoin(user, eq(dataSubjectRequestNotification.recipientUserId, user.id))
      .innerJoin(
        dataSubjectRequest,
        eq(dataSubjectRequestNotification.requestId, dataSubjectRequest.id),
      )
      .where(
        and(
          eq(dataSubjectRequestNotification.id, candidate.id),
          // The placeholder address of an account from a provider sign-in.
          notIlike(user.email, "%.invalid"),
          PRIVACY_ADMIN_NOTIFICATION_TEMPLATES.some((template) => claimed.template === template)
            ? activeAdminRecipient(now())
            : undefined,
        ),
      )
      .limit(1);
    if (!claimed.recipientUserId || !recipient?.email || claimed.channel !== "email") {
      await cancel(claimed, "RECIPIENT_UNAVAILABLE");
      continue;
    }
    if (!stillTrue(claimed, recipient)) {
      await cancel(claimed, "OUTDATED");
      continue;
    }
    // Interrupted during its last attempt; this claim only ends it.
    if (claimed.attempts > NOTIFICATION_MAX_ATTEMPTS) {
      await giveUp(claimed, "DELIVERY_INTERRUPTED");
      continue;
    }
    try {
      const mail = privacyRequestEmail(claimed.template, resolveLocale(claimed.locale));
      await (options.send ?? sendMail)({
        to: recipient.email,
        ...mail,
        disclosure: {
          userId: claimed.recipientUserId,
          operationCode: `privacy.notification.${claimed.template}`,
          categoryCode: "email-delivery",
          purposeCode: "communications",
          legalBasisCode: "legal-obligation",
          idempotencyKey: `privacy-notification-${claimed.id}`,
        },
      });
    } catch (error) {
      const lastErrorCode = safeErrorCode(error);
      const next = failedDelivery(claimed.attempts, now());
      if (next.status === "failed") await giveUp(claimed, lastErrorCode);
      else
        retried += await finish(claimed, {
          status: "retryable",
          nextAttemptAt: next.dueAt,
          lastErrorCode,
        });
      continue;
    }
    accepted.set(claimed, now());
    await recordAccepted();
  }
  return { sent, retried, failed, canceled };
}

export function createPrivacyNotificationWorker(
  options: PrivacyNotificationDispatcherOptions & { intervalMs?: number } = {},
): {
  start(): void;
  stop(): void;
  runOnce(): Promise<{ sent: number; retried: number; failed: number; canceled: number }>;
  health(): { healthy: boolean; lastRunAt: string | null; lastErrorCode: string | null };
} {
  const intervalMs = options.intervalMs ?? 5_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 250 || intervalMs > 3_600_000)
    throw new Error("invalid notification interval");
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  let started = false;
  let lastRunAt: string | null = null;
  let lastErrorCode: string | null = null;
  const runOnce = async () => {
    if (running) return { sent: 0, retried: 0, failed: 0, canceled: 0 };
    running = true;
    try {
      const result = await dispatchPrivacyNotifications(options);
      lastRunAt = new Date().toISOString();
      lastErrorCode = result.failed > 0 ? "DELIVERY_FAILURES" : null;
      return result;
    } catch (error) {
      lastErrorCode = errorNameCode(error, "DISPATCH_FAILED");
      throw error;
    } finally {
      running = false;
    }
  };
  return {
    start() {
      if (timer) return;
      started = true;
      void runOnce().catch(() => undefined);
      timer = setInterval(() => {
        void runOnce().catch(() => undefined);
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      started = false;
    },
    runOnce,
    health() {
      const fresh =
        !!lastRunAt && Date.now() - Date.parse(lastRunAt) <= Math.max(intervalMs * 2, 1_000);
      return { healthy: started && fresh && !lastErrorCode, lastRunAt, lastErrorCode };
    },
  };
}
