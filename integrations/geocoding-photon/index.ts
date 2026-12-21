import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import {
  type HttpClient,
  type IntegrationContext,
  resolvePhotonEndpoints,
} from "@openmapx/integration-framework";
import { createPhotonService } from "./provider.js";

// A deployment shares one product allowance across all API replicas and key rotations.
// Conservatively reserve every attempt, including failures, below paid plan limits.
const account = { scope: "overpass-ch", key: "geocoding" };
const windows = [
  { id: "minute", limit: 300, durationMs: 60_000, minIntervalMs: 200 },
  { id: "month", limit: 100_000, durationMs: 31 * 86400_000, minIntervalMs: 0 },
];

export function setup(ctx: IntegrationContext): void {
  const endpoints = () => resolvePhotonEndpoints(ctx.config, (id) => ctx.getRequiredService(id));
  const getText: HttpClient["getText"] = async (value, options) => {
    const url = new URL(value);
    const endpoint = endpoints().find((e) =>
      ["/api", "/reverse"].some((path) => new URL(e.url + path).href === url.origin + url.pathname),
    );
    if (!endpoint) throw new Error("Photon endpoint changed");
    const allowed = async () => {
      options.signal?.throwIfAborted();
      if (
        (await ctx.getDisallowedSourceIds?.())?.has(endpoint.sourceId) ||
        !endpoints().some((e) => e.url === endpoint.url && e.sourceId === endpoint.sourceId)
      )
        throw new Error("Photon source unavailable");
    };
    await allowed();
    if (endpoint.sourceId !== "overpass-ch-geocoding") return ctx.http.getText(value, options);
    if (url.pathname.endsWith("/reverse") && ctx.config.overpassChReverse !== true)
      throw new Error("Hosted reverse geocoding unavailable");
    const runtime = ctx.upstreamRuntime;
    if (!runtime?.admitSharedRequest || !runtime.deferSharedRequests || !ctx.getDisallowedSourceIds)
      throw new Error("Hosted geocoding admission unavailable");
    for (const policy of windows) {
      const decision = await runtime.admitSharedRequest({
        ...account,
        policy,
        signal: options.signal,
      });
      if (!decision.allowed)
        throw Object.assign(new Error("Hosted geocoding deferred"), {
          code: "quota_exhausted",
          retryAfterMs: decision.retryAfterMs,
        });
    }
    await allowed();
    const response = await ctx.http.getText(value, {
      ...options,
      redirect: "error",
      headers: { ...options.headers, "X-API-Key": String(ctx.config.overpassChKey) },
    });
    const retry = parseRetryAfterMs(response.headers["retry-after"]);
    if (response.status === 429 || (response.status === 503 && retry !== null)) {
      await runtime.deferSharedRequests({ ...account, delayMs: retry ?? 60_000 });
    }
    await allowed();
    return response;
  };
  ctx.registerGeocodingProvider(createPhotonService({ getText }, endpoints));
}
