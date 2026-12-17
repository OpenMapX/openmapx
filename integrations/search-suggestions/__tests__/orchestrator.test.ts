import type { SearchSuggestion, SearchSuggestionProviderResult } from "@openmapx/core";
import {
  ProviderCancelledError,
  type SearchSuggestionProvider,
} from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { createSearchSuggestionsOrchestrator } from "../orchestrator.js";

function suggestion(
  provider: string,
  kind: SearchSuggestion["searchMatch"]["kind"],
  value: string,
): SearchSuggestion {
  return {
    id: `${provider}:${value}`,
    label: `${provider} ${value} place`,
    coordinates: [8 + provider.length / 100, 50],
    type: "poi",
    searchMatch: { kind, value, normalized: value.toLowerCase() },
    importance: 0.5,
    provider,
  };
}

function provider(id: string, result: SearchSuggestionProviderResult): SearchSuggestionProvider {
  return { id, searchSuggestions: vi.fn().mockResolvedValue(result) };
}

function context(providers: SearchSuggestionProvider[]) {
  const ctx = createMockIntegrationContext();
  ctx.getIntegrationsByDomain = () =>
    providers.map((item) => ({
      id: item.id,
      manifest: {} as never,
      config: {},
      directory: "",
      isBuiltIn: true,
      enabled: true,
      providers: new Map([["search-suggestions", [item]]]),
      strings: {},
      loadState: "loaded",
      shutdownHandlers: [],
    }));
  return ctx;
}

