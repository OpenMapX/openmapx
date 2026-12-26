import type { IntegrationContext } from "@openmapx/integration-framework";
import { assertRideProviderContract } from "@openmapx/integration-framework";
import { type CatalogEntry, createGofsCatalog } from "./catalog.js";
import type { GofsFetchJson } from "./feed.js";
import { createGofsRideProvider } from "./provider.js";

/**
 * GOFS ride provider integration. Every feed the catalog resolves — from
 * MobilityData's upstream registry, our verified supplement, or the operator's
 * own list — becomes one ride provider offering that system's service brands,
 * wait times, fares and booking links.
 *
 * Catalog resolution runs asynchronously after activation so slow or
 * unreachable external feeds never hold up API boot. Shutdown aborts any
 * in-flight fetches so retired generations never register stale providers or
 * write late cache entries.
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

  function registerFeeds(feeds: CatalogEntry[]): void {
    if (generation.signal.aborted) return;
    for (const feed of feeds) {
      if (registeredIds.has(feed.id)) continue;
      registeredIds.add(feed.id);
      const provider = createGofsRideProvider(ctx, feed, fetchJson);
      assertRideProviderContract(provider);
      ctx.registerRideProvider(provider);
    }

    const live = feeds.filter((f) => f.status === "live").length;
    const credentialRequired = feeds.filter((f) => f.status === "credential-required").length;
    ctx.log.info(
      `GOFS feeds registered: ${feeds.length} total, ${live} live, ${credentialRequired} awaiting a credential`,
    );
  }

  let hydrationStarted = false;
  ctx.onActivate(() => {
    if (generation.signal.aborted || hydrationStarted) return;
    hydrationStarted = true;
    void catalog
      .resolveFeeds({ signal: generation.signal })
      .then((feeds) => {
        if (generation.signal.aborted) return;
        registerFeeds(feeds);
      })
      .catch((err) => {
        if (generation.signal.aborted) return;
        ctx.log.warn(
          "GOFS catalog hydration failed",
          err instanceof Error ? err.message : String(err),
        );
      });
  });

  ctx.onShutdown(async () => {
    generation.abort();
  });
}
