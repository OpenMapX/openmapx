import { afterEach, describe, expect, it, vi } from "vitest";
import type { CacheClient } from "../src/cache.js";
import { filterCatalogByBbox } from "../src/gbfs-catalog.js";
import type { MobilityHttpTransport } from "../src/json-transport.js";

const cache: CacheClient = {
  get: async () => null,
  set: async () => undefined,
  del: async () => undefined,
  withCache: async (_key, _ttl, load) => load(new AbortController().signal),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("loadCatalog", () => {
  it("merges MobilityData CSV entries with Entur manifest datasets and deduplicates overlaps", async () => {
    const csv = [
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL",
      "NO,Voi Oslo,Oslo,voioslo,https://www.voi.com/,https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
      "DE,Nextbike Berlin,Berlin,nextbike-berlin,https://nextbike.de/,https://example.test/nextbike/gbfs",
    ].join("\n");

    const transport: MobilityHttpTransport = {
      userAgent: "OpenMapX/test",
      fetchText: vi.fn(async () => csv),
      async fetchJson<T>() {
        return {
          data: {
            datasets: [
              {
                system_id: "voioslo",
                versions: [
                  {
                    version: "2.3",
                    url: "https://api.entur.io/mobility/v2/gbfs/v2/voioslo/gbfs",
                  },
                  {
                    version: "3.0",
                    url: "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
                  },
                ],
              },
              {
                system_id: "oslobysykkel",
                versions: [
                  {
                    version: "3.0",
                    url: "https://api.entur.io/mobility/v2/gbfs/v3/oslobysykkel/gbfs",
                  },
                ],
              },
            ],
          },
          version: "3.0",
          ttl: 3600,
          last_updated: "2026-04-22T08:00:00Z",
        } as T;
      },
      hostMatchesAllowlist: vi.fn(),
      privateFeedHostAllowlist: vi.fn(() => []),
    };

    const { createGbfsCatalogClient } = await import("../src/gbfs-catalog.js");

    const entries = await createGbfsCatalogClient({ cache, transport }).loadCatalog();

    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          systemId: "nextbike-berlin",
          autoDiscoveryUrl: "https://example.test/nextbike/gbfs",
        }),
        expect.objectContaining({
          systemId: "voioslo",
          autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
        }),
        expect.objectContaining({
          systemId: "oslobysykkel",
          autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/oslobysykkel/gbfs",
          countryCode: "NO",
        }),
        expect.objectContaining({
          systemId: "sharedmobility.ch",
          autoDiscoveryUrl: "https://sharedmobility.ch/gbfs.json",
          countryCode: "CH",
        }),
      ]),
    );
    expect(entries.filter((entry) => entry.systemId === "voioslo")).toHaveLength(1);
  });

  it("fetches MobilityData CSV and Entur manifest concurrently while preserving deduplication order", async () => {
    const csvGate = Promise.withResolvers<string>();
    const enturStarted = Promise.withResolvers<void>();
    const csv = [
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL",
      "NO,Voi Oslo v2,Oslo,voioslo,https://www.voi.com/,https://api.entur.io/mobility/v2/gbfs/v2/voioslo/gbfs",
      "DE,Nextbike,Berlin,nextbike,https://nextbike.de/,https://example.test/nextbike/gbfs",
    ].join("\n");

    let fetchJsonCalls = 0;
    const transport: MobilityHttpTransport = {
      userAgent: "OpenMapX/test",
      fetchText: vi.fn(() => csvGate.promise),
      async fetchJson<T>() {
        fetchJsonCalls += 1;
        enturStarted.resolve();
        return {
          data: {
            datasets: [
              {
                system_id: "voioslo",
                versions: [
                  {
                    version: "3.0",
                    url: "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
                  },
                ],
              },
              {
                system_id: "oslobysykkel",
                versions: [
                  {
                    version: "3.0",
                    url: "https://api.entur.io/mobility/v2/gbfs/v3/oslobysykkel/gbfs",
                  },
                ],
              },
            ],
          },
          version: "3.0",
          ttl: 3600,
          last_updated: "2026-04-22T08:00:00Z",
        } as T;
      },
      hostMatchesAllowlist: vi.fn(),
      privateFeedHostAllowlist: vi.fn(() => []),
    };

    const { createGbfsCatalogClient } = await import("../src/gbfs-catalog.js");
    const loading = createGbfsCatalogClient({ cache, transport }).loadCatalog();

    // Entur fetch must start before MobilityData CSV settles.
    await enturStarted.promise;
    expect(fetchJsonCalls).toBe(1);

    csvGate.resolve(csv);
    const entries = await loading;
    expect(entries.map((e) => e.systemId)).toEqual([
      "voioslo",
      "nextbike",
      "oslobysykkel",
      "sharedmobility.ch",
    ]);
    expect(entries[0]?.autoDiscoveryUrl).toBe(
      "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
    );
  });

  it("never caches a failed Entur manifest as empty when MobilityData fails and retries Entur fresh", async () => {
    const store = new Map<string, unknown>();
    const cachingClient: CacheClient = {
      get: async <T = unknown>(key: string) => (store.has(key) ? (store.get(key) as T) : null),
      set: async (key, value) => {
        store.set(key, value);
      },
      del: async (key) => {
        store.delete(key);
      },
      withCache: async <T>(
        key: string,
        _ttl: number,
        load: (signal: AbortSignal) => Promise<T>,
        _callerSignal?: AbortSignal,
        shouldCache?: (value: T) => boolean,
      ) => {
        if (store.has(key)) return store.get(key) as T;
        const value = await load(new AbortController().signal);
        if (!shouldCache || shouldCache(value)) store.set(key, value);
        return value;
      },
    };

    const csv = [
      "Country Code,Name,Location,System ID,URL,Auto-Discovery URL",
      "DE,Nextbike,Berlin,nextbike,https://nextbike.de/,https://example.test/nextbike/gbfs",
    ].join("\n");

    let failAttempt = true;
    let fetchJsonCalls = 0;
    const fetchText = vi.fn(async () => {
      if (failAttempt) throw new Error("MobilityData unavailable");
      return csv;
    });

    const transport: MobilityHttpTransport = {
      userAgent: "OpenMapX/test",
      fetchText,
      async fetchJson<T>() {
        fetchJsonCalls += 1;
        if (failAttempt) throw new Error("Entur timeout");
        return {
          data: {
            datasets: [
              {
                system_id: "oslobysykkel",
                versions: [
                  {
                    version: "3.0",
                    url: "https://api.entur.io/mobility/v2/gbfs/v3/oslobysykkel/gbfs",
                  },
                ],
              },
            ],
          },
          version: "3.0",
          ttl: 3600,
          last_updated: "2026-04-22T08:00:00Z",
        } as T;
      },
      hostMatchesAllowlist: vi.fn(),
      privateFeedHostAllowlist: vi.fn(() => []),
    };

    const { createGbfsCatalogClient } = await import("../src/gbfs-catalog.js");
    const client = createGbfsCatalogClient({ cache: cachingClient, transport });

    await expect(client.loadCatalog()).rejects.toThrow("MobilityData unavailable");
    expect(store.size).toBe(0);
    expect(fetchJsonCalls).toBe(1);

    failAttempt = false;
    const entries = await client.loadCatalog();
    expect(fetchJsonCalls).toBe(2);
    expect(entries.map((e) => e.systemId)).toEqual([
      "nextbike",
      "oslobysykkel",
      "sharedmobility.ch",
    ]);
  });
});

describe("filterCatalogByBbox", () => {
  const entries = ["IT", "SI", "NO", "ZZ"].map((countryCode) => ({
    countryCode,
    name: countryCode,
    location: "",
    systemId: countryCode,
    url: "",
    autoDiscoveryUrl: `https://example.test/${countryCode}/gbfs.json`,
  }));
  const countries = (south: number, west: number) =>
    filterCatalogByBbox(entries, { south, west, north: south + 0.1, east: west + 0.1 }).map(
      ({ countryCode }) => countryCode,
    );

  it("keeps the countries around a place, and those whose area is not known", () => {
    expect(countries(46.05, 14.5)).toEqual(["IT", "SI", "ZZ"]);
    expect(countries(59.9, 10.7)).toEqual(["NO", "ZZ"]);
  });

  it("keeps all systems outside the known areas, such as in Hawaii", () => {
    expect(countries(21.3, -157.9)).toEqual(["IT", "SI", "NO", "ZZ"]);
  });
});
