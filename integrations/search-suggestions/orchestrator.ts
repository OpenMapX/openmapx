import {
  type AutocompleteResult,
  mergeAutocompleteSuggestions,
  type SearchSuggestionProviderResult,
  type SearchSuggestionQuery,
  type SearchSuggestionsResponse,
} from "@openmapx/core";
import {
  classifyProviderFailure,
  type HostIntegrationContext,
  ProviderCancelledError,
  runWithProviderDeadline,
  type SearchSuggestionProvider,
} from "@openmapx/integration-framework";
import {
  captureResultContributors,
  contributorsForRecords,
} from "@openmapx/mobility-core/contributors";
import { pMapSettled } from "p-map";

export const PROVIDER_TIMEOUT_MS = 1_200;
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
  signal?: AbortSignal,
): Promise<SuccessfulProvider | null> {
  if (signal?.aborted) throw new ProviderCancelledError();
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
    const result = await runWithProviderDeadline(
      (providerContext) => entry.provider.searchSuggestions(query, providerContext),
      { signal, timeoutMs: PROVIDER_TIMEOUT_MS },
    );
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
      const eligible = collectProviders(ctx).filter(
        ({ integrationId }) => integrationId !== ctx.id && !disallowed.has(integrationId),
      );
      // Leave space for local filtering in the combined response without
      // increasing the eight candidates requested from each specialist.
      const { country, zoom, ...common } = query;
      const providerQuery = { ...common, limit: Math.min(query.limit, 8) };
      const settled = await pMapSettled(
        eligible,
        (entry) => {
          // Keep the new viewport hints with the integrations that use them.
          const input =
            entry.integrationId === "poi-search"
              ? { ...providerQuery, country }
              : entry.integrationId === "geocoding"
                ? { ...providerQuery, zoom }
                : providerQuery;
          return invokeProvider(ctx, entry, input, signal);
        },
        { concurrency: MAX_PROVIDER_CONCURRENCY, signal },
      ).catch((error: unknown) => {
        if (signal?.aborted) throw new ProviderCancelledError();
        throw error;
      });
      // Provider fan-out uses all-settled semantics so individual upstream
      // failures can produce a useful partial response. Caller cancellation is
      // different: it must escape as a rejection so cache layers never persist
      // a request-aborted empty result as successful shared data.
      if (signal?.aborted) throw new ProviderCancelledError();
      const successful = settled.flatMap((outcome) =>
        outcome.status === "fulfilled" && outcome.value ? [outcome.value] : [],
      );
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
          settled.some((outcome) => outcome.status === "rejected") ||
          successful.some(({ result }) => result.freshnessSeconds < 300),
      };
    },
  };
}
