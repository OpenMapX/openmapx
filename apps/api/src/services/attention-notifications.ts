import {
  type PersonalDataContext,
  removeLinks,
  scrubPersonalData,
} from "@openmapx/core/diagnostics";
import { uuidv7 } from "@openmapx/core/ids/uuidv7";
import { createTranslator, defaultLocale } from "@openmapx/i18n";
import { and, asc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db as defaultDb } from "../db";
import { attentionItem, attentionNotification } from "../db/schema";
import { errorNameCode } from "../privacy/error-name-code";
import { sendMail } from "../utils/email";
import { adminRecipients } from "./admin-recipients";
import { appLogger } from "./app-logger";
import { raiseAttention, resolveAttention } from "./attention";
import type { NotificationChannel } from "./attention-notification-queue";
import { sendWebhook as httpWebhookSender, type WebhookSender } from "./attention-webhook";
import { OPERATIONS_ITEM_TEXT, operationsItem } from "./operations-probes/item-text";
import { periodicTaskDeadlineMs, registerPeriodicTask } from "./scheduler";

export {
  channelsFor,
  enqueueNotifications,
  NOTIFICATION_DELAY_MS,
  type NotificationChannel,
  notificationOccurrence,
} from "./attention-notification-queue";
export type { WebhookBatch, WebhookSender } from "./attention-webhook";

export const NOTIFICATION_RATE_WINDOW_MS = 86_400_000;
/**
 * Soon at first, then hourly until a day has passed. What stops a
 * notification, such as a host without a connection, is often the very problem
 * it reports, and the alert must still arrive once that is over.
 */
export const NOTIFICATION_RETRY_DELAYS_MS: readonly number[] = [
  ...[1, 2, 4, 8, 15, 30].map((minutes) => minutes * 60_000),
  ...Array.from({ length: 23 }, () => 3_600_000),
];
/** Failed sends of a notification after which its channel is reported as failing. */
export const NOTIFICATION_FAILING_ATTEMPTS = 5;
export const NOTIFICATION_STALE_SENDING_MS = 300_000;
export const NOTIFICATION_MAX_AGE_MS = 86_400_000;
/** The first send and one per retry delay. */
export const NOTIFICATION_MAX_ATTEMPTS = NOTIFICATION_RETRY_DELAYS_MS.length + 1;
/** Rows claimed per channel and run. */
const NOTIFICATION_BATCH_SIZE = 50;
const NOTIFICATIONS_TASK = "attention-notifications";
const NOTIFICATIONS_INTERVAL_MS = 30_000;
/** Raised by Backups when a restore completes; rows created before it describe the old host. */
const BACKUP_RESTORED_KEY = "backup-restored";
const DELIVERY_FAILING = "notification-delivery-failing";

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

/** Titles are untrusted extension text; no detail is included in notifications. */
export function notificationTitle(title: string, context: PersonalDataContext): string {
  return scrubPersonalData(removeLinks(title), context);
}

const SEVERITY_RANK = new Map([
  ["info", 0],
  ["warning", 1],
  ["critical", 2],
]);

/** A severity this release does not know ranks below every known one. */
const rank = (severity: string): number => SEVERITY_RANK.get(severity) ?? -1;

export type CancelReason =
  | "item-gone"
  | "acknowledged"
  | "downgraded"
  | "superseded"
  | "below-setting"
  | "channel-off"
  | "rate-limited"
  | "too-old"
  | "restored";

/**
 * Why a claimed row must not be sent, or null to send it. `higherRow`: a row
 * of the same key and channel with a higher severity waits, is sent in the same
 * batch or could not be delivered. `lastSent`: the highest-severity row of the
 * same key and channel sent within the rate window, whatever its occurrence.
 */
