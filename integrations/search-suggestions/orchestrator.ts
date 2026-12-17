import {
  type AutocompleteResult,
  hasSpecialistSearchPrefix,
  mergeAutocompleteSuggestions,
  type SearchSuggestionProviderResult,
  type SearchSuggestionQuery,
  type SearchSuggestionsResponse,
} from "@openmapx/core";
import {
  classifyProviderFailure,
  type HostIntegrationContext,
  type ProviderCallContext,
  ProviderCancelledError,
  ProviderTimeoutError,
  raceCallerAbort,
  runWithProviderDeadline,
  type SearchSuggestionProvider,
} from "@openmapx/integration-framework";
import {
  captureResultContributors,
  contributorsForRecords,
} from "@openmapx/mobility-core/contributors";
import { pMapSettled } from "p-map";

// Leave time within Enter's 2.5 s budget for transport and a weak-match lookup.
const FAN_OUT_TIMEOUT_MS = 1_000;
export const MAX_PROVIDER_CONCURRENCY = 4;

interface ProviderEntry {
  integrationId: string;
  provider: SearchSuggestionProvider;
}

interface SuccessfulProvider {
  entry: ProviderEntry;
  result: SearchSuggestionProviderResult;
}

function collectProviders(ctx: HostIntegrationContext): ProviderEntry[] {
  const entries: ProviderEntry[] = [];
  for (const integration of ctx.getIntegrationsByDomain("search-suggestions")) {
    const providers = (integration.providers.get("search-suggestions") ??
      []) as SearchSuggestionProvider[];
    for (const provider of providers) entries.push({ integrationId: integration.id, provider });
  }
  return entries;
}

async function invokeProvider(
  ctx: HostIntegrationContext,
  entry: ProviderEntry,
  query: SearchSuggestionQuery,
  call: ProviderCallContext,
): Promise<SuccessfulProvider> {
  const { signal } = call;
  if (signal.aborted) throw new ProviderCancelledError();
  const startedAt = Date.now();
  const healthy = (await ctx.providerHealth?.isHealthy(entry.provider.id)) ?? true;
  if (!healthy) {
    ctx.metricsRecorder?.recordProviderCall(
      { providerId: entry.provider.id, method: "searchSuggestions", outcome: "skipped" },
      Date.now() - startedAt,
    );
    throw new Error("search suggestion provider unavailable");
  }

  const probe = ctx.providerHealth?.heldProbe?.(entry.provider.id);
  try {
    signal.throwIfAborted();
    const result = await raceCallerAbort(entry.provider.searchSuggestions(query, call), signal);
    const elapsed = Date.now() - startedAt;
    await ctx.providerHealth?.recordSuccess(entry.provider.id, elapsed);
    ctx.metricsRecorder?.recordProviderCall(
      {
        providerId: entry.provider.id,
        method: "searchSuggestions",
        outcome: result.suggestions.length || result.autocomplete?.length ? "ok" : "empty",
      },
      elapsed,
    );
    return { entry, result };
  } catch (error) {
    const elapsed = Date.now() - startedAt;
    const reason = error instanceof Error ? error.message : "provider error";
    const outcome = classifyProviderFailure(error, signal);
    // A cancellation says nothing about the provider: metrics only, never health.
    if (outcome !== "caller_cancelled")
      await ctx.providerHealth?.recordFailure(entry.provider.id, elapsed, outcome, reason);
    else if (probe) await ctx.providerHealth?.releaseProbe?.(entry.provider.id, probe);
    ctx.metricsRecorder?.recordProviderCall(
      {
        providerId: entry.provider.id,
        method: "searchSuggestions",
        outcome:
          outcome === "caller_cancelled"
            ? "cancelled"
            : outcome === "timeout"
              ? "timeout"
              : "error",
      },
      elapsed,
    );
    throw error;
  }
}

export function createSearchSuggestionsOrchestrator(ctx: HostIntegrationContext): {
  search(
    query: SearchSuggestionQuery,
    signal?: AbortSignal,
    disallowed?: ReadonlySet<string>,
  ): Promise<SearchSuggestionsResponse>;
} {
  return {
    async search(query, signal, blocked) {
      const disallowed =
        blocked ?? (await ctx.getDisallowedIntegrationIds?.()) ?? new Set<string>();
      const rawPrefix = query.query.trim().length >= 2;
      const specialistPrefix = hasSpecialistSearchPrefix(query.query);
      const eligible = collectProviders(ctx).filter(({ integrationId }) => {
        if (integrationId === ctx.id || disallowed.has(integrationId)) return false;
        return integrationId === "geocoding" || integrationId === "poi-search"
          ? rawPrefix
          : specialistPrefix;
      });
      // Run the two local catalogs before slow providers can occupy every slot.
      eligible.sort(
        (a, b) =>
          Number(b.integrationId === "poi-search") - Number(a.integrationId === "poi-search"),
      );
      // Leave space for local filtering in the combined response without
      // increasing the eight candidates requested from each specialist.
      const { country, zoom, ...common } = query;
      const providerQuery = { ...common, limit: Math.min(query.limit, 8) };
      // Keep completed results in provider order even when the shared deadline
      // stops pMapSettled before it can return the outcomes of every call.
      const completed: SuccessfulProvider[] = [];
      try {
        await runWithProviderDeadline(
          (call) =>
            pMapSettled(
              eligible,
              async (entry, index) => {
                const input =
                  entry.integrationId === "poi-search"
                    ? { ...providerQuery, country }
                    : entry.integrationId === "geocoding"
                      ? { ...providerQuery, zoom }
                      : providerQuery;
                completed[index] = await invokeProvider(ctx, entry, input, call);
              },
              { concurrency: MAX_PROVIDER_CONCURRENCY, signal: call.signal },
            ),
          { signal, timeoutMs: FAN_OUT_TIMEOUT_MS },
        );
      } catch (error) {
        if (signal?.aborted) throw new ProviderCancelledError();
        if (!(error instanceof ProviderTimeoutError)) throw error;
      }
      if (signal?.aborted) throw new ProviderCancelledError();
      const successful = completed.filter(Boolean);
      const suggestions: AutocompleteResult[] = successful.flatMap(({ entry, result }) =>
        [...result.suggestions, ...(result.autocomplete ?? [])].map((suggestion) => ({
          ...suggestion,
          contributors: captureResultContributors(suggestion, result.attributions),
          provider: suggestion.provider || entry.integrationId,
          contributingProviders:
            suggestion.contributingProviders && suggestion.contributingProviders.length > 0
              ? suggestion.contributingProviders
              : [suggestion.provider || entry.integrationId],
        })),
      );
      const merged = mergeAutocompleteSuggestions(suggestions, {
        query: query.query,
        proximity: query.proximity,
        zoom: query.zoom,
      }).slice(0, query.limit);
      const attributions = contributorsForRecords(merged);
      return {
        suggestions: merged,
        attributions,
        partial:
          successful.length < eligible.length ||
          successful.some(({ result }) => result.freshnessSeconds < 300),
      };
    },
  };
}
