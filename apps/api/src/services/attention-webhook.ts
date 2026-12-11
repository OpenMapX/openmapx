import { SafePostError, safePostJson } from "@openmapx/core/http/safe-download";
import { appLogger } from "./app-logger";

const WEBHOOK_TIMEOUT_MS = 10_000;

/** One webhook call: the notification rows sent together, with scrubbed titles. */
export interface WebhookBatch {
  batchId: string;
  sentAt: string;
  items: Array<{
    /** The notification row id, so a receiver can drop a redelivered item. */
    id: string;
    key: string;
    severity: "warning" | "critical";
    title: string;
    raisedAt: string;
  }>;
}

/**
 * `code`: `http_<status>` for any non-2xx answer, or `timeout`, `refused`,
 * `dns`. Once `signal` is aborted the sender rethrows its reason instead.
 */
export type WebhookSender = (
  url: string,
  batch: WebhookBatch,
  options?: { signal?: AbortSignal },
) => Promise<{ ok: true } | { ok: false; code: string }>;

/**
 * The webhook document, format `openmapx-attention` version 1. Receivers parse
 * it, so its field set and the form of `message` never change within version 1.
 * Without a domain `url` is null, as the email then carries no link.
 */
export function webhookBody(
  batch: WebhookBatch,
  domain: string | undefined,
): {
  format: "openmapx-attention";
  version: 1;
  batchId: string;
  sentAt: string;
  message: string;
  items: Array<{
    id: string;
    key: string;
    severity: string;
    title: string;
    url: string | null;
    raisedAt: string;
  }>;
} {
  const n = batch.items.length;
  const titles = batch.items.map((item) => item.title);
  const host = domain?.trim();
  const url = host ? `https://${host}/admin` : null;
  return {
    format: "openmapx-attention",
    version: 1,
    batchId: batch.batchId,
    sentAt: batch.sentAt,
    message: `OpenMapX: ${n} ${n === 1 ? "problem needs" : "problems need"} attention. ${titles.join(". ")}.`,
    items: batch.items.map((item) => ({
      id: item.id,
      key: item.key,
      severity: item.severity,
      title: item.title,
      url,
      raisedAt: item.raisedAt,
    })),
  };
}

/** The URL may carry a token, so only the outcome's code is ever logged. */
function failed(code: string): { ok: false; code: string } {
  appLogger.add({
    level: "warn",
    source: "operations",
    message: `The notification webhook failed: ${code}`,
    time: Date.now(),
  });
  return { ok: false, code };
}

/**
 * Posts one batch to the administrator's webhook. The URL's own host may be a
 * private address (an administrator entered it); a redirect is never followed
 * and counts as a failure. Neither the URL nor the response body is returned,
 * logged or stored.
 */
export const sendWebhook: WebhookSender = async (url, batch, options) => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return failed("refused");
  }
  const signal = options?.signal;
  try {
    const { status } = await safePostJson(url, webhookBody(batch, process.env.DOMAIN), {
      allowPrivateHosts: [hostname],
      maxRedirects: 0,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    return status >= 200 && status < 300 ? { ok: true } : failed(`http_${status}`);
  } catch (error) {
    // A stopped run is not a delivery failure: its claim is requeued when stale.
    if (signal?.aborted) throw signal.reason;
    return failed(error instanceof SafePostError ? error.code : "refused");
  }
};