export function cancelReason(input: {
  row: { severity: string; channel: string; dueAt: Date; createdAt: Date };
  item: { severity: string; acknowledgedAt: string | null } | null;
  settings: NotificationSettings;
  lastSent: { severity: string; sentAt: Date } | null;
  higherRow: boolean;
  newestRestoreAt: Date | null;
  now: Date;
}): CancelReason | null {
  const { row, item, settings, lastSent, now } = input;
  if (row.dueAt.getTime() < now.getTime() - NOTIFICATION_MAX_AGE_MS) return "too-old";
  if (input.newestRestoreAt && row.createdAt.getTime() < input.newestRestoreAt.getTime())
    return "restored";
  if (!item) return "item-gone";
  if (item.acknowledgedAt !== null) return "acknowledged";
  if (rank(item.severity) < rank(row.severity)) return "downgraded";
  if (input.higherRow) return "superseded";
  if (settings.severity === "off" || rank(row.severity) < rank(settings.severity))
    return "below-setting";
  const channelOn =
    row.channel === "email"
      ? settings.email && settings.mailConfigured
      : row.channel === "webhook" && settings.webhookUrl !== null;
  if (!channelOn) return "channel-off";
  if (
    lastSent &&
    lastSent.sentAt.getTime() > now.getTime() - NOTIFICATION_RATE_WINDOW_MS &&
    rank(lastSent.severity) >= rank(row.severity)
  )
    return "rate-limited";
  return null;
}

/** The channels the settings turn off, which deliver nothing until turned on again. */
export function channelsOff(settings: NotificationSettings): NotificationChannel[] {
  return (["email", "webhook"] as const).filter((channel) => {
    if (settings.severity === "off") return true;
    return channel === "email"
      ? !settings.email || !settings.mailConfigured
      : settings.webhookUrl === null;
  });
}

/** A row this run moved to `sending`. */
export interface ClaimedNotification {
  id: string;
  attentionKey: string;
  occurrence: string;
  channel: string;
  severity: string;
  attempts: number;
  dueAt: Date;
  createdAt: Date;
}

export interface NotifiedItem {
  key: string;
  severity: string;
  title: string;
  acknowledgedAt: Date | null;
  raisedAt: Date;
}

/**
 * Splits one channel's claimed rows into those to send and those to cancel.
 * Higher severities are decided first and a key is sent once per batch. A lower
 * row waits for a higher one that is sent or still open and does not exceed the
 * item's current severity: if that one is never sent because the item drops
 * back, the lower row still is. If it could not be delivered, the lower one
 * would understate the item and is canceled. A row the daily rate stops waits
 * for the end of that day if the message sent was about an earlier occurrence,
 * so a problem that came back and stays is still announced.
 */
