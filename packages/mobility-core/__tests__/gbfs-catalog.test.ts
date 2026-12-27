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
