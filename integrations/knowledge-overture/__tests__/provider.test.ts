import { OVERTURE_PLACES_SCHEMA_VERSION } from "@openmapx/core/published-data";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { integrationManifestSchema } from "@openmapx/integration-framework";
import { installHostCapabilities } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The knowledge-overture provider performs a three-phase GERS lookup:
// 1. Direct identity: an existing overture/GERS id needs no matching query
// 2. Link-first: osm_type + osm_id → poi_conflation_link
// 3. Spatial+name: ST_DWithin(geom::geography, …, 150) filtered by category, then
//    diceSimilarity(candidate.name, context.name) >= 0.8
// These tests drive the provider in isolation with a mock DatabaseClient.

type MockDb = {
  execute: ReturnType<typeof vi.fn>;
};

function makeDb(overrideExecute?: MockDb["execute"]): MockDb {
  return {
    execute: overrideExecute ?? vi.fn().mockResolvedValue([]),
  };
}

function makeCtx(db?: MockDb): HostIntegrationContext {
  return {
    id: "knowledge-overture",
    manifest: {} as never,
    config: {},
    http: {} as never,
    cache: {} as never,
    db: db as never,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    secrets: {} as never,
    registerKnowledgeProvider: vi.fn(),
    registerHealthCheck: vi.fn(),
    registerTransitProvider: vi.fn(),
    registerRealtimeProvider: vi.fn(),
    registerMobilityDataSource: vi.fn(),
    registerWeatherProvider: vi.fn(),
    registerGeocodingProvider: vi.fn(),
    registerRoutingProvider: vi.fn(),
    registerPhotoProvider: vi.fn(),
    registerReviewProvider: vi.fn(),
    registerPoiSearchProvider: vi.fn(),
    registerGtfsCatalogProvider: vi.fn(),
    registerRoute: vi.fn(),
    registerDisclosure: vi.fn(),
    emit: vi.fn(),
    on: vi.fn(),
    onShutdown: vi.fn(),
    getIntegrationsByDomain: vi.fn().mockReturnValue([]),
  } as unknown as HostIntegrationContext;
}

function makeOvertureSpatialRow(overrides?: Partial<{ gers_id: string; name: string }>) {
  return {
    gers_id: overrides?.gers_id ?? "overture-abc-123",
    name: overrides?.name ?? "Starbucks",
  };
}

function makeOvertureDetailRow() {
  return {
    gers_id: "overture-abc-123",
    name: "Starbucks",
    names: { primary: "Starbucks", common: { de: "Starbucks", fr: "Starbucks" } },
    // Overture nests the brand name under brand.names.primary (NOT brand.name).
    brand: { names: { primary: "Starbucks" }, wikidata: "Q37158" },
    phones: ["+49 30 1234567"],
    websites: ["https://starbucks.de"],
    socials: ["https://www.facebook.com/starbucks"],
    emails: ["berlin@starbucks.example"],
    addresses: [
      { freeform: "Friedrichstraße 1", locality: "Berlin", postcode: "10117", country: "DE" },
    ],
    sources: [{ property: "", dataset: "meta", record_id: "meta-1" }],
    release: "2026-07-22.0",
  };
}

// Reset module registry between tests so bindDb state is fresh.
beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("knowledge-overture setup", () => {
  it("no-ops when ctx.db is undefined and does not register a knowledge provider", async () => {
    const ctx = makeCtx(undefined);
    const { setup } = await import("../index.js");
    setup(ctx);
    expect(ctx.registerKnowledgeProvider).not.toHaveBeenCalled();
    expect(ctx.log.warn).toHaveBeenCalledWith(expect.stringContaining("[knowledge-overture]"));
  });

  it("reports storage availability through the registered health check", async () => {
    const db = makeDb();
    const ctx = makeCtx(db);
    const { setup } = await import("../index.js");
    setup(ctx);
    const check = vi.mocked(ctx.registerHealthCheck).mock.calls[0]?.[0];
    if (!check) throw new Error("Health check not registered");
    db.execute.mockResolvedValueOnce([{ "?column?": 1 }]);
    await expect(check()).resolves.toEqual({ status: "up" });
    expect(db.execute.mock.calls[0]?.[0]).toContain("current_snapshot.schema_version = $1");
    expect(db.execute.mock.calls[0]?.[1]).toEqual([OVERTURE_PLACES_SCHEMA_VERSION]);
    // Places of another layout, or none, are not served.
    await expect(check()).resolves.toMatchObject({ status: "down" });
    db.execute.mockRejectedValueOnce(new Error("missing relation"));
    await expect(check()).resolves.toEqual({
      status: "down",
      error: "overture_places not ingested",
    });
  });
});

