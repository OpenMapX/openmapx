import { createHmac } from "node:crypto";
import { FetchJsonHttpError } from "@openmapx/core/http/fetch-json-error";
import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import type { IntegrationContext } from "./context";
import { ProviderPayloadError, ProviderRetiredError } from "./provider-execution";
import type { SharedRequestPolicy } from "./upstream-runtime";

/** Host admission and cancellation for built-in single-source transit feeds.
 * Each upstream request (including another page or direction) spends a slot. */
export function createKeyedTransitClient(
  ctx: IntegrationContext,
  options: {
    origin: string;
    sourceId: string;
    credential: { header: string } | { query: string };
    policy: SharedRequestPolicy;
  },
) {
  const lifetime = new AbortController();
  const apiKey = typeof ctx.config.apiKey === "string" ? ctx.config.apiKey.trim() : "";
  let cooldownUntil = 0;
  const identity = {
    scope: options.origin,
    // Quota ownership is stable across workers and restarts. A token reused
    // on another origin must not expose a common identifier in the store.
    key: createHmac("sha256", apiKey)
      .update(`OpenMapX:transit-admission:v1:${options.origin}`)
      .digest("hex"),
    policy: options.policy,
  };
  ctx.onShutdown(async () => {
    lifetime.abort(new ProviderRetiredError());
  });

  async function checkAllowed(signal: AbortSignal) {
    signal.throwIfAborted();
    const denied = await ctx.getDisallowedSourceIds?.();
    signal.throwIfAborted();
    if (denied?.has(options.sourceId) || denied?.has(ctx.id))
      throw Object.assign(Error("Transit source unavailable"), { code: "source_disallowed" });
  }

  async function get(
    url: string,
    params?: Record<string, string>,
    parent?: AbortSignal,
  ): Promise<unknown> {
    const destination = new URL(url);
    if (
      !apiKey ||
      destination.origin !== options.origin ||
      destination.protocol !== "https:" ||
      destination.username ||
      destination.password
    )
      throw Error("Invalid transit destination or key");
    const signal = parent ? AbortSignal.any([lifetime.signal, parent]) : lifetime.signal;
    await checkAllowed(signal);
    if (Date.now() < cooldownUntil)
      throw Object.assign(Error("Transit request deferred"), { code: "quota_exhausted" });
    const admission = await ctx.upstreamRuntime?.admitSharedRequest?.({ ...identity, signal });
    if (!admission || (!admission.allowed && admission.reason === "store_unavailable"))
      throw Error("Transit admission store unavailable");
    if (!admission.allowed)
      throw Object.assign(Error("Transit request not admitted"), { code: "quota_exhausted" });
    await checkAllowed(signal);
    const credential = options.credential;
    if ("query" in credential) destination.searchParams.set(credential.query, apiKey);
    // A non-JSON throttle or 404 is still an HTTP outcome. Do not decode
    // untrusted error pages or follow redirects with account credentials.
    const response = await ctx.http.getText(destination.toString(), {
      redirect: "error",
      maxBytes: 8 * 1024 * 1024,
      contentTypes: ["application/json", "application/geo+json"],
      discardErrorBody: true,
      responseHeaders: ["retry-after", "date"],
      params,
      signal,
      ...("header" in credential ? { headers: { [credential.header]: apiKey } } : {}),
    });
    await checkAllowed(signal);
    if (response.status < 200 || response.status >= 300) {
      const now = Date.now();
      const parsed = parseRetryAfterMs(response.headers["retry-after"], {
        now,
        serverDate: response.headers.date,
      });
      // Redis stores an absolute millisecond deadline. Treat an unrepresentable
      // value like a malformed throttle header in both cooldown stores.
      const retryAfterMs =
        parsed !== null && Number.isSafeInteger(now + parsed) ? parsed : undefined;
      if (response.status === 429 || (response.status === 503 && retryAfterMs !== undefined)) {
        // A missing or interrupted store write must not permit an immediate
        // fallback in this generation, or mask the actual upstream status.
        const delayMs = retryAfterMs ?? 60_000;
        cooldownUntil = Math.max(cooldownUntil, now + delayMs);
        try {
          await ctx.upstreamRuntime?.deferSharedRequests?.({ ...identity, delayMs, signal });
        } catch {
          signal.throwIfAborted();
        }
      }
      throw new FetchJsonHttpError("Transit upstream unavailable", response.status, retryAfterMs);
    }
    try {
      return JSON.parse(response.body) as unknown;
    } catch {
      throw new ProviderPayloadError("Transit upstream returned invalid JSON");
    }
  }
  return { configured: apiKey.length > 0, get };
}