export function planNotificationBatch(input: {
  claimed: readonly ClaimedNotification[];
  items: ReadonlyMap<string, NotifiedItem>;
  /** The other unsent rows of the claimed keys on this channel. `dueAt` is null once all sends failed. */
  unsentRows: ReadonlyArray<
    Pick<ClaimedNotification, "id" | "attentionKey" | "severity" | "occurrence"> & {
      dueAt: Date | null;
    }
  >;
  lastSent: ReadonlyMap<string, { severity: string; sentAt: Date; occurrence: string }>;
  newestRestoreAt: Date | null;
  settings: NotificationSettings;
  now: Date;
}): {
  send: ClaimedNotification[];
  postpone: Array<{ row: ClaimedNotification; reason: CancelReason; dueAt: Date }>;
  cancel: Array<{ row: ClaimedNotification; reason: CancelReason }>;
} {
  const ordered = [...input.claimed].sort(
    (a, b) => rank(b.severity) - rank(a.severity) || a.dueAt.getTime() - b.dueAt.getTime(),
  );
  const send: ClaimedNotification[] = [];
  const postpone: Array<{ row: ClaimedNotification; reason: CancelReason; dueAt: Date }> = [];
  const cancel: Array<{ row: ClaimedNotification; reason: CancelReason }> = [];
  for (const row of ordered) {
    const sameKey = (other: { id: string; attentionKey: string }) =>
      other.attentionKey === row.attentionKey && other.id !== row.id;
    const live = input.items.get(row.attentionKey);
    const prefix = live && `${live.raisedAt.toISOString()}|`;
    const item = prefix && row.occurrence.startsWith(prefix) ? live : undefined;
    // A higher row above the item's current severity will be canceled as
    // downgraded, so it cannot stand in for this one.
    const itemRank = item ? rank(item.severity) : -1;
    const higherRows = [...input.unsentRows, ...send].filter(
      (other) =>
        sameKey(other) &&
        prefix &&
        other.occurrence.startsWith(prefix) &&
        rank(other.severity) > rank(row.severity) &&
        rank(other.severity) <= itemRank,
    );
    const sentInBatch = send.find(sameKey);
    const lastSent = sentInBatch
      ? { ...sentInBatch, sentAt: input.now }
      : (input.lastSent.get(row.attentionKey) ?? null);
    const reason = cancelReason({
      row,
      item: item
        ? { severity: item.severity, acknowledgedAt: item.acknowledgedAt?.toISOString() ?? null }
        : null,
      settings: input.settings,
      lastSent,
      higherRow: higherRows.length > 0,
      newestRestoreAt: input.newestRestoreAt,
      now: input.now,
    });
    if (!reason) {
      send.push(row);
      continue;
    }
    let dueAt: Date | null | undefined;
    if (reason === "superseded") dueAt = higherRows.find((other) => other.dueAt)?.dueAt;
    else if (
      reason === "rate-limited" &&
      lastSent &&
      prefix &&
      !lastSent.occurrence.startsWith(prefix)
    )
      dueAt = new Date(lastSent.sentAt.getTime() + NOTIFICATION_RATE_WINDOW_MS);
    if (dueAt) postpone.push({ row, reason, dueAt });
    else cancel.push({ row, reason });
  }
  return { send, postpone, cancel };
}

/** The next state of a row whose batch failed after `attempts` sends. */
export function failedDelivery(
  attempts: number,
  now: Date,
): { status: "retryable"; dueAt: Date } | { status: "failed" } {
  const delay = NOTIFICATION_RETRY_DELAYS_MS[attempts - 1];
  if (attempts >= NOTIFICATION_MAX_ATTEMPTS || delay === undefined) return { status: "failed" };
  return { status: "retryable", dueAt: new Date(now.getTime() + delay) };
}

/** The administrators' mail: one line per item and a link to the administration. */
export function notificationEmail(
  items: ReadonlyArray<{ severity: "warning" | "critical"; title: string }>,
  domain: string | undefined,
  locale: string = defaultLocale,
): { subject: string; text: string } {
  const t = createTranslator(locale, "operationsNotifications");
  const lines = items.map((item) => `${t(`severity.${item.severity}`)}: ${item.title}`);
  const host = domain?.trim();
  if (host) lines.push("", t("link", { url: `https://${host}/admin` }));
  return { subject: t("subject", { count: items.length }), text: lines.join("\n") };
}

export interface DispatchOptions {
  database?: typeof defaultDb;
  now?: () => Date;
  sendEmail?: typeof sendMail;
  /** Defaults to the HTTP sender. */
  sendWebhook?: WebhookSender;
  readSettings?: () => Promise<NotificationSettings>;
  recipients?: typeof adminRecipients;
  /** Once aborted, no further recipient or channel is sent; claimed rows are requeued when stale. */
  signal?: AbortSignal;
}

export interface DispatchCounts {
  sent: number;
  retried: number;
  failed: number;
  canceled: number;
}

const toDate = (value: Date | string): Date => new Date(value);
const asSeverity = (severity: string): "warning" | "critical" =>
  severity === "critical" ? "critical" : "warning";

let settingsWarned = false;

/** Logs the error's class only: messages may carry the webhook URL or an address. */
function warn(message: string, error: unknown): void {
  appLogger.add({
    level: "warn",
    source: "operations",
    message: `${message}: ${errorNameCode(error, "UNKNOWN_ERROR")}`,
    time: Date.now(),
  });
}

