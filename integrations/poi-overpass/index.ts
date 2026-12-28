import {
  CATEGORY_FILTERS,
  isOverpassRuntimeLimit,
  type OverpassPoiOutcome,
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
import { formatStreetLine } from "@openmapx/provider-kit/geocoding";
import type { PoiSearchOutcome, PoiSearchProvider } from "@openmapx/provider-kit/poi-search";

const PRESET_SENTINEL = "__preset__";

/** Writes each address in the order of its country: "1515 Broadway", "Hauptstraße 5". */
async function withAddresses(search: Promise<OverpassPoiOutcome>): Promise<PoiSearchOutcome> {
  const { results, ...outcome } = await search;
  // Loaded with the first search: it reads the borders of the world.
  const { iso1A2Code } = await import("@rapideditor/country-coder");
  return {
    ...outcome,
    results: results.map(({ addressComponents = {}, ...place }) => {
      const { road, place: hamlet, house_number, country_code } = addressComponents;
      // A hamlet stands in for the street only with a number: alone it is the address of every
      // place in it.
      const street = road ?? (house_number ? hamlet : undefined);
      if (!street || !house_number) return { ...place, address: street };
      const country = /^[a-z]{2}$/.test(country_code ?? "")
        ? country_code
        : iso1A2Code(place.coordinates)?.toLowerCase();
      const address = formatStreetLine({ road: street, house_number, country_code: country });
      return { ...place, address };
    }),
  };
}

function provider(dispatch?: typeof overpassQuery): PoiSearchProvider {
  return {
    id: "overpass",
    categories: [...Object.keys(CATEGORY_FILTERS), PRESET_SENTINEL],
    fusionRole: "base",
    async search(category, bbox, options): Promise<PoiSearchOutcome> {
      if (options?.osmTags) {
        // Preset path: tag-set must be ANDed; wildcards (`"*"`) become key-existence
        // predicates. Bypasses CATEGORY_FILTERS entirely.
        return withAddresses(searchByOsmTags(options.osmTags, bbox, options?.signal, dispatch));
      }
      const filters = CATEGORY_FILTERS[category];
      if (!filters || filters.length === 0) return { results: [], truncated: false };
      return withAddresses(searchByCategory(filters, bbox, options?.signal, dispatch));
    },
    async searchText(query, bbox, options): Promise<PoiSearchOutcome> {
      return withAddresses(searchByText(query, bbox, options?.signal, dispatch));
    },
    async searchFiltered(category, attributes, bbox, options): Promise<PoiSearchOutcome> {
      const filters = CATEGORY_FILTERS[category];
      if (!filters) {
        throw Object.assign(new Error(`Unknown category: ${category}`), { statusCode: 400 });
      }
      return withAddresses(
        searchByCategoryWithAttributes(filters, attributes, bbox, options?.signal, dispatch),
      );
    },
    // Overpass tag queries are language-agnostic (results come straight from OSM
    // tags), so the orchestrator's optional `lang` is intentionally not forwarded
    // here — matching searchByCategoryWithAttributes above.
    async searchByFilter(filter, bbox, options) {
      return withAddresses(searchByFilter(filter, bbox, options?.signal, dispatch));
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
    const before = getOsmQueryEngineState();
    const revision = before.policyRevision?.() ?? "";
    const primary = product.mode === "primary";
    const check = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (before.confirmPolicy && !(await before.confirmPolicy(revision)))
        throw new OverpassUnavailableError();
      if (
        !primary &&
        (before !== getOsmQueryEngineState() || !before.selectionVerified || !before.engines.length)
      )
        throw new OverpassUnavailableError();
      signal.throwIfAborted();
    };
    const remote = async () => {
      signal.throwIfAborted();
      const contributors = resolveIntegrationContributors(ctx, [product.sourceId]);
      const response = await product
        .post(`data=${encodeURIComponent(query)}`, signal, check)
        .catch((error: unknown) => {
          signal.throwIfAborted();
          if ((error as { status?: number })?.status === 429) throw new OverpassRateLimitError();
          throw new OverpassUnavailableError();
        });
      await check(signal);
      if (response.status === 429) throw new OverpassRateLimitError();
      if (response.status !== 200) throw new OverpassUnavailableError();
      const data = JSON.parse(response.body) as OverpassResponse;
      if (!Array.isArray(data?.elements) || isOverpassRuntimeLimit(data.remark))
        throw new OverpassUnavailableError();
      return { elements: data.elements, contributors };
    };
    if (primary) return remote();
    // None of the current OSM query engines attests its loaded index.
    // Even a reported partial answer is insufficient for geographic egress.
    try {
      return await overpassQuery(query, { ...options, signal });
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof OverpassUnavailableError &&
        product.mode !== "coverage" &&
        (error.reason === "outage" || error.reason === "timeout")
      ) {
        await check(signal);
        return remote();
      }
      throw error;
    }
  };
  ctx.registerPoiSearchProvider(provider(dispatch));
}
