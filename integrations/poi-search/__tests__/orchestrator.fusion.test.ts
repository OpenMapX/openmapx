import { OverpassTimeoutError } from "@openmapx/core";
import type { PoiSearchProvider, PoiSearchResult } from "@openmapx/provider-kit/poi-search";
import { describe, expect, it, vi } from "vitest";
import { createPoiSearchOrchestrator } from "../orchestrator";

const BBOX = { south: 52.49, west: 13.38, north: 52.53, east: 13.43 };

function makeCtx(
  providers: PoiSearchProvider[],
  db?: { execute: (query: string, params?: unknown[]) => Promise<unknown> },
) {
  return {
    getIntegrationsByDomain: () => [{ providers: new Map([["poi-search", providers]]) }],
    getProviderOrder: () => [],
    db,
  } as unknown as Parameters<typeof createPoiSearchOrchestrator>[0];
}

const OSM_RESULT_1: PoiSearchResult = {
  id: "osm:node/1",
  name: "Starbucks Mitte",
  coordinates: [13.4, 52.51],
  category: "cafes",
};

const OSM_RESULT_2: PoiSearchResult = {
  id: "osm:node/2",
  name: "Einstein Kaffee",
  coordinates: [13.42, 52.52],
  category: "cafes",
};

const OVERTURE_MATCHED: PoiSearchResult = {
  id: "overture:gers-starbucks-001",
  gersId: "gers-starbucks-001",
  name: "Starbucks Coffee",
  coordinates: [13.4, 52.51],
  category: "cafes",
  osmTags: { brand: "Starbucks", "brand:wikidata": "Q37158" },
};

const OVERTURE_EXTRA: PoiSearchResult = {
  id: "overture:gers-new-venue-999",
  gersId: "gers-new-venue-999",
  name: "Neue Kaffeebar",
  coordinates: [13.405, 52.505],
  category: "cafes",
};

const overpassProvider: PoiSearchProvider = {
  id: "overpass",
  fusionRole: "base",
  categories: ["cafes", "restaurants", "bars", "viewpoints", "__preset__"],
  async search(_cat, _bbox) {
    return [OSM_RESULT_1, OSM_RESULT_2];
  },
};

const overtureProvider: PoiSearchProvider = {
  id: "overture",
  categories: ["cafes", "restaurants", "bars"],
  async search(_cat, _bbox) {
    return [OVERTURE_MATCHED, OVERTURE_EXTRA];
  },
};