/**
 * One run of the dispatcher: requeues stale claims, claims due rows per
 * channel, cancels those a rule stops and sends the rest as one batch per
 * channel: one mail per administrator, one webhook call. A mail that reached
 * at least one administrator is not retried, so a refused address does not
 * repeat it to the others. Delivery is at least once.
 * Neither addresses, message bodies nor the webhook URL are logged.
 */
export async function dispatchAttentionNotifications(
  options: DispatchOptions = {},
): Promise<DispatchCounts> {
  const counts: DispatchCounts = { sent: 0, retried: 0, failed: 0, canceled: 0 };
  if (options.signal?.aborted) return counts;
  let settings: NotificationSettings;
  try {
    settings = await (options.readSettings ?? readNotificationSettings)();
    settingsWarned = false;
  } catch (error) {
    if (!settingsWarned) {
      settingsWarned = true;
      warn("The notification settings cannot be read; due notifications wait", error);
    }
    return counts;
  }
  const database = options.database ?? defaultDb;
  const clock = options.now ?? (() => new Date());
  const at = clock();

  // Only a delivery clears a channel's failure item, so turning the channel
  // off would otherwise leave it open for good.
  for (const channel of channelsOff(settings)) {
    const failingKey = `${DELIVERY_FAILING}:${channel}`;
    await resolveAttention(failingKey, database).catch((error) =>
      warn(`The ${failingKey} item could not be resolved`, error),
    );
  }

  // A crash on the last attempt must not grant an extra send.
  const stale = await database
    .update(attentionNotification)
    .set({
      status: sql`case when ${attentionNotification.attempts} >= ${NOTIFICATION_MAX_ATTEMPTS} then 'failed' else 'retryable' end`,
      lastErrorCode: "DELIVERY_INTERRUPTED",
      updatedAt: at,
    })
    .where(
      and(
        eq(attentionNotification.status, "sending"),
        lt(attentionNotification.updatedAt, new Date(at.getTime() - NOTIFICATION_STALE_SENDING_MS)),
      ),
    )
    .returning({ channel: attentionNotification.channel, status: attentionNotification.status });
  const exhausted = stale.filter((row) => row.status === "failed");
  counts.failed += exhausted.length;
  for (const channel of ["email", "webhook"] as const) {
    if (
      exhausted.some((row) => row.channel === channel) &&
      !channelsOff(settings).includes(channel)
    )
      await raiseDeliveryFailure(channel, database);
  }

  const [restored] = await database
    .select({ raisedAt: attentionItem.raisedAt })
    .from(attentionItem)
    .where(eq(attentionItem.key, BACKUP_RESTORED_KEY));
  const newestRestoreAt = restored ? toDate(restored.raisedAt) : null;

  const channels: NotificationChannel[] = ["email", "webhook"];
  await Promise.all(
    channels.map(async (channel) => {
      if (options.signal?.aborted) return;
      // One channel's failure must not keep the other from delivering.
      try {
        await dispatchChannel(
          channel,
          { ...options, database, settings, at, clock, newestRestoreAt },
          counts,
        );
      } catch (error) {
        warn(`Notifications by ${channel} could not be dispatched`, error);
      }
    }),
  );
  return counts;
}

/** `missedRecipient`: the mail reached some administrators, but not all. */
type DeliveryOutcome = { ok: true; missedRecipient?: boolean } | { ok: false; code: string };

interface ChannelContext extends DispatchOptions {
  database: typeof defaultDb;
  settings: NotificationSettings;
  at: Date;
  clock: () => Date;
  newestRestoreAt: Date | null;
}

/** How far a channel's delivery has come, for when it does not end by itself. */
interface DeliveryProgress {
  /** The rows still to settle. */
  rows: readonly ClaimedNotification[];
  /** Whether the mail reached an administrator. */
  reached: boolean;
}

/**
 * Claims one channel's due rows and delivers them. A throw after the claim
 * counts as a failed send of every row not yet settled, so retries, `failed`
 * and `too-old` apply instead of a stale claim requeued forever.
 */
