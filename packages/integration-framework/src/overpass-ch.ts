import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import type { IntegrationContext } from "./context";

export type OverpassChMode = "primary" | "coverage" | "outage" | "coverage-and-outage";
const products = {
  routing: {
    path: "routing/route",
    contentType: "application/json",
    timeoutMs: 15_000,
    limit: 200,
  },
  poi: {
    path: "interpreter",
    contentType: "application/x-www-form-urlencoded",
    timeoutMs: 30_000,
    limit: 5_000,
  },
} as const;

/** A paid product grant belongs to exactly one operation. All keys in one deployment
 * share its counters and lease. Keep free/evaluation plans off. */
export function overpassChProduct(ctx: IntegrationContext, product: keyof typeof products) {
  const { overpassChMode: mode, overpassChKey: key, overpassChPlan: plan } = ctx.config;
  const runtime = ctx.upstreamRuntime;
  if (
    mode !== "primary" &&
    mode !== "coverage" &&
    mode !== "outage" &&
    mode !== "coverage-and-outage"
  )
    return;
  if (
    plan !== "paid-approved" ||
    typeof key !== "string" ||
    !/^[!-~]+$/.test(key) ||
    !runtime?.admitSharedRequest ||
    !runtime.deferSharedRequests ||
    !ctx.getDisallowedSourceIds
  )
    return;
  const account = { scope: "overpass-ch", key: product };
  const sourceId = `overpass-ch-${product}`;
  const { path, contentType, timeoutMs, limit } = products[product];
  const leaseKey = `overpass-ch:${product}`;
  const assertAllowed = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!ctx.getDisallowedSourceIds || (await ctx.getDisallowedSourceIds()).has(sourceId))
      throw Object.assign(new Error("Hosted operation disabled"), { code: "source_disallowed" });
    signal.throwIfAborted();
  };
  const post = async (
    body: string,
    caller?: AbortSignal,
    beforeDispatch?: (signal: AbortSignal) => Promise<void>,
  ) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
    await assertAllowed(signal);
    const lease = await runtime.acquireLease(leaseKey, 75_000);
    if (!lease) throw Object.assign(new Error("Hosted operation busy"), { status: 429 });
    let dispatched = false,
      answered = false;
    try {
      // Reserve the entire 60 s / 0.1 s = 600 unit worst case per route.
      // Even two adjacent 31-day windows fit the 250k paid starter allowance.
      // POI calls cost one. A timeout retains its lease until upstream expiry.
      const admission = await runtime.admitSharedRequest?.({
        ...account,
        signal,
        policy: {
          id: "month",
          durationMs: 31 * 86_400_000,
          limit,
          minIntervalMs: product === "routing" ? 60_000 : 2_000,
        },
      });
      if (!admission?.allowed)
        throw Object.assign(new Error("Hosted operation deferred"), {
          status: 429,
          retryAfterMs: admission?.retryAfterMs ?? 60_000,
        });
      await assertAllowed(signal);
      await beforeDispatch?.(signal);
      dispatched = true;
      const response = await ctx.http.postText(`https://api.overpass.ch/v1/${path}`, body, {
        headers: { "X-API-Key": key, "Content-Type": contentType },
        timeoutMs,
        ...(beforeDispatch && { beforeDispatch }),
        signal,
        redirect: "error",
        maxBytes: 32 * 1024 * 1024,
        contentTypes: ["application/json"],
        responseHeaders: ["retry-after"],
      });
      const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"]);
      if (response.status === 429 || retryAfterMs !== null)
        await runtime.deferSharedRequests?.({
          ...account,
          delayMs: Math.max(1000, retryAfterMs ?? 60_000),
        });
      answered = true;
      await assertAllowed(signal);
      return response;
    } finally {
      if (!dispatched || answered) await runtime.releaseLease(leaseKey, lease.token);
    }
  };
  return { mode: mode as OverpassChMode, sourceId, post };
}
