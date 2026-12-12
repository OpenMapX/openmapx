import {
  CATEGORY_FILTERS,
  searchByCategory,
  searchByCategoryWithAttributes,
  searchByFilter,
  searchByOsmTags,
  searchByText,
  setOverpassContributorResolver,
  setOverpassUrl,
} from "@openmapx/core";
import {
  type IntegrationContext,
  resolveIntegrationContributors,
} from "@openmapx/integration-framework";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import type { PoiSearchOutcome, PoiSearchProvider } from "@openmapx/provider-kit/poi-search";

const PRESET_SENTINEL = "__preset__";

export const overpassProvider: PoiSearchProvider = {
  id: "overpass",
  categories: [...Object.keys(CATEGORY_FILTERS), PRESET_SENTINEL],
  fusionRole: "base",
  async search(category, bbox, options): Promise<PoiSearchOutcome> {
    if (options?.osmTags) {
      // Preset path: tag-set must be ANDed; wildcards (`"*"`) become key-existence
      // predicates. Bypasses CATEGORY_FILTERS entirely.
      return searchByOsmTags(options.osmTags, bbox, options?.signal);
    }
    const filters = CATEGORY_FILTERS[category];
    if (!filters || filters.length === 0) return { results: [], truncated: false };
    return searchByCategory(filters, bbox, options?.signal);
  },
  async searchText(query, bbox, options): Promise<PoiSearchOutcome> {
    return searchByText(query, bbox, options?.signal);
  },
  async searchFiltered(category, attributes, bbox, options): Promise<PoiSearchOutcome> {
    const filters = CATEGORY_FILTERS[category];
    if (!filters) {
      throw Object.assign(new Error(`Unknown category: ${category}`), { statusCode: 400 });
    }
    return searchByCategoryWithAttributes(filters, attributes, bbox, options?.signal);
  },
  // Overpass tag queries are language-agnostic (results come straight from OSM
  // tags), so the orchestrator's optional `lang` is intentionally not forwarded
  // here — matching searchByCategoryWithAttributes above.
  async searchByFilter(filter, bbox, options) {
    return searchByFilter(filter, bbox, options?.signal);
  },
};

export function setup(ctx: IntegrationContext): void {
  const resolved = ctx.getRequiredService("overpass");
  ctx.onActivate(() => {
    if (resolved?.url) setOverpassUrl(resolved.url);
    setOverpassContributorResolver((url) => {
      const host = new URL(url).hostname;
      const sourceId =
        host === "overpass-api.de"
          ? "overpass"
          : host === "overpass.kumi.systems"
            ? "overpass-kumi"
            : undefined;
      return sourceId
        ? resolveIntegrationContributors(ctx, [sourceId])
        : [OPENSTREETMAP_ATTRIBUTION];
    });
  });
  ctx.registerPoiSearchProvider(overpassProvider);
}