describe("search suggestion fan-out", () => {
  it("combines two observations of a restaurant and credits both retained IDs", async () => {
    const osm = { sourceId: "osm", name: "OpenStreetMap" };
    const overture = { sourceId: "overture", name: "Overture Maps" };
    const restaurant = {
      ...suggestion("osm", "name", "Trattoria Roma"),
      id: "osm:node/42",
      ids: { osm: "node/42" },
      label: "Trattoria Roma",
      rawCategory: "amenity/restaurant",
      sublabel: "Main Street 7, Berlin",
    };
    const gers = "540af3e8-50fa-4ce4-af4a-0fbe932f1e60";
    const second: SearchSuggestion = {
      ...restaurant,
      sublabel: undefined,
      address: restaurant.sublabel,
      provider: "overture",
      id: `overture:${gers}`,
      ids: { overture: gers },
      label: "Trattoria Roma Berlin",
      coordinates: [8.03, 50.0001],
    };
    const ctx = context([
      provider("geocoding", {
        suggestions: [],
        autocomplete: [restaurant],
        attributions: [osm],
        freshnessSeconds: 300,
      }),
      provider("overture", {
        suggestions: [second],
        attributions: [overture],
        freshnessSeconds: 300,
      }),
    ]);
    const result = await createSearchSuggestionsOrchestrator(ctx).search({
      query: "Trattoria Roma",
      lang: "en",
      limit: 8,
    });
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]).toMatchObject({
      ids: { osm: "node/42", overture: gers },
      fieldContributors: { "ids.osm": [osm], "ids.overture": [overture] },
    });
    expect(result.attributions).toEqual(expect.arrayContaining([osm, overture]));
  });

  it("ranks authoritative, alias, then generated matches", async () => {
    const rows = [
      suggestion("generated", "generated_acronym", "FRA"),
      suggestion("alias", "explicit_alias", "FRA"),
      suggestion("airport", "authoritative_code", "FRA"),
    ];
    const ctx = context(
      rows.map((row) =>
        provider(row.provider, {
          suggestions: [row],
          attributions: [{ sourceId: row.provider, name: row.provider }],
          freshnessSeconds: 300,
        }),
      ),
    );

    const result = await createSearchSuggestionsOrchestrator(ctx).search({
      query: "FRA",
      lang: "en",
      limit: 8,
    });

    expect(result.suggestions.map((row) => row.searchMatch?.kind)).toEqual([
      "authoritative_code",
      "explicit_alias",
      "generated_acronym",
    ]);
    expect(result.partial).toBe(false);
  });

  it("returns successful rows and partial=true after one provider fails", async () => {
    const good = provider("good", {
      suggestions: [suggestion("good", "authoritative_code", "FRA")],
      attributions: [{ sourceId: "good", name: "Good" }],
      freshnessSeconds: 300,
    });
    const bad: SearchSuggestionProvider = {
      id: "bad",
      searchSuggestions: vi.fn().mockRejectedValue(new Error("upstream unavailable")),
    };

    const result = await createSearchSuggestionsOrchestrator(context([good, bad])).search({
      query: "FRA",
      lang: "en",
      limit: 8,
    });

    expect(result.suggestions).toHaveLength(1);
    expect(result.partial).toBe(true);
    expect(result.attributions).toEqual([{ sourceId: "good", name: "Good" }]);
  });

  it("does not call policy-disallowed integrations", async () => {
    const blocked = provider("blocked", {
      suggestions: [],
      attributions: [],
      freshnessSeconds: 300,
    });
    const ctx = context([blocked]);
    ctx.getDisallowedIntegrationIds = async () => new Set(["blocked"]);

    const result = await createSearchSuggestionsOrchestrator(ctx).search({
      query: "FRA",
      lang: "en",
      limit: 8,
    });

    expect(blocked.searchSuggestions).not.toHaveBeenCalled();
    expect(result).toEqual({ suggestions: [], attributions: [], partial: false });
  });

  it("returns ready catalog rows at one deadline even with slow providers queued", async () => {
    vi.useFakeTimers();
    try {
      const slow = vi.fn<SearchSuggestionProvider["searchSuggestions"]>(
        () => new Promise(() => {}),
      );
      const catalog = provider("poi-search", {
        suggestions: [],
        autocomplete: [{ id: "coffee", label: "Coffee", type: "category" }],
        attributions: [],
        freshnessSeconds: 300,
      });
      const ctx = context([
        ...Array.from({ length: 6 }, (_, index) => ({
          id: `slow-${index}`,
          searchSuggestions: slow,
        })),
        catalog,
      ]);
      const work = createSearchSuggestionsOrchestrator(ctx).search({
        query: "coffee",
        lang: "en",
        limit: 8,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(work).resolves.toMatchObject({
        suggestions: [{ id: "coffee" }],
        partial: true,
      });
      expect(slow).toHaveBeenCalledTimes(4);
      for (const [, call] of slow.mock.calls) expect(call.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ranks again after a lower duplicate supplies fame, before applying the limit", async () => {
    const ctx = context([
      provider("geocoding", {
        suggestions: [],
        autocomplete: [
          { id: "other", label: "Paris", type: "region", fame: 0.3 },
          { id: "city", label: "Paris", type: "region" },
          { id: "city", label: "Ville de Paris", type: "region", fame: 1 },
        ],
        attributions: [],
        freshnessSeconds: 300,
      }),
    ]);
    const result = await createSearchSuggestionsOrchestrator(ctx).search({
      query: "Paris",
      lang: "en",
      limit: 1,
    });
    expect(result.suggestions).toMatchObject([{ id: "city", label: "Paris", fame: 1 }]);
  });

  it("aborts timed-out provider work and records timeout separately", async () => {
    vi.useFakeTimers();
    const recordProviderCall = vi.fn();
    let providerSignal: AbortSignal | undefined;
    const slow: SearchSuggestionProvider = {
      id: "slow",
      searchSuggestions: vi.fn(async (_query, { signal }) => {
        providerSignal = signal;
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        throw new Error("unreachable");
      }),
    };
    const ctx = context([slow]);
    installHostCapabilities(ctx, { metricsRecorder: { recordProviderCall } });
    const work = createSearchSuggestionsOrchestrator(ctx).search({
      query: "FRA",
      lang: "en",
      limit: 8,
    });

    await vi.advanceTimersByTimeAsync(1_200);

    await expect(work).resolves.toMatchObject({ partial: true, suggestions: [] });
    expect(providerSignal?.aborted).toBe(true);
    expect(recordProviderCall).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "timeout" }),
      expect.any(Number),
    );
    vi.useRealTimers();
  });

  it("rejects caller cancellation instead of returning a cacheable partial result", async () => {
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    const slow: SearchSuggestionProvider = {
      id: "slow",
      searchSuggestions: async (_query, { signal }) => {
        providerStarted();
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        throw new Error("unreachable");
      },
    };
    const controller = new AbortController();
    const ctx = context([slow]);
    const recordFailure = vi.fn(async () => {});
    const recordProviderCall = vi.fn();
    installHostCapabilities(ctx, { metricsRecorder: { recordProviderCall } });
    installHostCapabilities(ctx, {
      providerHealth: {
        isHealthy: async () => true,
        recordSuccess: async () => {},
        recordFailure,
        getSnapshot: vi.fn(),
      },
    });
    const work = createSearchSuggestionsOrchestrator(ctx).search(
      { query: "FRA", lang: "en", limit: 8 },
      controller.signal,
    );
    await started;

    controller.abort(new Error("caller left"));

    await expect(work).rejects.toBeInstanceOf(ProviderCancelledError);
    await vi.waitFor(() =>
      expect(recordProviderCall).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: "slow", outcome: "cancelled" }),
        expect.any(Number),
      ),
    );
    expect(recordFailure).not.toHaveBeenCalled();
  });
});

it("unions only row snapshots after ranking/capping a mixed-feed response", async () => {
  const a = { sourceId: "a", name: "A" };
  const b = { sourceId: "b", name: "B" };
  const ctx = context([
    provider("mixed", {
      suggestions: [
        {
          ...suggestion("mixed", "authoritative_code", "FRA"),
          contributors: [a],
          sourceIds: ["a"],
        },
        { ...suggestion("mixed", "keyword", "Frankfurt"), contributors: [b], sourceIds: ["b"] },
      ],
      attributions: [a, b],
      freshnessSeconds: 300,
    }),
  ]);
  const response = await createSearchSuggestionsOrchestrator(ctx).search({
    query: "FRA",
    lang: "en",
    limit: 1,
  });
  expect(response.suggestions).toHaveLength(1);
  expect(response.attributions).toEqual([a]);
});
