import type { IntegrationContext } from "@openmapx/integration-framework";
import { assertRideProviderContract } from "@openmapx/integration-framework";
import { type CatalogEntry, createGofsCatalog } from "./catalog.js";
import type { GofsFetchJson } from "./feed.js";
import { createGofsRideProvider } from "./provider.js";
import { trackGofsHydration } from "./readiness.js";

/**
 * GOFS ride provider integration. Every feed the catalog resolves — from
 * MobilityData's upstream registry, our verified supplement, or the operator's
 * own list — becomes one ride provider offering that system's service brands,
 * wait times, fares and booking links.
 *
 * Warm cache hits register synchronously inside `setup()` within a tight read
 * budget; cold starts return immediately and resolve feeds asynchronously after
 * activation so slow or unreachable external hosts never hold up API boot.
 * Incoming ride requests during initial cold-start hydration wait briefly on
 * the tracked hydration promise so they still receive live feeds. Shutdown
 * aborts any in-flight fetches so retired generations never register stale
 * providers or write late cache entries.
 *
 * Feeds are fetched through the SSRF-safe downloader: their URLs come from a
 * third-party registry and from operator input, neither of which is trusted.
 *
 * `fetchJson` is injectable for tests only — the host calls `setup(ctx)` and
 * gets the real downloader, the same arrangement `createGofsFeedClient` and
 * `createGofsRideProvider` use.
 */
export async function setup(ctx: IntegrationContext, fetchJson?: GofsFetchJson): Promise<void> {
  const generation = new AbortController();
  const catalog = createGofsCatalog(ctx, fetchJson);
  const registeredIds = new Set<string>();
  let clearHydration: (() => void) | null = null;

  ctx.onShutdown(async () => {
    clearHydration?.();
    generation.abort();
  });

  function registerFeed(feed: CatalogEntry): void {
    if (generation.signal.aborted || registeredIds.has(feed.id)) return;
    registeredIds.add(feed.id);
    const provider = createGofsRideProvider(ctx, feed, fetchJson);
    assertRideProviderContract(provider);
    ctx.registerRideProvider(provider);
  }

  function logSummary(feeds: CatalogEntry[]): void {
    const live = feeds.filter((f) => f.status === "live").length;
    const credentialRequired = feeds.filter((f) => f.status === "credential-required").length;
    ctx.log.info(
      `GOFS feeds registered: ${feeds.length} total, ${live} live, ${credentialRequired} awaiting a credential`,
    );
  }

  // Hydrate immediately from warm cache without network I/O; on cold cache,
  // return right away so remote registry/feed probes never stall API boot.
  const cached = await catalog.resolveCachedFeeds({ signal: generation.signal });
  for (const feed of cached.feeds) registerFeed(feed);
  const hydratedFromCache = cached.complete;
  if (hydratedFromCache && !generation.signal.aborted) {
    logSummary(cached.feeds);
  }

  let hydrationStarted = false;
  ctx.onActivate(() => {
    if (generation.signal.aborted || hydratedFromCache || hydrationStarted) return;
    hydrationStarted = true;
    const hydration = catalog
      .resolveFeeds({ signal: generation.signal, onFeedResolved: registerFeed })
      .then((feeds) => {
        if (generation.signal.aborted) return;
        for (const feed of feeds) registerFeed(feed);
        logSummary(feeds);
      })
      .catch((err) => {
        if (generation.signal.aborted) return;
        ctx.log.warn(
          "GOFS catalog hydration failed",
          err instanceof Error ? err.message : String(err),
        );
      });
    clearHydration = trackGofsHydration(hydration);
  });
}
