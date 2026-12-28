import { OSM_SEARCH_SCHEMA_VERSION } from "@openmapx/core/published-data";
import type { CacheClient } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  createPassthroughCache,
  fakeDatabaseClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoundedSingleFlight } from "../../../apps/api/src/utils/bounded-single-flight.js";
import { createOsmAliasSuggestionProvider } from "../provider.js";

describe("OSM alias suggestion provider", () => {
  it("uses normalized parameterized lookup and maps exact code evidence", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ exists: true }])
      .mockResolvedValueOnce([
        { epoch: "epoch-1", status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION },
      ])
      .mockResolvedValueOnce([
        {
          osm_type: "node",
          osm_id: "42",
          name: "Frankfurt Airport",
          lat: 50.03,
          lng: 8.57,
          category: "aeroway/aerodrome",
          tags: { wikidata: "Q46033" },
          importance: 0.9,
          display_value: "FRA",
          normalized_term: "fra",
          kind: "authoritative_code",
          namespace: "iata",
        },
      ]);
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "FRA", lang: "en", limit: 8 },
      { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY },
    );

    expect(execute.mock.calls[2]?.[1]).toEqual(["fra", true, 8, null, null, true]);
    expect(result.suggestions[0]).toMatchObject({
      id: "osm:node/42",
      ids: { osm: "node/42", wikidata: "Q46033" },
      searchMatch: { kind: "authoritative_code", value: "FRA", namespace: "iata" },
    });
    expect(result.suggestions[0]?.contributors).toEqual(result.attributions);
    expect(result.attributions).toEqual([
      expect.objectContaining({
        sourceId: "openstreetmap",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Data",
              license: {
                kind: "spdx",
                expression: "ODbL-1.0",
                url: "https://opendatacommons.org/licenses/odbl/1-0/",
              },
            },
          ],
        } as const,
      }),
    ]);
  });

  it("passes lowercase acronym intent and proximity to the SQL gate", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ exists: true }])
      .mockResolvedValueOnce([
        { epoch: "epoch-2", status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION },
      ])
      .mockResolvedValueOnce([]);
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    await provider.searchSuggestions(
      { query: "uncc", lang: "en", limit: 4, proximity: [-80.73, 35.3] },
      { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY },
    );

    expect(execute.mock.calls[2]?.[1]).toEqual(["uncc", true, 4, -80.73, 35.3, false]);
    expect(String(execute.mock.calls[2]?.[0])).toContain("ST_DWithin");
  });

  it("returns nothing, without reading the index, until an index is built", async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ exists: false }]);
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "FRA", lang: "en", limit: 8 },
      { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY },
    );

    expect(result).toEqual({ suggestions: [], attributions: [], freshnessSeconds: 86_400 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(String(execute.mock.calls[0]?.[0])).toContain("to_regclass('osm_search.index_state')");
  });
});

