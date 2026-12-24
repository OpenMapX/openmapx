import { createHash } from "node:crypto";
import { bboxCacheKey } from "@openmapx/core";
import type {
  HostIntegrationContext,
  MobilityDataSourceProvider,
} from "@openmapx/integration-framework";

const DEFAULT_SEARCH_TTL = 21600;
const DEFAULT_DETAIL_TTL = 21600;
const DEFAULT_MAP_CONTEXT_TTL = 300;

function hashKey(prefix: string, data: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
  return `${prefix}:${hash}`;
}

export function createDataSourceOrchestrator(ctx: HostIntegrationContext) {
  function getAllProviders(): MobilityDataSourceProvider[] {
    const integrations = ctx.getIntegrationsByDomain("data-source");
    const providers: MobilityDataSourceProvider[] = [];
    for (const integration of integrations) {
      const domainProviders = (integration.providers.get("data-source") ??
        []) as MobilityDataSourceProvider[];
      providers.push(...domainProviders);
    }
    return providers;
  }

  function getProvider(id: string): MobilityDataSourceProvider | undefined {
    return getAllProviders().find((p) => p.id === id);
  }

  async function listWithFilters() {
    const integrations = ctx.getIntegrationsByDomain("data-source");
    const results: {
      id: string;
      name: string;
      categoryChipLabel: string;
      filters: unknown;
    }[] = [];

    for (const integration of integrations) {
      const domainProviders = (integration.providers.get("data-source") ??
        []) as MobilityDataSourceProvider[];
      const id = integration.manifest.id;
      const name = integration.manifest.frontend?.searchCategory?.label ?? id;

      for (const p of domainProviders) {
        // An unavailable source would answer every search empty; no chip offers it.
        // One source that cannot tell must not take the others with it.
        await p
          .refreshAvailability?.()
          .catch((error: unknown) => ctx.log.warn(`${id}: availability unknown`, error));
        if (p.isAvailable?.() === false) continue;
        // Read on every list, never from the shared cache: a cached set would
        // outlive an upgrade that changed the filters.
        const filters = await p.getFilters();
        results.push({ ...p.meta, id, name, categoryChipLabel: name, filters });
      }
    }

    return results;
  }

  function getSearchTtl(provider: MobilityDataSourceProvider): number {
    return provider.searchCacheTtl ?? DEFAULT_SEARCH_TTL;
  }

  function getDetailTtl(provider: MobilityDataSourceProvider): number {
    return provider.detailCacheTtl ?? DEFAULT_DETAIL_TTL;
  }

  function getMapContextTtl(provider: MobilityDataSourceProvider): number {
    return provider.mapContextCacheTtl ?? DEFAULT_MAP_CONTEXT_TTL;
  }

  function searchCacheKey(
    providerId: string,
    bbox: { south: number; west: number; north: number; east: number },
    filters?: Record<string, unknown>,
  ): string {
    const filterHash = filters ? hashKey("f", filters) : "none";
    return `ds:search:${providerId}:${bboxCacheKey(bbox)}:${filterHash}`;
  }

  function detailCacheKey(providerId: string, itemId: string): string {
    const safeItemId = itemId.length > 200 ? hashKey("", itemId) : itemId;
    return `ds:detail:${providerId}:${safeItemId}`;
  }

  function mapContextCacheKey(
    providerId: string,
    bbox: { south: number; west: number; north: number; east: number },
    filters?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): string {
    const filterHash = filters ? hashKey("f", filters) : "none";
    const optionsHash = options ? hashKey("o", options) : "none";
    // A clipped edge doubles as the drawing cutoff. Reusing the search
    // grid here turns the previous viewport's edge into a visible boundary.
    const clip = hashKey("clip", [bbox.west, bbox.south, bbox.east, bbox.north]);
    return `ds:map-context:${providerId}:${clip}:${filterHash}:${optionsHash}`;
  }

  return {
    getAllProviders,
    getProvider,
    listWithFilters,
    getSearchTtl,
    getDetailTtl,
    getMapContextTtl,
    searchCacheKey,
    detailCacheKey,
    mapContextCacheKey,
  };
}