describe("knowledge-overture provider lookup", () => {
  it("returns null when db is not bound (ctx.db was undefined at setup)", async () => {
    const ctx = makeCtx(undefined);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);
    const result = await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
    });
    expect(result).toBeNull();
  });

  const detailRowDb = (detailRow: ReturnType<typeof makeOvertureDetailRow>) =>
    makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("poi_conflation_link")) return Promise.resolve([]);
        if (sql.includes("places") && sql.includes("ST_DWithin")) {
          return Promise.resolve([makeOvertureSpatialRow()]);
        }
        if (sql.includes("gers_id")) return Promise.resolve([detailRow]);
        return Promise.resolve([]);
      }),
    );

  it.each(["overture", "gers"] as const)(
    "uses a direct %s id without link or spatial matching",
    async (scheme) => {
      const detailRow = makeOvertureDetailRow();
      const db = makeDb(
        vi.fn().mockImplementation((sql: string) => {
          if (sql.includes("WHERE gers_id = $1")) return Promise.resolve([detailRow]);
          return Promise.resolve([]);
        }),
      );
      const ctx = makeCtx(db);
      const { setup, overtureKnowledgeSource } = await import("../index.js");
      setup(ctx);

      const result = await overtureKnowledgeSource.lookup({}, "en", {
        ids: { [scheme]: "overture-abc-123" },
      });

      expect(result?.externalIds?.gers).toBe("overture-abc-123");
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(db.execute.mock.calls[0]?.[0]).toContain(
        "JOIN overture_places.conflation_state AS state",
      );
      expect(db.execute.mock.calls[0]?.[0]).toContain(
        "ON state.singleton = 1 AND state.release = places.release AND state.schema_version = $2",
      );
      expect(db.execute.mock.calls[0]?.[0]).toContain("WHERE gers_id = $1");
      expect(db.execute.mock.calls[0]?.[1]).toEqual([
        "overture-abc-123",
        OVERTURE_PLACES_SCHEMA_VERSION,
      ]);
    },
  );

  it("returns normalized brand, names, address, wikidata, and contacts from the Overture row", async () => {
    const ctx = makeCtx(detailRowDb(makeOvertureDetailRow()));
    const { setup } = await import("../index.js");
    setup(ctx);
    const registered = vi.mocked(ctx.registerKnowledgeProvider).mock.calls[0]?.[0];
    if (!registered) throw new Error("Knowledge provider not registered");

    const result = await registered.lookup({ amenity: "cafe", category: "coffee" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
      ids: { osm: "node/123456789" },
    });

    expect(result).not.toBeNull();
    // Brand name comes from the NESTED brand.names.primary, not brand.name.
    expect(result?.brand).toEqual({ name: "Starbucks", wikidata: "Q37158" });
    expect(result?.names).toEqual({ de: "Starbucks", fr: "Starbucks" });
    expect(result?.externalIds?.wikidata).toBe("Q37158");
    // The GERS id is always exposed so the place card can credit Overture.
    expect(result?.externalIds?.gers).toBe("overture-abc-123");
    expect(result?.phone).toBe("+49 30 1234567");
    expect(result?.website).toBe("https://starbucks.de");
    expect(result?.email).toBe("berlin@starbucks.example");
    expect(result?.socials).toEqual(["https://www.facebook.com/starbucks"]);
    expect(result?.address).toBe("Friedrichstraße 1, 10117 Berlin");
    expect(result?.city).toBe("Berlin");
    expect(result?.countryCode).toBe("de");
    expect(result?.provenance?.map((source) => source.sourceId)).toEqual([
      "overture",
      "meta-places",
    ]);
  });

  it("exposes wikidata via externalIds even when the brand has no resolvable name", async () => {
    const row = makeOvertureDetailRow();
    row.brand = { names: null, wikidata: "Q37158" } as never;
    const ctx = makeCtx(detailRowDb(row));
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    const result = await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
      ids: { osm: "node/123456789" },
    });

    expect(result?.brand).toBeUndefined();
    expect(result?.externalIds?.wikidata).toBe("Q37158");
  });

  it("surfaces phone/website even for an unbranded place with no hours", async () => {
    const row = makeOvertureDetailRow();
    row.brand = null as never;
    row.names = null as never;
    const ctx = makeCtx(detailRowDb(row));
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    const result = await overtureKnowledgeSource.lookup({ amenity: "restaurant" }, "en", {
      coordinates: [11.576, 48.137],
      name: "Starbucks",
      ids: { osm: "node/60013073" },
    });

    expect(result).not.toBeNull();
    expect(result?.phone).toBe("+49 30 1234567");
    expect(result?.website).toBe("https://starbucks.de");
    expect(result?.brand).toBeUndefined();
  });

  it("returns null when no candidate is within 150 m", async () => {
    const db = makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("poi_conflation_link")) return Promise.resolve([]);
        if (sql.includes("ST_DWithin")) return Promise.resolve([]);
        return Promise.resolve([]);
      }),
    );
    const ctx = makeCtx(db);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    const result = await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
    });
    expect(result).toBeNull();
  });

  it("translates OSM tags to broad Overture taxonomy concepts for spatial matching", async () => {
    const db = makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("ST_DWithin")) return Promise.resolve([]);
        return Promise.resolve([]);
      }),
    );
    const ctx = makeCtx(db);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
    });

    const spatialCall = db.execute.mock.calls.find(([sql]) => String(sql).includes("ST_DWithin"));
    expect(spatialCall?.[0]).toContain("taxonomy_hierarchy && $3::TEXT[]");
    expect(spatialCall?.[0]).toContain("(operating_status IS NULL OR operating_status = 'open')");
    // Candidates come only from the snapshot the detail lookup serves.
    expect(spatialCall?.[0]).toContain("current_snapshot.schema_version = $4");
    expect(spatialCall?.[1]).toEqual([
      13.4,
      52.5,
      ["cafe", "coffee_shop", "tea_room", "tea_house"],
      OVERTURE_PLACES_SCHEMA_VERSION,
    ]);
  });

  it("skips empty-string array entries, trims socials/addresses, and credits exact array pointers", async () => {
    const manifest = structuredClone((await import("../manifest.json")).default);
    const db = makeDb(
      vi.fn().mockResolvedValue([
        {
          gers_id: "overture-dirty-1",
          name: "Cafe",
          sources_catalogue: manifest.dataSources.map((source) => ({
            sourceId: source.sourceId,
            name: source.name,
          })),
          names: { primary: "Cafe", common: { de: "  ", en: "\u200ECafe EN" } },
          brand: { names: { primary: "  " }, wikidata: " Q37158 " },
          phones: ["", "   ", "\u200E+49 30 98765"],
          websites: ["", " https://cafe.example/menu "],
          socials: ["", " https://www.facebook.com/cafe "],
          emails: ["", "   "],
          addresses: [
            {
              freeform: "Hauptstraße 5, 10117 Berlin",
              locality: "Berlin",
              postcode: "10117",
              country: " DE ",
            },
          ],
          sources: [
            { property: "", dataset: "Meta" },
            { property: "/phones/2", dataset: "Foursquare" },
            { property: "/websites/1", dataset: "Microsoft" },
            { property: "/socials/1", dataset: "PinMeTo" },
          ],
          release: "2026-09-23.0",
        },
      ]),
    );
    const ctx = makeCtx(db);
    installHostCapabilities(ctx, { manifest: integrationManifestSchema.parse(manifest) });
    const { setup } = await import("../index.js");
    setup(ctx);
    const { overtureKnowledgeSource } = await import("../provider.js");

    const result = await overtureKnowledgeSource.lookup({}, "en", {
      ids: { overture: "overture-dirty-1" },
    });

    expect(result?.brand).toBeUndefined();
    expect(result?.externalIds?.wikidata).toBe("Q37158");
    expect(result?.names).toEqual({ en: "Cafe EN" });
    expect(result?.phone).toBe("+49 30 98765");
    expect(result?.website).toBe("https://cafe.example/menu");
    expect(result?.email).toBeUndefined();
    expect(result?.socials).toEqual(["https://www.facebook.com/cafe"]);
    expect(result?.address).toBe("Hauptstraße 5, 10117 Berlin");
    expect(result?.city).toBe("Berlin");
    expect(result?.countryCode).toBe("de");
    expect(result?.fieldContributors?.phone?.map((r) => r.sourceId).sort()).toEqual([
      "foursquare",
      "overture",
    ]);
    expect(result?.fieldContributors?.website?.map((r) => r.sourceId).sort()).toEqual([
      "microsoft-places",
      "overture",
    ]);
    expect(result?.fieldContributors?.socials?.map((r) => r.sourceId).sort()).toEqual([
      "overture",
      "pinmeto",
    ]);
    expect(result?.fieldContributors?.email).toBeUndefined();
  });

  it("returns null when candidates exist but name similarity is below 0.8", async () => {
    const db = makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("poi_conflation_link")) return Promise.resolve([]);
        if (sql.includes("ST_DWithin")) {
          return Promise.resolve([makeOvertureSpatialRow({ name: "Completely Different Name" })]);
        }
        return Promise.resolve([]);
      }),
    );
    const ctx = makeCtx(db);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    const result = await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
    });
    expect(result).toBeNull();
  });

  it("tolerates context.ids being undefined (neighborhoods call site)", async () => {
    const detailRow = makeOvertureDetailRow();
    const db = makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("poi_conflation_link")) return Promise.resolve([]);
        if (sql.includes("ST_DWithin")) {
          return Promise.resolve([makeOvertureSpatialRow()]);
        }
        if (sql.includes("gers_id")) return Promise.resolve([detailRow]);
        return Promise.resolve([]);
      }),
    );
    const ctx = makeCtx(db);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    await expect(
      overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
        coordinates: [13.4, 52.5],
        name: "Starbucks",
      }),
    ).resolves.toMatchObject({ externalIds: { gers: "overture-abc-123" } });
  });

  it("bounds a stalled detail lookup after resolving the identity", async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb(
        vi.fn().mockImplementation((sql: string) => {
          if (sql.includes("poi_conflation_link")) {
            return Promise.resolve([{ gers_id: "overture-abc-123" }]);
          }
          return new Promise(() => {});
        }),
      );
      const { setup, overtureKnowledgeSource } = await import("../index.js");
      setup(makeCtx(db));
      const result = overtureKnowledgeSource.lookup({ osm_type: "node", osm_id: "123" }, "en", {
        coordinates: [13.4, 52.5],
        name: "Starbucks",
        ids: { overture: "overture-abc-123" },
      });
      let settled = false;
      void result.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(settled).toBe(true);
      await expect(result).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns null when entire resolveGers exceeds 1500 ms deadline", async () => {
    const db = makeDb(
      vi.fn().mockImplementation((sql: string) => {
        if (sql.includes("poi_conflation_link")) return Promise.resolve([]);
        if (sql.includes("ST_DWithin")) {
          return new Promise((resolve) => setTimeout(() => resolve([]), 2000));
        }
        return Promise.resolve([]);
      }),
    );
    const ctx = makeCtx(db);
    const { setup, overtureKnowledgeSource } = await import("../index.js");
    setup(ctx);

    const start = Date.now();
    const result = await overtureKnowledgeSource.lookup({ amenity: "cafe" }, "en", {
      coordinates: [13.4, 52.5],
      name: "Starbucks",
    });
    const elapsed = Date.now() - start;

    expect(result).toBeNull();
    expect(elapsed).toBeLessThan(2000);
  }, 3000);
});