describe("OSM alias index_state reads", () => {
  const options = { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY };
  const search = { query: "FRA", lang: "en", limit: 8 };
  const readsOf = (execute: ReturnType<typeof vi.fn>, table: string) =>
    execute.mock.calls.filter(([sql]) => String(sql).includes(table)).length;

  /** Shares work in flight as the host's cache does, and stores nothing. */
  function sharingCache(): CacheClient {
    const flights = new BoundedSingleFlight(10);
    return {
      ...createPassthroughCache(),
      withCache: (key, _ttl, load, signal) => flights.run(key, load, signal),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the index state again after 5 seconds and then answers from the new epoch", async () => {
    vi.useFakeTimers();
    let epoch = "epoch-1";
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ exists: true }];
      if (sql.includes("osm_search.index_state")) {
        return [{ epoch, status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
      }
      return [];
    });
    const entries = new Map<string, { value: unknown; until: number }>();
    const cache: CacheClient = {
      ...createPassthroughCache(),
      withCache: async <T>(
        key: string,
        ttl: number,
        load: (operationSignal: AbortSignal) => Promise<T>,
      ) => {
        const entry = entries.get(key);
        if (entry && Date.now() < entry.until) return entry.value as T;
        const value = await load(new AbortController().signal);
        entries.set(key, { value, until: Date.now() + ttl * 1_000 });
        return value;
      },
    };
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache }),
    );

    await provider.searchSuggestions(search, options);
    // Releases with another schema version share the cache during an update.
    expect([...entries.keys()]).toContain(`index-state:${OSM_SEARCH_SCHEMA_VERSION}`);
    const searchReads = readsOf(execute, "osm_search.terms");
    await provider.searchSuggestions({ ...search, query: "MUC" }, options);
    expect(readsOf(execute, "osm_search.index_state")).toBe(2);
    expect(readsOf(execute, "osm_search.terms")).toBe(2 * searchReads);

    epoch = "epoch-2";
    vi.advanceTimersByTime(4_999);
    await provider.searchSuggestions(search, options);
    expect(readsOf(execute, "osm_search.terms")).toBe(2 * searchReads);

    vi.advanceTimersByTime(1);
    await provider.searchSuggestions(search, options);
    expect(readsOf(execute, "osm_search.index_state")).toBe(4);
    expect(readsOf(execute, "osm_search.terms")).toBe(3 * searchReads);
  });

  it("shares the reads of equal searches and finishes them when one caller leaves", async () => {
    const leaving = new AbortController();
    const epoch = "epoch-1";
    const execute = vi.fn(
      async (sql: string, _params?: unknown[], call?: { signal?: AbortSignal }) => {
        if (sql.includes("to_regclass")) return [{ exists: true }];
        if (sql.includes("osm_search.index_state")) {
          return [{ epoch, status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
        }
        leaving.abort(new Error("caller left"));
        call?.signal?.throwIfAborted();
        return [];
      },
    );
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache: sharingCache() }),
    );

    const left = provider.searchSuggestions(search, { ...options, signal: leaving.signal });
    const others = Array.from({ length: 10 }, () => provider.searchSuggestions(search, options));

    await expect(left).rejects.toThrow("caller left");
    expect(await Promise.all(others)).toHaveLength(10);
    expect(readsOf(execute, "osm_search.index_state")).toBe(2);
  });

  it("cancels an index state read nobody waits for, so the next search is not held up", async () => {
    const epoch = "epoch-1";
    const execute = vi.fn(
      async (sql: string, _params?: unknown[], call?: { signal?: AbortSignal }) => {
        if (execute.mock.calls.length === 1) {
          return new Promise<never>((_resolve, reject) => {
            call?.signal?.addEventListener("abort", () => reject(call.signal?.reason));
          });
        }
        if (sql.includes("to_regclass")) return [{ exists: true }];
        if (sql.includes("osm_search.index_state")) {
          return [{ epoch, status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
        }
        return [];
      },
    );
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache: sharingCache() }),
    );

    const typing = new AbortController();
    const abandoned = provider.searchSuggestions(search, { ...options, signal: typing.signal });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    typing.abort(new Error("kept typing"));
    await expect(abandoned).rejects.toThrow("kept typing");

    const next = await provider.searchSuggestions({ ...search, query: "MUC" }, options);
    expect(next.suggestions).toEqual([]);
    expect(execute.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  }, 2_000);

  it("does not cache transient DB errors when reading index_state", async () => {
    vi.useFakeTimers();
    let fail = true;
    const execute = vi.fn(async (sql: string) => {
      if (fail) throw new Error("ECONNRESET: connection dropped");
      if (sql.includes("to_regclass")) return [{ exists: true }];
      if (sql.includes("osm_search.index_state")) {
        return [{ epoch: "epoch-1", status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
      }
      return [];
    });
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    await expect(
      provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options),
    ).rejects.toThrow("ECONNRESET: connection dropped");

    // DB recovers immediately (0ms elapsed): next call must retry without waiting 5s.
    fail = false;
    const recovered = await provider.searchSuggestions(
      { query: "FRA", lang: "en", limit: 8 },
      options,
    );
    expect(recovered.suggestions).toEqual([]);
    const metaQueries = execute.mock.calls.filter(([sql]) =>
      String(sql).includes("osm_search.index_state"),
    );
    expect(metaQueries).toHaveLength(3);
  });
});