it("passes the shared search lifetime through the batch conflation lookup", async () => {
  const controller = new AbortController();
  const reason = new Error("last observer left");
  const execute = vi.fn(
    async (_query: string, _params?: unknown[], options?: { signal?: AbortSignal }) => {
      controller.abort(reason);
      options?.signal?.throwIfAborted();
      return [];
    },
  );
  const orch = createPoiSearchOrchestrator(
    makeCtx([overpassProvider, overtureProvider], { execute }),
  );
  await expect(orch.search("cafes", BBOX, { signal: controller.signal })).rejects.toBe(reason);
  expect(execute.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
});

describe("(A) Overture absent — optionality guarantee", () => {
  it("returns overpass output deep-equal unchanged when only overpass is registered", async () => {
    const orch = createPoiSearchOrchestrator(makeCtx([overpassProvider]));
    const result = await orch.search("cafes", BBOX);
    expect(result.results).toStrictEqual([OSM_RESULT_1, OSM_RESULT_2]);
    expect(result.partial).toBe(false);
  });
});

describe("(B) Both registered — fusion", () => {
  it("starts augmentation with the base and looks up links before augmentation finishes", async () => {
    const base = Promise.withResolvers<PoiSearchResult[]>();
    const augment = Promise.withResolvers<PoiSearchResult[]>();
    const searchBase = vi.fn(() => base.promise);
    const searchAugment = vi.fn(() => augment.promise);
    const execute = vi.fn(async () => []);
    const orch = createPoiSearchOrchestrator(
      makeCtx(
        [
          { ...overpassProvider, search: searchBase },
          { ...overtureProvider, search: searchAugment },
        ],
        { execute },
      ),
    );

    const pending = orch.search("cafes", BBOX);
    try {
      expect(searchBase).toHaveBeenCalledTimes(1);
      expect(searchAugment).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      base.resolve([OSM_RESULT_1, OSM_RESULT_2]);
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      augment.resolve([OVERTURE_MATCHED, OVERTURE_EXTRA]);
      const result = await pending;
      expect(result.results).toHaveLength(3);
      expect(result.partial).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      base.resolve([]);
      augment.resolve([]);
      await pending;
    }
  });

  it("fuses matching entries, preserves brand data and ranks gap fills", async () => {
    const orch = createPoiSearchOrchestrator(makeCtx([overpassProvider, overtureProvider]));
    const result = await orch.search("cafes", BBOX);
    const fused = result.results.find((r) => r.id === "osm:node/1");
    expect(result.results.map((entry) => entry.id)).toEqual([
      "osm:node/1",
      "overture:gers-new-venue-999",
      "osm:node/2",
    ]);
    expect(fused).toMatchObject({
      gersId: "gers-starbucks-001",
      osmTags: { brand: "Starbucks", "brand:wikidata": "Q37158" },
    });
  });
});

describe("(C) Category routing", () => {
  it("'viewpoints' stays single-provider (only overpass covers it)", async () => {
    let overpassCallCount = 0;
    let overtureCallCount = 0;
    const trackingOverpass: PoiSearchProvider = {
      id: "overpass",
      fusionRole: "base",
      categories: ["viewpoints"],
      async search() {
        overpassCallCount++;
        return [];
      },
    };
    const trackingOverture: PoiSearchProvider = {
      id: "overture",
      categories: ["cafes", "restaurants"],
      async search() {
        overtureCallCount++;
        return [];
      },
    };
    const orch = createPoiSearchOrchestrator(makeCtx([trackingOverpass, trackingOverture]));
    await orch.search("viewpoints", BBOX);
    expect(overpassCallCount).toBe(1);
    expect(overtureCallCount).toBe(0);
  });
});

describe("(C2) OverpassTimeoutError propagates from fused search", () => {
  it("does not wait for an augment when the base exhausts timeout retries", async () => {
    const augment = Promise.withResolvers<PoiSearchResult[]>();
    const searchBase = vi.fn(async () => {
      throw new OverpassTimeoutError();
    });
    const orch = createPoiSearchOrchestrator(
      makeCtx([
        { ...overpassProvider, search: searchBase },
        { ...overtureProvider, search: () => augment.promise },
      ]),
    );
    try {
      await expect(orch.search("cafes", BBOX)).rejects.toBeInstanceOf(OverpassTimeoutError);
      expect(searchBase).toHaveBeenCalledTimes(4);
    } finally {
      // A later optional failure is already handled, even after the request rejected.
      augment.reject(new Error("augment unavailable"));
    }
  });
});

describe("(C3) Partial provider failures", () => {
  it("marks a fused response partial when an augment provider fails", async () => {
    const failingAugment: PoiSearchProvider = {
      id: "overture",
      categories: ["cafes"],
      async search() {
        throw new Error("database unavailable");
      },
    };
    const result = await createPoiSearchOrchestrator(
      makeCtx([overpassProvider, failingAugment]),
    ).search("cafes", BBOX);
    expect(result.results).toHaveLength(2);
    expect(result.partial).toBe(true);
  });

  it("marks a fused response partial when the base provider fails", async () => {
    const failingBase: PoiSearchProvider = {
      id: "overpass",
      fusionRole: "base",
      categories: ["cafes"],
      async search() {
        throw new Error("upstream unavailable");
      },
    };
    const result = await createPoiSearchOrchestrator(
      makeCtx([failingBase, overtureProvider]),
    ).search("cafes", BBOX);
    expect(result.results).toHaveLength(2);
    expect(result.partial).toBe(true);
  });
});

describe("(D) Link-table wiring — ctx.db integration", () => {
  // OSM at 52.5100 — Overture at 52.5104 (~45m apart, beyond alwaysMergeM=25m).
  // Names "HARMANS KFC #189" vs "Starbucks Coffee" have Dice << 0.8, so spatial matching
  // will NOT match. The link table entry forces the fuse.
  const dissimilarOsmProvider: PoiSearchProvider = {
    id: "overpass",
    fusionRole: "base",
    categories: ["cafes"],
    async search() {
      return [
        {
          id: "osm:node/1",
          name: "HARMANS KFC #189",
          coordinates: [13.4, 52.51],
          category: "cafes",
        } satisfies PoiSearchResult,
        {
          id: "osm:node/2",
          name: "Einstein Kaffee",
          coordinates: [13.42, 52.52],
          category: "cafes",
        } satisfies PoiSearchResult,
      ];
    },
  };

  const overtureWithGers: PoiSearchProvider = {
    id: "overture",
    categories: ["cafes"],
    async search() {
      return [
        {
          id: "overture:gers-starbucks-001",
          gersId: "gers-starbucks-001",
          name: "Starbucks Coffee",
          coordinates: [13.4, 52.5104],
          category: "cafes",
          osmTags: { brand: "Starbucks", "brand:wikidata": "Q37158" },
        } satisfies PoiSearchResult,
      ];
    },
  };

  it("without ctx.db, dissimilar-name nearby pair is NOT fused (proves link is needed)", async () => {
    const orchNoDb = createPoiSearchOrchestrator(
      makeCtx([dissimilarOsmProvider, overtureWithGers]),
    );
    const result = await orchNoDb.search("cafes", BBOX);
    const entry = result.results.find((r) => r.id === "osm:node/1");
    expect(entry).toBeDefined();
    expect(entry?.gersId).toBeUndefined();
  });

  it("fuses via link when ctx.db returns a link row, even with dissimilar names", async () => {
    const db = {
      execute: async () =>
        [{ osm_type: "node", osm_id: 1, gers_id: "gers-starbucks-001" }] as unknown[],
    };
    const orch = createPoiSearchOrchestrator(
      makeCtx([dissimilarOsmProvider, overtureWithGers], db),
    );
    const result = await orch.search("cafes", BBOX);
    const fused = result.results.find((r) => r.id === "osm:node/1");
    expect(fused).toBeDefined();
    expect(fused?.gersId).toBe("gers-starbucks-001");
    expect(fused?.osmTags?.brand).toBe("Starbucks");
  });
});