it("keeps contact property suppliers separate from discarded Overture name data", async () => {
  const manifest = structuredClone((await import("../manifest.json")).default);
  const db = makeDb(
    vi.fn().mockResolvedValue([
      {
        gers_id: "overture-abc-123",
        name: "Hidden name",
        sources_catalogue: manifest.dataSources.map((source) => ({
          sourceId: source.sourceId,
          name: source.name,
        })),
        names: null,
        brand: null,
        phones: ["123"],
        websites: null,
        socials: null,
        emails: null,
        addresses: null,
        sources: [
          { property: "", dataset: "Meta" },
          { property: "/phones/0", dataset: "Foursquare" },
        ],
        release: "2026-07-22.0",
      },
    ]),
  );
  const ctx = makeCtx(db);
  installHostCapabilities(ctx, { manifest: integrationManifestSchema.parse(manifest) });
  const { setup } = await import("../index.js");
  setup(ctx);
  const { overtureKnowledgeSource } = await import("../provider.js");
  const result = await overtureKnowledgeSource.lookup({}, "en", {
    coordinates: [13.4, 52.5],
    name: "Cafe",
    ids: { overture: "overture-abc-123" },
  });
  expect(result?.fieldContributors?.phone?.map((receipt) => receipt.sourceId).sort()).toEqual([
    "foursquare",
    "overture",
  ]);
  expect(
    result?.fieldContributors?.["externalIds.gers"]?.map((receipt) => receipt.sourceId),
  ).toEqual(["overture"]);
  expect(result?.contributors?.some((receipt) => receipt.sourceId === "meta-places")).toBe(false);
});
