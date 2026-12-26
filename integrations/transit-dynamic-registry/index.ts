import type { BBox } from "@openmapx/core";
import {
  captureTransitContributors,
  type HostIntegrationContext,
  ProviderRetiredError,
} from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { withAttribution } from "@openmapx/mobility-core/result";
import { OtpError } from "@openmapx/otp-client";
import { getAdapter } from "./adapters.js";
import { fetchRegistryEntries } from "./fetcher.js";
import { createHafasMgateAdapter } from "./hafas-mgate.js";
import { trackDynamicRegistryHydration } from "./readiness.js";
import { RegistryManager, registry } from "./registry.js";
import { REGISTRY_CACHE_KEY, type RegistryEntry } from "./registry-types.js";

/** Ceiling on a warm-cache lookup during boot so a slow Redis never stalls startup. */
const CACHE_BOOT_READ_TIMEOUT_MS = 50;

async function readCachedRegistryEntries(
  cache: HostIntegrationContext["cache"] | null | undefined,
): Promise<RegistryEntry[]> {
  if (!cache) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cached = await Promise.race([
      cache.get<RegistryEntry[]>(REGISTRY_CACHE_KEY).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CACHE_BOOT_READ_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return Array.isArray(cached) ? cached : [];
  } finally {
    clearTimeout(timer);
  }
}

// Provider receipts belong to each captured catalog entry; infrastructure disclosures
// remain in the manifest rather than replacing the actual operator credit.
function buildAttributionFor(
  entryId: string,
  entryAttribution: {
    name: string;
    homepage?: string;
    license?: string;
  },
): Attribution[] {
  return [
    {
      sourceId: `dyn:${entryId}`,
      name: entryAttribution.name,
      url: entryAttribution.homepage,
      licensing: licensingFromDeclaration(
        // The catalogue writes "todo" where an entry's licence is yet to be found.
        /^todo$/i.test(entryAttribution.license?.trim() ?? "")
          ? undefined
          : entryAttribution.license,
        undefined,
        entryAttribution.name,
      ),
    },
  ];
}

/**
 * The area an entry is the source for: its live coverage, else its regular
 * coverage. ÖBB's is Austria, though its timetable spans Europe.
 */
function homeArea(entry: RegistryEntry): BBox {
  const tiers = entry.coverage.tiers;
  return (
    tiers.find((tier) => tier.level === "realtimeCoverage")?.bbox ??
    tiers.find((tier) => tier.level === "regularCoverage")?.bbox ??
    entry.coverage.bbox
  );
}

export async function setup(ctx: HostIntegrationContext): Promise<void> {
  const generation = new AbortController();
  const githubToken = ctx.config.githubToken as string | undefined;

  const hafas = createHafasMgateAdapter();
  const stagedRegistry = new RegistryManager(() =>
    fetchRegistryEntries({
      http: ctx.http,
      cache: ctx.cache,
      githubToken,
      signal: generation.signal,
    }),
  );
  const registeredIds = new Set<string>();

  function registerEntries(): void {
    if (generation.signal.aborted) return;
    // Register each discovered entry as a transit provider
    for (const entry of stagedRegistry.snapshotEntries()) {
      if (registeredIds.has(entry.id)) continue;
      const adapter = getAdapter(
        entry.protocol,
        {
          http: ctx.http,
          upstreamRuntime: ctx.upstreamRuntime,
          signal: generation.signal,
          digitransitApiKey: ctx.config.digitransitApiKey,
          isSourceAllowed: async (owner, sourceId) => {
            const denied = await ctx.getDisallowedSourceIds?.();
            return (
              !denied?.has(ctx.id) &&
              !denied?.has(`dyn:${owner.id}`) &&
              !denied?.has(sourceId) &&
              !denied?.has("regional-operators")
            );
          },
        },
        hafas,
      );
      if (!adapter) continue;
      registeredIds.add(entry.id);

      // Capture the real operator attribution from the registry entry so it
      // wins over the integration-level "JSDelivr CDN" dataSource row in
      // /providers. The prefix-without-colon (e.g. "oebb") is what
      // TransitStop.provider carries downstream.
      const attributionKey = entry.prefix.replace(/:$/, "");
      const attributionRow = entry.attribution
        ? buildAttributionFor(entry.id, entry.attribution)[0]
        : null;

      const entryAttribution = entry.attribution
        ? buildAttributionFor(entry.id, entry.attribution)
        : [];

      async function assertPublication() {
        await adapter?.assertAvailable?.(entry);
      }
      // This fence must run in the synchronous publishing continuation, after every await.
      function assertNotRetired() {
        if (entry.protocol === "otpGraphQl" && generation.signal.aborted)
          throw new OtpError("cancelled");
      }
      const wrap = <T>(data: T) => {
        assertNotRetired();
        return withAttribution(
          captureTransitContributors(data, entryAttribution),
          entryAttribution,
          freshnessNow(),
        );
      };
      const wrapRT = <T>(data: T, dataAsOf?: string) =>
        withAttribution(captureTransitContributors(data, entryAttribution), entryAttribution, {
          ...freshnessNow({ hasRealtimeData: true }),
          ...(dataAsOf ? { dataAsOf } : {}),
        });

      ctx.registerTransitProvider({
        id: `dyn:${entry.id}`,
        prefix: entry.prefix,
        coverage: { bbox: entry.coverage.bbox, home: homeArea(entry) },
        priority: 5,
        role: "enrichment",
        attribution: entryAttribution,
        capabilities: {
          stops: {
            lookup: false,
            nearby: !!adapter.getStopsNearby,
            bbox: false,
            search: !!adapter.searchByName,
            infrastructure: false,
            platforms: false,
            timetable: false,
          },
          departures: !!adapter.getDepartures,
          arrivals: false,
          // HAFAS lists the departures of the stops it groups with the one asked for.
          stationBoards: entry.protocol === "hafasMgate",
          routes: { lookup: false, forStop: false, stops: false, geometry: false },
          planning: false,
          vehiclePositions: false,
          vehicleJourney: false,
          alerts: { byStop: false, byRoute: false, byBbox: false },
          facilities: false,
        },
        getStopsNearby: adapter.getStopsNearby
          ? async (lat, lng, r) => {
              const fn = adapter.getStopsNearby;
              if (!fn) return wrap([]);
              const result = await fn(entry, lat, lng, r);
              await assertPublication();
              return wrap(result);
            }
          : undefined,
        getDepartures: adapter.getDepartures
          ? async (id, min) => {
              const fn = adapter.getDepartures;
              if (!fn) return wrapRT([]);
              const { departures, dataAsOf } = await fn(entry, id, min);
              await assertPublication();
              assertNotRetired();
              return entry.protocol === "otpGraphQl"
                ? withAttribution(
                    captureTransitContributors(departures, entryAttribution),
                    entryAttribution,
                    freshnessNow({
                      hasRealtimeData: departures.some(
                        (call) => call.expectedAt !== undefined || call.canceled === true,
                      ),
                    }),
                  )
                : wrapRT(departures, dataAsOf);
            }
          : undefined,
        searchStopsByName: adapter.searchByName
          ? async (q, limit) => {
              const fn = adapter.searchByName;
              if (!fn) return wrap([]);
              const result = await fn(entry, q, limit ?? 10);
              await assertPublication();
              return wrap(result);
            }
          : undefined,
        getFeedAttribution: attributionRow
          ? async () => ({ [attributionKey]: attributionRow })
          : undefined,
      });
    }
  }

  let releaseRefresh: (() => void) | null = null;
  let clearHydration: (() => void) | null = null;
  ctx.onShutdown(async () => {
    clearHydration?.();
    generation.abort(new ProviderRetiredError());
    releaseRefresh?.();
  });

  // Hydrate immediately from warm cache without network I/O; on cold cache,
  // return right away so remote jsDelivr/GitHub fetches never stall API boot.
  const cachedEntries = await readCachedRegistryEntries(ctx.cache);
  let hydratedFromCache = false;
  if (cachedEntries.length > 0 && !generation.signal.aborted) {
    await stagedRegistry.initialize(async () => cachedEntries).catch(() => {});
    registerEntries();
    hydratedFromCache = true;
  }

  let hydrationStarted = false;
  ctx.onActivate(() => {
    if (generation.signal.aborted) return;
    registry.replaceWith(stagedRegistry);
    releaseRefresh = registry.startRefresh();
    if (hydratedFromCache || hydrationStarted) return;
    hydrationStarted = true;
    const hydration = stagedRegistry
      .initialize(() =>
        fetchRegistryEntries({
          http: ctx.http,
          cache: ctx.cache,
          githubToken,
          preferCache: true,
          signal: generation.signal,
        }),
      )
      .then(() => {
        if (generation.signal.aborted) return;
        registry.replaceWith(stagedRegistry);
        registerEntries();
      })
      .catch((err) => {
        if (generation.signal.aborted) return;
        ctx.log.warn(
          "Dynamic transit registry background hydration failed",
          err instanceof Error ? err.message : String(err),
        );
      });
    clearHydration = trackDynamicRegistryHydration(hydration);
  });
}

export type { ProtocolAdapter } from "./adapter-types";
export { getAdapter } from "./adapters.js";
// Re-export registry and types for consumers
export { registry } from "./registry.js";
export type { CoverageTier, ProtocolType, RegistryEntry } from "./registry-types";
