import { NOTABLE_PLACES_SCHEMA_VERSION } from "@openmapx/core/published-data";
import type { CacheClient } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  createPassthroughCache,
  fakeDatabaseClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoundedSingleFlight } from "../../../apps/api/src/utils/bounded-single-flight.js";
import { createNotablePlacesSuggestionProvider } from "../provider.js";

const options = { signal: new AbortController().signal, deadlineAt: Number.POSITIVE_INFINITY };

function readyIndex(rows: unknown[]) {
  return vi
    .fn()
    .mockResolvedValueOnce([{ exists: true }])
    .mockResolvedValueOnce([
      { epoch: "epoch-1", status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION },
    ])
    .mockResolvedValueOnce(rows);
}

describe("notable-places suggestion provider", () => {
  it("names the place in the app's language and keeps the name that matched", async () => {
    const execute = readyIndex([
      {
        qid: "Q19675",
        kind: "place",
        lat: 48.861,
        lng: 2.336,
        fame: 0.89,
        matched: "Louvre",
        normalized: "louvre",
        label: "Louvre Museum",
        description: "art museum in Paris, France",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "Louvre", lang: "en", limit: 8, proximity: [13.4, 52.52] },
      options,
    );

    expect(execute.mock.calls[2]?.[1]).toEqual(["louvre", 8, "en", 13.4, 52.52]);
    expect(result.suggestions).toEqual([
      expect.objectContaining({
        id: "wikidata:Q19675",
        ids: { wikidata: "Q19675" },
        label: "Louvre Museum",
        sublabel: "art museum in Paris, France",
        coordinates: [2.336, 48.861],
        type: "poi",
        searchMatch: { kind: "name", value: "Louvre", normalized: "louvre" },
        fame: 0.89,
        provider: "search-notable-places",
      }),
    ]);
    expect(result.suggestions[0]?.contributors).toEqual(result.attributions);
    expect(result.attributions).toEqual([
      expect.objectContaining({
        sourceId: "wikidata",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Data",
              license: {
                kind: "spdx",
                expression: "CC0-1.0",
                url: "https://creativecommons.org/publicdomain/zero/1.0/",
              },
            },
          ],
          declarations: [
            { text: "CC0-1.0", url: "https://www.wikidata.org/wiki/Wikidata:Licensing" },
          ],
        } as const,
      }),
    ]);
  });

  it("shows the name that matched when the app's label leaves out what was typed", async () => {
    const execute = readyIndex([
      {
        qid: "Q48435",
        kind: "place",
        lat: 41.4,
        lng: 2.17,
        fame: 0.8,
        matched: "Sagrada Família",
        normalized: "sagrada familia",
        label: "Basilica and Expiatory Church of the Holy Family",
        otherLabels: ["Basilica and Expiatory Church of the Holy Family"],
        description: "basilica in Barcelona",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "sagrada familia", lang: "en", limit: 8 },
      options,
    );

    expect(result.suggestions[0]?.label).toBe("Sagrada Família");
  });

  it("prefers a full name in another language to a bare alias that reads as somewhere else", async () => {
    const execute = readyIndex([
      {
        qid: "Q131402",
        kind: "place",
        lat: 48.354,
        lng: 11.786,
        fame: 0.7,
        iata: "MUC",
        matched: "München",
        normalized: "munchen",
        label: "Munich Airport",
        otherLabels: ["Flughafen München", "Munich Airport"],
        description: "international airport serving Munich",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "münchen", lang: "en", limit: 8 },
      options,
    );

    expect(result.suggestions[0]).toMatchObject({
      label: "Flughafen München",
      searchMatch: { value: "München" },
    });
  });

  it("offers a city found by its name in another language as a city", async () => {
    const execute = readyIndex([
      {
        qid: "Q220",
        kind: "settlement",
        lat: 41.893,
        lng: 12.483,
        fame: 1,
        matched: "Rom",
        normalized: "rom",
        label: "Rome",
        description: "capital and largest city of Italy",
      },
      {
        qid: "Q36947",
        kind: "settlement",
        lat: -12.97,
        lng: -38.51,
        fame: 0.9,
        matched: "Roma Negra",
        normalized: "roma negra",
        label: "Salvador",
        description: "capital of Bahia",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "rom", lang: "en", limit: 8 },
      options,
    );

    expect(result.suggestions[0]).toMatchObject({
      label: "Rome",
      type: "region",
      rawCategory: "place/city",
      searchMatch: { value: "Rom", normalized: "rom" },
      fame: 1,
    });
    // A city keeps its own name; a nickname is only what matched.
    expect(result.suggestions[1]?.label).toBe("Salvador");
  });

  it("offers famous places spelled close to text that names nothing exactly", async () => {
    const execute = readyIndex([]).mockResolvedValueOnce([
      {
        qid: "Q48435",
        kind: "place",
        lat: 41.4,
        lng: 2.17,
        fame: 0.8,
        matched: "Sagrada Família",
        normalized: "sagrada familia",
        label: "Basilica and Expiatory Church of the Holy Family",
        otherLabels: ["Basilica and Expiatory Church of the Holy Family", "Sagrada Família"],
        description: "basilica in Barcelona",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "sagrada famila", lang: "en", limit: 8 },
      options,
    );

    // Two slips are allowed from 8 letters on.
    expect(execute.mock.calls[3]?.[1]).toEqual(["sagrada famila", 3, "en", 2]);
    expect(result.suggestions).toEqual([
      expect.objectContaining({
        label: "Sagrada Família",
        searchMatch: {
          kind: "near_name",
          value: "Sagrada Família",
          normalized: "sagrada familia",
        },
      }),
    ]);
  });

  it("looks for no near spelling when the text names a place exactly", async () => {
    const execute = readyIndex([
      {
        qid: "Q243",
        kind: "place",
        lat: 48.858,
        lng: 2.294,
        fame: 0.95,
        matched: "Eiffel Tower",
        normalized: "eiffel tower",
        label: "Eiffel Tower",
        otherLabels: ["Eiffelturm", "Eiffel Tower"],
        description: "tower in Paris",
      },
    ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    await provider.searchSuggestions({ query: "eiffel tower", lang: "en", limit: 8 }, options);

    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("answers nothing until a snapshot is published, without reading the index", async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ exists: false }]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "louvre", lang: "en", limit: 8 },
      options,
    );

    expect(result.suggestions).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("answers nothing from a snapshot an older builder wrote", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ exists: true }])
      .mockResolvedValueOnce([
        { epoch: "epoch-1", status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION + 1 },
      ]);
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions(
      { query: "louvre", lang: "en", limit: 8 },
      options,
    );

    expect(result.suggestions).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("leaves queries too short to say anything about fame alone", async () => {
    const execute = vi.fn();
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    const result = await provider.searchSuggestions({ query: "lo", lang: "en", limit: 8 }, options);

    expect(result.suggestions).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("notable-places index_state reads", () => {
  const search = { query: "louvre", lang: "en", limit: 8 };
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
      if (sql.includes("notable_places.index_state")) {
        return [{ epoch, status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION }];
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
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache }),
    );

    await provider.searchSuggestions(search, options);
    // Releases with another schema version share the cache during an update.
    expect([...entries.keys()]).toContain(`index-state:${NOTABLE_PLACES_SCHEMA_VERSION}`);
    const searchReads = readsOf(execute, "notable_places.names");
    await provider.searchSuggestions({ ...search, query: "eiffel" }, options);
    expect(readsOf(execute, "notable_places.index_state")).toBe(2);
    expect(readsOf(execute, "notable_places.names")).toBe(2 * searchReads);

    epoch = "epoch-2";
    vi.advanceTimersByTime(4_999);
    await provider.searchSuggestions(search, options);
    expect(readsOf(execute, "notable_places.names")).toBe(2 * searchReads);

    vi.advanceTimersByTime(1);
    await provider.searchSuggestions(search, options);
    expect(readsOf(execute, "notable_places.index_state")).toBe(4);
    expect(readsOf(execute, "notable_places.names")).toBe(3 * searchReads);
  });

  it("shares the reads of equal searches and finishes them when one caller leaves", async () => {
    const leaving = new AbortController();
    const epoch = "epoch-1";
    const execute = vi.fn(
      async (sql: string, _params?: unknown[], call?: { signal?: AbortSignal }) => {
        if (sql.includes("to_regclass")) return [{ exists: true }];
        if (sql.includes("notable_places.index_state")) {
          return [{ epoch, status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION }];
        }
        leaving.abort(new Error("caller left"));
        call?.signal?.throwIfAborted();
        return [];
      },
    );
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache: sharingCache() }),
    );

    const left = provider.searchSuggestions(search, { ...options, signal: leaving.signal });
    const others = Array.from({ length: 10 }, () => provider.searchSuggestions(search, options));

    await expect(left).rejects.toThrow("caller left");
    expect(await Promise.all(others)).toHaveLength(10);
    expect(readsOf(execute, "notable_places.index_state")).toBe(2);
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
        if (sql.includes("notable_places.index_state")) {
          return [{ epoch, status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION }];
        }
        return [];
      },
    );
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute), cache: sharingCache() }),
    );

    const typing = new AbortController();
    const abandoned = provider.searchSuggestions(search, { ...options, signal: typing.signal });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    typing.abort(new Error("kept typing"));
    await expect(abandoned).rejects.toThrow("kept typing");

    const next = await provider.searchSuggestions({ ...search, query: "eiffel" }, options);
    expect(next.suggestions).toEqual([]);
    expect(execute.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  }, 2_000);

  it("does not cache transient DB errors when reading index_state", async () => {
    vi.useFakeTimers();
    let fail = true;
    const execute = vi.fn(async (sql: string) => {
      if (fail) throw new Error("ECONNRESET: connection dropped");
      if (sql.includes("to_regclass")) return [{ exists: true }];
      if (sql.includes("notable_places.index_state")) {
        return [
          { epoch: "epoch-1", status: "ready", schema_version: NOTABLE_PLACES_SCHEMA_VERSION },
        ];
      }
      return [];
    });
    const provider = createNotablePlacesSuggestionProvider(
      createMockIntegrationContext({ db: fakeDatabaseClient(execute) }),
    );

    await expect(
      provider.searchSuggestions({ query: "louvre", lang: "en", limit: 8 }, options),
    ).rejects.toThrow("ECONNRESET: connection dropped");

    // DB recovers immediately (0ms elapsed): next call must retry without waiting 5s.
    fail = false;
    const recovered = await provider.searchSuggestions(
      { query: "louvre", lang: "en", limit: 8 },
      options,
    );
    expect(recovered.suggestions).toEqual([]);
    const metaQueries = execute.mock.calls.filter(([sql]) =>
      String(sql).includes("notable_places.index_state"),
    );
    expect(metaQueries).toHaveLength(3);
  });
});
