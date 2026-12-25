import { OSM_SEARCH_SCHEMA_VERSION } from "@openmapx/core/published-data";
import {
  createMockIntegrationContext,
  fakeDatabaseClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("OSM alias index_state TTL cache", () => {
  const options = { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses cached index_state within the 5s TTL with zero extra metadata queries", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ exists: true }];
      if (sql.includes("osm_search.index_state")) {
        return [{ epoch: "epoch-1", status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
      }
      return [];
    });
    const cacheStore = new Map<string, unknown>();
    const ctx = createMockIntegrationContext({
      db: fakeDatabaseClient(execute),
      cache: {
        get: async () => null,
        set: async () => {},
        del: async () => {},
        withCache: async <T>(
          key: string,
          _ttl: number,
          fn: (operationSignal: AbortSignal) => Promise<T>,
        ) => {
          if (cacheStore.has(key)) return cacheStore.get(key) as T;
          const value = await fn(new AbortController().signal);
          cacheStore.set(key, value);
          return value;
        },
      },
    });
    const provider = createOsmAliasSuggestionProvider(ctx);

    await provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options);
    expect(execute).toHaveBeenCalledTimes(3);

    // Repeat cached query within TTL: 0 DB queries.
    await provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options);
    expect(execute).toHaveBeenCalledTimes(3);

    // Different query within TTL skips to_regclass + index_state and only runs search SQL.
    await provider.searchSuggestions({ query: "MUC", lang: "en", limit: 8 }, options);
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it("coalesces concurrent cold index_state checks via singleflight and isolates caller aborts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass")) {
        await gate;
        return [{ exists: true }];
      }
      if (sql.includes("osm_search.index_state")) {
        return [{ epoch: "epoch-1", status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
      }
      return [];
    });
    const provider = createOsmAliasSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const aborted = new AbortController();
    const pAborted = provider.searchSuggestions(
      { query: "FRA", lang: "en", limit: 8 },
      { signal: aborted.signal, deadlineAt: Number.POSITIVE_INFINITY },
    );
    const siblings = Array.from({ length: 10 }, () =>
      provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options),
    );
    aborted.abort(new Error("caller canceled"));
    release();

    await expect(pAborted).rejects.toThrow("caller canceled");
    const results = await Promise.all(siblings);
    expect(results).toHaveLength(10);

    const metaQueries = execute.mock.calls.filter(([sql]) =>
      String(sql).includes("osm_search.index_state"),
    );
    expect(metaQueries).toHaveLength(2);
  });

  it("re-reads index_state after the 5s TTL expires and picks up a new epoch", async () => {
    vi.useFakeTimers();
    let epoch = "epoch-1";
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ exists: true }];
      if (sql.includes("osm_search.index_state")) {
        return [{ epoch, status: "ready", schema_version: OSM_SEARCH_SCHEMA_VERSION }];
      }
      return [];
    });
    const seenKeys: string[] = [];
    const ctx = createMockIntegrationContext({
      db: fakeDatabaseClient(execute),
      cache: {
        get: async () => null,
        set: async () => {},
        del: async () => {},
        withCache: async <T>(
          key: string,
          _ttl: number,
          fn: (operationSignal: AbortSignal) => Promise<T>,
        ) => {
          seenKeys.push(key);
          return fn(new AbortController().signal);
        },
      },
    });
    const provider = createOsmAliasSuggestionProvider(ctx);

    await provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options);
    expect(seenKeys[0]).toContain(":epoch-1:");

    epoch = "epoch-2";
    vi.advanceTimersByTime(4_999);
    await provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options);
    expect(seenKeys[1]).toContain(":epoch-1:");

    vi.advanceTimersByTime(1);
    await provider.searchSuggestions({ query: "FRA", lang: "en", limit: 8 }, options);
    expect(seenKeys[2]).toContain(":epoch-2:");
  });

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