async function dispatchChannel(
  channel: NotificationChannel,
  context: ChannelContext,
  counts: DispatchCounts,
): Promise<void> {
  const claimed = await claimDue(channel, context);
  if (claimed.length === 0) return;
  const progress: DeliveryProgress = { rows: claimed, reached: false };
  // Reserve the last minute of the scheduler deadline for settlement.
  const deliveryBudgetMs = periodicTaskDeadlineMs(NOTIFICATIONS_INTERVAL_MS) - 60_000;
  const deadline = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, deadline.signal])
    : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: DeliveryOutcome | null;
  try {
    outcome = await Promise.race([
      planAndSend(channel, claimed, { ...context, signal }, counts, progress),
      new Promise<DeliveryOutcome>((resolve) => {
        timer = setTimeout(() => {
          resolve(
            progress.reached
              ? { ok: true, missedRecipient: true }
              : { ok: false, code: "DELIVERY_TIMEOUT" },
          );
          deadline.abort();
        }, deliveryBudgetMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    outcome = { ok: false, code: errorNameCode(error, "NOTIFICATION_DELIVERY_FAILED") };
  } finally {
    clearTimeout(timer);
  }
  if (outcome === null || context.signal?.aborted) return;
  await settle(channel, progress.rows, outcome, context, counts);
}

async function claimDue(
  channel: NotificationChannel,
  context: ChannelContext,
): Promise<ClaimedNotification[]> {
  const { database, at } = context;
  const due = await database
    .select({ id: attentionNotification.id })
    .from(attentionNotification)
    .where(
      and(
        eq(attentionNotification.channel, channel),
        inArray(attentionNotification.status, ["pending", "retryable"]),
        lte(attentionNotification.dueAt, at),
      ),
    )
    .orderBy(asc(attentionNotification.dueAt), asc(attentionNotification.createdAt))
    .limit(NOTIFICATION_BATCH_SIZE);
  if (due.length === 0) return [];
  // The status guard makes the claim a compare-and-set against other runs.
  // The claim time, not the run's start, dates the claim for the stale rule.
  const claimedRows = await database
    .update(attentionNotification)
    .set({
      status: "sending",
      attempts: sql`${attentionNotification.attempts} + 1`,
      updatedAt: context.clock(),
    })
    .where(
      and(
        inArray(
          attentionNotification.id,
          due.map((row) => row.id),
        ),
        inArray(attentionNotification.status, ["pending", "retryable"]),
      ),
    )
    .returning();
  return claimedRows.map((row) => ({
    id: row.id,
    attentionKey: row.attentionKey,
    occurrence: row.occurrence,
    channel: row.channel,
    severity: row.severity,
    attempts: row.attempts,
    dueAt: toDate(row.dueAt),
    createdAt: toDate(row.createdAt),
  }));
}

/**
 * Cancels the rows a rule stops and sends the rest. Null when nothing is left
 * to settle: every row was canceled, or the run was aborted mid-batch and the
 * stale rule requeues its claims.
 */
async function planAndSend(
  channel: NotificationChannel,
  claimed: readonly ClaimedNotification[],
  context: ChannelContext,
  counts: DispatchCounts,
  progress: DeliveryProgress,
): Promise<DeliveryOutcome | null> {
  const { database, settings, at } = context;
  const keys = [...new Set(claimed.map((row) => row.attentionKey))];
  const claimedIds = new Set(claimed.map((row) => row.id));

  const itemRows = await database
    .select({
      key: attentionItem.key,
      severity: attentionItem.severity,
      title: attentionItem.title,
      acknowledgedAt: attentionItem.acknowledgedAt,
      raisedAt: attentionItem.raisedAt,
    })
    .from(attentionItem)
    .where(inArray(attentionItem.key, keys));
  const items = new Map<string, NotifiedItem>(
    itemRows.map((item) => [
      item.key,
      {
        key: item.key,
        severity: item.severity,
        title: item.title,
        acknowledgedAt: item.acknowledgedAt === null ? null : toDate(item.acknowledgedAt),
        raisedAt: toDate(item.raisedAt),
      },
    ]),
  );
  const unsentRows = (
    await database
      .select({
        id: attentionNotification.id,
        occurrence: attentionNotification.occurrence,
        attentionKey: attentionNotification.attentionKey,
        severity: attentionNotification.severity,
        status: attentionNotification.status,
        dueAt: attentionNotification.dueAt,
      })
      .from(attentionNotification)
      .where(
        and(
          eq(attentionNotification.channel, channel),
          inArray(attentionNotification.attentionKey, keys),
          inArray(attentionNotification.status, ["pending", "retryable", "sending", "failed"]),
        ),
      )
  )
    .filter((row) => !claimedIds.has(row.id))
    .map((row) => ({ ...row, dueAt: row.status === "failed" ? null : toDate(row.dueAt) }));
  const sentRows = await database
    .select({
      attentionKey: attentionNotification.attentionKey,
      occurrence: attentionNotification.occurrence,
      severity: attentionNotification.severity,
      sentAt: attentionNotification.sentAt,
    })
    .from(attentionNotification)
    .where(
      and(
        eq(attentionNotification.channel, channel),
        inArray(attentionNotification.attentionKey, keys),
        eq(attentionNotification.status, "sent"),
        gt(attentionNotification.sentAt, new Date(at.getTime() - NOTIFICATION_RATE_WINDOW_MS)),
      ),
    );
  const lastSent = new Map<string, { severity: string; sentAt: Date; occurrence: string }>();
  for (const row of sentRows) {
    if (row.sentAt === null) continue;
    const sentAt = toDate(row.sentAt);
    const known = lastSent.get(row.attentionKey);
    if (
      !known ||
      rank(row.severity) > rank(known.severity) ||
      (rank(row.severity) === rank(known.severity) && sentAt > known.sentAt)
    )
      lastSent.set(row.attentionKey, {
        severity: row.severity,
        sentAt,
        occurrence: row.occurrence,
      });
  }

  const { send, postpone, cancel } = planNotificationBatch({
    claimed,
    items,
    unsentRows,
    lastSent,
    newestRestoreAt: context.newestRestoreAt,
    settings,
    now: at,
  });
  const byReason = new Map<string, ClaimedNotification[]>();
  for (const { row, reason } of cancel)
    byReason.set(reason, [...(byReason.get(reason) ?? []), row]);
  for (const [reason, rows] of byReason) {
    if (context.signal?.aborted) return null;
    const canceled = await cancelRows(database, rows, reason, at);
    counts.canceled += canceled;
  }
  for (const { row, reason, dueAt } of postpone) {
    if (context.signal?.aborted) return null;
    await postponeRow(database, row, reason, dueAt, at);
  }
  if (context.signal?.aborted) return null;
  progress.rows = send;
  if (send.length === 0) return null;

  const scrubContext = {
    domain: process.env.DOMAIN,
    instanceDir: process.env.OPENMAPX_INSTANCE_DIR,
  };
  const entries = send.map((row) => {
    const item = items.get(row.attentionKey);
    return {
      row,
      severity: asSeverity(row.severity),
      title: notificationTitle(item?.title ?? row.attentionKey, scrubContext),
      raisedAt: (item?.raisedAt ?? row.createdAt).toISOString(),
    };
  });

  let outcome: DeliveryOutcome;
  if (channel === "email") {
    const recipients = await (context.recipients ?? adminRecipients)(database, at);
    if (context.signal?.aborted) return null;
    if (recipients.length === 0) {
      const canceled = await cancelRows(database, send, "no_recipients", at);
      counts.canceled += canceled;
      return null;
    }
    const mail = notificationEmail(entries, process.env.DOMAIN);
    let failure: string | null = null;
    for (const recipient of recipients) {
      if (context.signal?.aborted) return null;
      try {
        await (context.sendEmail ?? sendMail)({
          to: recipient.email,
          ...mail,
          disclosure: { userId: recipient.userId, operationCode: "admin-operations-alert" },
        });
        progress.reached = true;
      } catch (error) {
        failure = errorNameCode(error, "NOTIFICATION_DELIVERY_FAILED");
      }
    }
    outcome =
      failure !== null && !progress.reached
        ? { ok: false, code: failure }
        : { ok: true, missedRecipient: failure !== null };
  } else {
    const url = settings.webhookUrl;
    const sender = context.sendWebhook ?? httpWebhookSender;
    if (!url || context.signal?.aborted) return null;
    try {
      outcome = await sender(
        url,
        {
          batchId: uuidv7(),
          sentAt: at.toISOString(),
          items: entries.map((entry) => ({
            id: entry.row.id,
            key: entry.row.attentionKey,
            severity: entry.severity,
            title: entry.title,
            raisedAt: entry.raisedAt,
          })),
        },
        { signal: context.signal },
      );
    } catch (error) {
      // A stopped run leaves its claim to the stale rule rather than counting an attempt.
      if (context.signal?.aborted) return null;
      outcome = { ok: false, code: errorNameCode(error, "NOTIFICATION_DELIVERY_FAILED") };
    }
  }
  return outcome;
}

// A stale sender cannot settle a later attempt of the same notification.
function ownsClaim(rows: readonly ClaimedNotification[]) {
  return and(
    eq(attentionNotification.status, "sending"),
    or(
      ...rows.map((row) =>
        and(eq(attentionNotification.id, row.id), eq(attentionNotification.attempts, row.attempts)),
      ),
    ),
  );
}

/** Marks a batch sent, or retryable or failed, and raises or resolves the channel's failure item. */
async function settle(
  channel: NotificationChannel,
  send: readonly ClaimedNotification[],
  outcome: DeliveryOutcome,
  context: ChannelContext,
  counts: DispatchCounts,
): Promise<void> {
  const { database } = context;
  const at = context.clock();
  if (send.length === 0) return;
  const failingKey = `${DELIVERY_FAILING}:${channel}`;
  if (outcome.ok) {
    const sent = await database
      .update(attentionNotification)
      .set({ status: "sent", sentAt: at, lastErrorCode: null, updatedAt: at })
      .where(ownsClaim(send))
      .returning({ id: attentionNotification.id });
    if (!sent.length) return;
    counts.sent += sent.length;
    if (outcome.missedRecipient) {
      await raiseDeliveryFailure(channel, database);
      return;
    }
    await resolveAttention(failingKey, database).catch((error) =>
      warn(`The ${failingKey} item could not be resolved`, error),
    );
    return;
  }

  let failing = false;
  for (const row of send) {
    const next = failedDelivery(row.attempts, at);
    const updated = await database
      .update(attentionNotification)
      .set({
        status: next.status,
        ...(next.status === "retryable" ? { dueAt: next.dueAt } : {}),
        lastErrorCode: outcome.code,
        updatedAt: at,
      })
      .where(ownsClaim([row]))
      .returning({ id: attentionNotification.id });
    if (updated.length === 0) continue;
    if (next.status === "failed") counts.failed += 1;
    else counts.retried += 1;
    failing ||= row.attempts >= NOTIFICATION_FAILING_ATTEMPTS;
  }
  if (failing) await raiseDeliveryFailure(channel, database);
}

async function raiseDeliveryFailure(channel: NotificationChannel, database: typeof defaultDb) {
  const failingKey = `${DELIVERY_FAILING}:${channel}`;
  try {
    await raiseAttention(
      operationsItem(failingKey, "warning", OPERATIONS_ITEM_TEXT[DELIVERY_FAILING]({ channel })),
      database,
    );
  } catch (error) {
    warn(`The ${failingKey} item could not be raised`, error);
  }
}

/** Puts a claimed row back until `dueAt`. Its claim was no delivery attempt. */
async function postponeRow(
  database: typeof defaultDb,
  row: ClaimedNotification,
  reason: CancelReason,
  dueAt: Date,
  at: Date,
): Promise<void> {
  await database
    .update(attentionNotification)
    .set({
      status: "pending",
      dueAt,
      attempts: row.attempts - 1,
      lastErrorCode: reason,
      updatedAt: at,
    })
    .where(ownsClaim([row]));
}

async function cancelRows(
  database: typeof defaultDb,
  rows: readonly ClaimedNotification[],
  reason: string,
  at: Date,
): Promise<number> {
  if (rows.length === 0) return 0;
  const canceled = await database
    .update(attentionNotification)
    .set({ status: "canceled", lastErrorCode: reason, updatedAt: at })
    .where(ownsClaim(rows))
    .returning({ id: attentionNotification.id });
  return canceled.length;
}

export const TEST_NOTIFICATION_TITLE = "Test notification from OpenMapX";
export type TestNotificationOutcome = "sent" | "skipped" | "failed";

/**
 * Sends one test notification on each channel now, outside the queue: a mail
 * to every administrator and one webhook call. A channel that is off, has no
 * mail provider, recipient or URL is `skipped`. A `sent` channel resolves its
 * delivery-failure item. Only error class codes are logged.
 */
export async function sendTestNotification(
  options: Pick<
    DispatchOptions,
    "database" | "now" | "sendEmail" | "sendWebhook" | "readSettings" | "recipients"
  > = {},
): Promise<{ email: TestNotificationOutcome; webhook: TestNotificationOutcome }> {
  const database = options.database ?? defaultDb;
  const at = (options.now ?? (() => new Date()))();
  const settings = await (options.readSettings ?? readNotificationSettings)();
  const item = {
    severity: "warning" as const,
    title: TEST_NOTIFICATION_TITLE,
  };

  const email = async (): Promise<TestNotificationOutcome> => {
    if (!settings.email || !settings.mailConfigured) return "skipped";
    try {
      const recipients = await (options.recipients ?? adminRecipients)(database, at);
      if (recipients.length === 0) return "skipped";
      const mail = notificationEmail([item], process.env.DOMAIN);
      let outcome: TestNotificationOutcome = "sent";
      for (const recipient of recipients) {
        try {
          await (options.sendEmail ?? sendMail)({
            to: recipient.email,
            ...mail,
            disclosure: { userId: recipient.userId, operationCode: "admin-operations-alert" },
          });
        } catch (error) {
          warn("The test notification mail was not sent", error);
          outcome = "failed";
        }
      }
      return outcome;
    } catch (error) {
      warn("The test notification mail was not sent", error);
      return "failed";
    }
  };

  const webhook = async (): Promise<TestNotificationOutcome> => {
    const url = settings.webhookUrl;
    if (!url) return "skipped";
    try {
      const outcome = await (options.sendWebhook ?? httpWebhookSender)(url, {
        batchId: uuidv7(),
        sentAt: at.toISOString(),
        items: [{ id: uuidv7(), key: "test", ...item, raisedAt: at.toISOString() }],
      });
      return outcome.ok ? "sent" : "failed";
    } catch (error) {
      warn("The test notification webhook was not called", error);
      return "failed";
    }
  };

  const [emailOutcome, webhookOutcome] = await Promise.all([email(), webhook()]);
  for (const [channel, outcome] of [
    ["email", emailOutcome],
    ["webhook", webhookOutcome],
  ] as const) {
    if (outcome !== "sent") continue;
    const failingKey = `${DELIVERY_FAILING}:${channel}`;
    await resolveAttention(failingKey, database).catch((error) =>
      warn(`The ${failingKey} item could not be resolved`, error),
    );
  }
  return { email: emailOutcome, webhook: webhookOutcome };
}

export function registerAttentionNotifications(): void {
  registerPeriodicTask({
    name: NOTIFICATIONS_TASK,
    intervalMs: NOTIFICATIONS_INTERVAL_MS,
    run: async ({ signal }) => {
      await dispatchAttentionNotifications({ signal });
    },
  });
}
