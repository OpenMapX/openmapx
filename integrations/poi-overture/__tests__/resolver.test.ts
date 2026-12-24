import type { Place } from "@openmapx/core";
import {
  createMockIntegrationContext,
  fakeDatabaseClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const GERS_ID = "overture-0f3a2b1c-dead-beef-cafe-123456789abc";

const FIXTURE_ROW = {
  gers_id: GERS_ID,
  name: "Test Cafe Berlin",
  longitude: 13.405,
  latitude: 52.52,
  basic_category: "coffee_shop",
  taxonomy_primary: "coffee_shop",
  taxonomy_hierarchy: ["food_and_drink", "cafe", "coffee_shop"],
  taxonomy_alternates: [],
  names: { primary: "Test Cafe Berlin", common: { de: "Testcafé Berlin" } },
  addresses: [{ freeform: "Teststraße 4", locality: "Berlin", postcode: "10115", country: "DE" }],
  brand: { names: { primary: "Starbucks" }, wikidata: "Q37158" },
  phones: ["+49 30 12345"],
  websites: ["https://example.test/location"],
  socials: ["https://instagram.com/example"],
  emails: ["cafe@example.test"],
};

function makeFakeDb(
  row: ({ sources_catalogue?: unknown } & Record<string, unknown>) | Error | null,
  schema = { present: true },
) {
  return fakeDatabaseClient(async (query) => {
    if (query.includes("to_regnamespace('overture_places')")) return [schema];
    if (!schema.present) throw new Error('relation "overture_places.places" does not exist');
    if (row instanceof Error) throw row;
    const { sources_catalogue = null, ...place } = row ?? {};
    return [{ places: row ? [place] : [], sources_catalogue }];
  });
}

describe("overture place resolver", () => {
  it("pairs localized and fallback brand names with their own captured property receipts", async () => {
    const db = makeFakeDb({
      ...FIXTURE_ROW,
      brand: {
        names: { primary: "English Brand", common: { de: "Deutsche Marke" } },
        wikidata: "Q37158",
      },
      sources: [
        { property: "/brand/names/primary", dataset: "meta" },
        { property: "/brand/names/common/de", dataset: "Microsoft" },
        { property: "/brand/wikidata", dataset: "Foursquare" },
      ],
      sources_catalogue: [
        { sourceId: "overture", name: "Overture" },
        { sourceId: "meta-places", name: "English" },
        { sourceId: "microsoft-places", name: "German" },
        { sourceId: "foursquare", name: "Brand identity" },
      ],
    });
    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");
    setup(createMockIntegrationContext({ db }));
    const resolver = getPlaceResolver<Place>("overture");
    if (!resolver) throw new Error("The Overture place resolver is not registered");
    const de = await resolver(GERS_ID, { lang: "de-DE" });
    expect(de?.brand?.name).toBe("Deutsche Marke");
    expect(de?.fieldContributors?.["brand.name"]?.map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
    ]);
    expect(de?.fieldContributors?.["brand.wikidata"]?.map((r) => r.sourceId)).toEqual([
      "overture",
      "foursquare",
    ]);
    expect(de?.fieldContributors?.["osmTags.brand"]?.map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
    ]);
    const fallback = await resolver(GERS_ID, { lang: "fr" });
    expect(fallback?.brand?.name).toBe("English Brand");
    expect(fallback?.fieldContributors?.["brand.name"]?.map((r) => r.sourceId)).toEqual([
      "overture",
      "meta-places",
    ]);
  });
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a known GERS to a Place with primaryScheme:overture", async () => {
    const db = makeFakeDb(FIXTURE_ROW);
    const ctx = createMockIntegrationContext({ db });

    // Import after resetModules so the registry and integration share the same module instance.
    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");

    setup(ctx);

    const resolver = getPlaceResolver<Place>("overture");
    expect(resolver).toBeDefined();

    const place = await resolver?.(GERS_ID, { lang: "de-DE" });
    expect(place).not.toBeNull();
    expect(place?.primaryScheme).toBe("overture");
    expect(place?.id).toBe(`overture:${GERS_ID}`);
    expect(place?.ids.overture).toBe(GERS_ID);
    expect(place?.name).toBe("Testcafé Berlin");
    expect(place).toMatchObject({ category: "cafes", categoryLabel: "Cafe" });
    expect(await resolver?.(GERS_ID, { lang: "de" })).toMatchObject({ categoryLabel: "Café" });
    expect(place?.address).toBe("Teststraße 4, 10115 Berlin");
    expect(place?.city).toBe("Berlin");
    expect(place?.countryCode).toBe("de");
    expect(place?.website).toBe("https://example.test/location");
    expect(place?.email).toBe("cafe@example.test");
    expect(place?.coordinates).toEqual([13.405, 52.52]);
    expect(place?.osmTags?.brand).toBe("Starbucks");
    expect(place?.osmTags?.["brand:wikidata"]).toBe("Q37158");
  });

  it("leaves a saved GERS unresolved until the first publication, then resolves it", async () => {
    const schema = { present: false };
    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");
    setup(createMockIntegrationContext({ db: makeFakeDb(FIXTURE_ROW, schema) }));
    const resolver = getPlaceResolver<Place>("overture");
    if (!resolver) throw new Error("The Overture place resolver is not registered");

    expect(await resolver(GERS_ID, {})).toBeNull();
    schema.present = true;
    expect(await resolver(GERS_ID, {})).toMatchObject({
      id: `overture:${GERS_ID}`,
      name: "Test Cafe Berlin",
    });
  });

  it("propagates a missing table error in a published schema", async () => {
    const error = Object.assign(new Error("missing conflation link table"), { code: "42P01" });
    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");
    setup(createMockIntegrationContext({ db: makeFakeDb(error) }));
    await expect(getPlaceResolver<Place>("overture")?.(GERS_ID, {})).rejects.toBe(error);
  });

  it("returns null for an unknown GERS (no db row)", async () => {
    const db = makeFakeDb(null);
    const ctx = createMockIntegrationContext({ db });

    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");

    setup(ctx);

    const resolver = getPlaceResolver<Place>("overture");
    expect(resolver).toBeDefined();

    const place = await resolver?.(GERS_ID, {});
    expect(place).toBeNull();
  });

  it("keeps accepted OSM primary identity and GERS metadata in enabled-provider details", async () => {
    const db = makeFakeDb({ ...FIXTURE_ROW, canonical_id: "osm:node/9007199254740993" });
    const ctx = createMockIntegrationContext({ db });
    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");
    setup(ctx);
    const place = await getPlaceResolver<Place>("overture")?.(GERS_ID, { lang: "de-DE" });
    expect(place).toMatchObject({
      id: "osm:node/9007199254740993",
      primaryScheme: "osm",
      ids: { osm: "node/9007199254740993", overture: GERS_ID },
      name: "Testcafé Berlin",
      website: "https://example.test/location",
    });
  });

  it("does not register the resolver when ctx.db is undefined", async () => {
    const ctx = createMockIntegrationContext();

    const { setup } = await import("../index.js");
    const { getPlaceResolver } = await import("@openmapx/place-ids");

    setup(ctx);

    // No db → resolver should not have been registered (fresh registry after resetModules).
    const resolver = getPlaceResolver<Place>("overture");
    expect(resolver).toBeUndefined();
  });
});
