import {
  CATEGORY_FILTERS,
  isOverpassRuntimeLimit,
  OverpassRateLimitError,
  type OverpassResponse,
  OverpassUnavailableError,
  overpassQuery,
  searchByCategory,
  searchByCategoryWithAttributes,
  searchByFilter,
  searchByOsmTags,
  searchByText,
} from "@openmapx/core";
import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type IntegrationContext,
  overpassChProduct,
  resolveIntegrationContributors,
} from "@openmapx/integration-framework";
import type { PoiSearchOutcome, PoiSearchProvider } from "@openmapx/provider-kit/poi-search";

const PRESET_SENTINEL = "__preset__";

function provider(dispatch?: typeof overpassQuery): PoiSearchProvider {
  return {
    id: "overpass",
    categories: [...Object.keys(CATEGORY_FILTERS), PRESET_SENTINEL],
    fusionRole: "base",
    async search(category, bbox, options): Promise<PoiSearchOutcome> {
      if (options?.osmTags) {
        // Preset path: tag-set must be ANDed; wildcards (`"*"`) become key-existence
        // predicates. Bypasses CATEGORY_FILTERS entirely.
        return searchByOsmTags(options.osmTags, bbox, options?.signal, dispatch);
      }
      const filters = CATEGORY_FILTERS[category];
      if (!filters || filters.length === 0) return { results: [], truncated: false };
      return searchByCategory(filters, bbox, options?.signal, dispatch);
    },
    async searchText(query, bbox, options): Promise<PoiSearchOutcome> {
      return searchByText(query, bbox, options?.signal, dispatch);
    },
    async searchFiltered(category, attributes, bbox, options): Promise<PoiSearchOutcome> {
      const filters = CATEGORY_FILTERS[category];
      if (!filters) {
        throw Object.assign(new Error(`Unknown category: ${category}`), { statusCode: 400 });
      }
      return searchByCategoryWithAttributes(filters, attributes, bbox, options?.signal, dispatch);
    },
    // Overpass tag queries are language-agnostic (results come straight from OSM
    // tags), so the orchestrator's optional `lang` is intentionally not forwarded
    // here — matching searchByCategoryWithAttributes above.
    async searchByFilter(filter, bbox, options) {
      return searchByFilter(filter, bbox, options?.signal, dispatch);
    },
  };
}
export const overpassProvider = provider();

export function setup(ctx: IntegrationContext): void {
  const product = overpassChProduct(ctx, "poi");
  if (!product) {
    if (ctx.config.overpassChMode !== "primary") ctx.registerPoiSearchProvider(overpassProvider);
    return;
  }
  const dispatch: typeof overpassQuery = async (query, options = {}) => {
    const timeout = AbortSignal.timeout(45_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const remote = async () => {
      signal.throwIfAborted();
      const contributors = resolveIntegrationContributors(ctx, [product.sourceId]);
      const response = await product
        .post(`data=${encodeURIComponent(query)}`, signal)
        .catch((error: unknown) => {
          signal.throwIfAborted();
          if ((error as { status?: number })?.status === 429) throw new OverpassRateLimitError();
          throw new OverpassUnavailableError();
        });
      if (response.status === 429) throw new OverpassRateLimitError();
      if (response.status !== 200) throw new OverpassUnavailableError();
      const data = JSON.parse(response.body) as OverpassResponse;
      if (!Array.isArray(data?.elements) || isOverpassRuntimeLimit(data.remark))
        throw new OverpassUnavailableError();
      return { elements: data.elements, contributors };
    };
    if (product.mode === "primary") return remote();
    const before = getOsmQueryEngineState();
    const eligible = () =>
      before === getOsmQueryEngineState() && before.selectionVerified && before.engines.length > 0;
    const coverage = () =>
      eligible() && product.mode !== "outage" && (before.coverageExpiresAt ?? 0) > Date.now();
    let local: OverpassResponse;
    try {
      local = await overpassQuery(query, { ...options, signal });
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof OverpassUnavailableError &&
        ((error.reason === "outside-coverage" && coverage()) ||
          (eligible() &&
            product.mode !== "coverage" &&
            (error.reason === "outage" || error.reason === "timeout")))
      )
        return remote();
      throw error;
    }
    if (local.partial && coverage()) {
      try {
        return await remote();
      } catch {
        signal.throwIfAborted();
      }
    }
    return local;
  };
  ctx.registerPoiSearchProvider(provider(dispatch));
}
