import { type Attribution, OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import {
  contributorsForRecords,
  parseContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { assert, describe, expect, it } from "vitest";
import {
  AMBIENT_POLICY_VERSION,
  type AmbientOsmRow,
  type AmbientOvertureRow,
  type AmbientPlace,
  ambientCategory,
  ambientOvertureIdentityEvidence,
  ambientPlaceContributors,
  ambientPlaceFromOsm,
  ambientPlaceFromOverture,
  ambientPlaceFromTile,
  ambientPlaceToCategoryPlace,
  matchAmbientBasemap,
  mergeAmbientPlaces,
  overtureRankImportance,
  validateAmbientRegion,
} from "./ambient-places";
import { overtureTaxonomyCategoryEvidence } from "./places/overtureCategoryMap";
import { captureOvertureFieldContributors } from "./places/overtureSource";

/** A fixture place the parser must accept. */
function accepted<T>(place: T | null): T {
  assert.isNotNull(place);
  return place;
}

const osm = {
  osm_type: "node",
  osm_id: "9007199254740993",
  name: "Klinik",
  lng: 6.08,
  lat: 50.77,
  category: "amenity/hospital",
  importance: 0.8,
  tags: { "name:en": "Clinic" },
};
const overture = {
  gers_id: "gers-a",
  name: "Clinic",
  longitude: 6.08,
  latitude: 50.77,
  basic_category: "hospital",
  names: { common: { de: "Krankenhaus" } },
  confidence: 0.8,
  operating_status: "open",
  sources_catalogue: [{ sourceId: "overture", name: "Overture Maps" }],
};

describe("ambient place policy", () => {
  it("captures exact localized label publishers and excludes phone-only publishers", () => {
    const row = {
      ...overture,
      sources: [
        { property: "/names/primary", dataset: "meta" },
        { property: "/names/common/de", dataset: "Microsoft" },
        { property: "/phones", dataset: "Foursquare" },
      ],
      sources_catalogue: [
        { sourceId: "overture", name: "Captured Overture" },
        { sourceId: "meta-places", name: "Captured Meta" },
        { sourceId: "microsoft-places", name: "Captured Microsoft" },
        { sourceId: "foursquare", name: "Phone only" },
      ],
      release: "2026-10-01.0",
    };
    const place = accepted(ambientPlaceFromOverture(row));
    expect(ambientPlaceContributors(place, "de").map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
    ]);
    expect(ambientPlaceContributors(place, "fr").map((r) => r.sourceId)).toEqual([
      "overture",
      "meta-places",
    ]);
    expect(place.sourceLineage).toEqual({ sources: row.sources, release: row.release });
    expect(ambientPlaceToCategoryPlace(place, "de").contributors?.map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
    ]);
    expect(
      ambientPlaceContributors(
        accepted(ambientPlaceFromOverture({ ...row, sources_catalogue: [] })),
        "de",
      ),
    ).toEqual([]);
  });
  it("credits the selected taxonomy array element without absent or unmatched category fields", () => {
    const place = ambientPlaceFromOverture({
      ...overture,
      basic_category: null,
      taxonomy_primary: "unmatched",
      taxonomy_hierarchy: ["cafe"],
      sources: [
        { property: "/names/primary", dataset: "meta" },
        { property: "/taxonomy/hierarchy/0", dataset: "Microsoft" },
        { property: "/taxonomy/primary", dataset: "Foursquare" },
      ],
      sources_catalogue: [
        { sourceId: "overture", name: "Overture" },
        { sourceId: "meta-places", name: "Name" },
        { sourceId: "microsoft-places", name: "Selected taxonomy" },
        { sourceId: "foursquare", name: "Unmatched taxonomy" },
      ],
    });
    assert.isNotNull(place);
    expect(place.category).toBe("cafe");
    expect(place.fieldContributors?.category?.map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
    ]);
  });
  it("preserves OSM winners and only adds the Overture localized gap and identity receipts", () => {
    const o = ambientPlaceFromOverture({
      ...overture,
      sources: [{ property: "", dataset: "Microsoft" }],
      sources_catalogue: [
        { sourceId: "overture", name: "Overture" },
        { sourceId: "microsoft-places", name: "Microsoft" },
      ],
    });
    assert.isNotNull(o);
    assert.isDefined(o.gersId);
    const merged = accepted(
      mergeAmbientPlaces(
        [accepted(ambientPlaceFromOsm(osm))],
        [o],
        new Map([[`osm:node/${osm.osm_id}`, o.gersId]]),
      )[0] ?? null,
    );
    expect(ambientPlaceContributors(merged, "en").map((r) => r.sourceId)).toEqual([
      "openstreetmap",
      "overture",
    ]);
    expect(ambientPlaceContributors(merged, "de").map((r) => r.sourceId)).toEqual([
      "overture",
      "microsoft-places",
      "openstreetmap",
    ]);
    expect(merged.contributors?.some((r) => r.sourceId === "microsoft-places")).toBe(true);
  });
  it("retains the captured accepted GERS identity when Overture display fields are excluded", () => {
    const row = {
      ...overture,
      operating_status: "permanently_closed",
      release: "2026-10-01.0",
      sources: [{ property: "/names/primary", dataset: "meta" }],
      sources_catalogue: [
        { sourceId: "overture", name: "Captured historical GERS notice" },
        { sourceId: "meta-places", name: "Excluded display supplier" },
      ],
    };
    expect(ambientPlaceFromOverture(row)).toBeNull();
    const p = accepted(ambientPlaceFromOsm(osm));
    const merged = mergeAmbientPlaces(
      [p],
      [],
      new Map([[p.id, row.gers_id]]),
      new Set(),
      new Map([[row.gers_id, ambientOvertureIdentityEvidence(row)]]),
    )[0];
    assert.isDefined(merged);
    expect(ambientPlaceContributors(merged, "en").map((r) => r.name)).toEqual([
      "© OpenStreetMap contributors",
      "Captured historical GERS notice",
    ]);
    expect(merged.sourceLineage?.sources).toEqual(row.sources);
  });
  it("credits only the generic source for unversioned tile features and keeps explicit empty canonical receipts", () => {
    const p = { id: "overture:unversioned", name: "Unversioned", sources: "overture" };
    expect(
      ambientPlaceContributors(accepted(ambientPlaceFromTile(p, [6, 50])), "en").map(
        (r) => r.sourceId,
      ),
    ).toEqual(["overture"]);
    expect(
      ambientPlaceContributors(
        accepted(
          ambientPlaceFromTile(
            { ...p, format_version: 1, _mapAttributions: "[]", field_contributors: '{"name":[]}' },
            [6, 50],
          ),
        ),
        "en",
      ),
    ).toEqual([]);
  });
  it("refuses Overture rows and linked identities that carry no source catalogue", () => {
    for (const sources_catalogue of [undefined, null, "not-json", [{ sourceId: "overture" }]]) {
      const row = { ...overture, sources_catalogue: sources_catalogue as never };
      expect(() => ambientPlaceFromOverture(row)).toThrow(/gers-a has no valid sources catalogue/);
      expect(() => ambientOvertureIdentityEvidence(row)).toThrow(/no valid sources catalogue/);
    }
    const p = accepted(ambientPlaceFromOsm(osm));
    expect(() => mergeAmbientPlaces([p], [], new Map([[p.id, "gers-a"]]))).toThrow(
      /gers-a has no captured attribution/,
    );
  });
  it("keeps strict source bounds and rejects non-finite/polar tile geometry", () => {
    for (const [lng, lat] of [
      [181, 0],
      [-181, 0],
      [NaN, 0],
      [0, 86],
    ] as const) {
      expect(ambientPlaceFromOsm({ ...osm, lng, lat })).toBeNull();
      expect(ambientPlaceFromOverture({ ...overture, longitude: lng, latitude: lat })).toBeNull();
    }
    for (const coordinates of [
      [NaN, 0],
      [Infinity, 0],
      [0, 86],
    ])
      expect(ambientPlaceFromTile({ id: "osm:node/1", name: "Clinic" }, coordinates)).toBeNull();
  });
  it("accepts explicit Germany coverage without relaxing custom regional bounds", () => {
    const germany = { name: "Germany", bounds: [5.8, 47.2, 15.1, 55.1], coverage: "germany" };
    expect(validateAmbientRegion(germany)).toEqual(germany);
    expect(() => validateAmbientRegion({ ...germany, coverage: undefined })).toThrow();
    expect(() => validateAmbientRegion({ ...germany, coverage: "global" })).toThrow();
    expect(() => validateAmbientRegion({ ...germany, bounds: [5.9, 47.2, 15.1, 55.1] })).toThrow();
    expect(() => validateAmbientRegion({ ...germany, bounds: [-180, -85, 180, 85] })).toThrow();
  });
  it("accepts a bounded Aachen region and rejects arbitrary/planet inputs", () => {
    expect(validateAmbientRegion({ name: "Aachen", bounds: [5.9, 50.65, 6.3, 50.95] }).name).toBe(
      "Aachen",
    );
    for (const bounds of [
      [5, 50, 6, 51],
      [6, 50, 7, 50.1],
      [6, 50, 6, 50.1],
      [6, NaN, 6.1, 50.1],
    ]) {
      expect(() => validateAmbientRegion({ name: "region", bounds })).toThrow();
    }
  });
  it("keeps bigint identity and original/localized labels without guessing", () => {
    const place = accepted(ambientPlaceFromOsm(osm));
    expect(place.id).toBe("osm:node/9007199254740993");
    expect(ambientPlaceToCategoryPlace(place, "en").name).toBe("Clinic");
    expect(ambientPlaceToCategoryPlace(place, "fr").name).toBe("Klinik");
    expect(ambientPlaceFromOsm({ ...osm, name: "a".repeat(121) })?.name).toHaveLength(120);
  });
  it("does not turn uncategorized indexed roads or buildings into ambient destinations", () => {
    expect(
      ambientPlaceFromOsm({
        ...osm,
        category: null,
        tags: { name: "Industriestraße", loc_name: "Hafenmole", highway: "unclassified" },
      }),
    ).toBeNull();
    expect(ambientPlaceFromOsm({ ...osm, category: "", tags: { building: "yes" } })).toBeNull();
    expect(
      ambientPlaceFromOsm({ ...osm, category: "amenity/library", tags: { building: "yes" } }),
    ).not.toBeNull();
  });
  it("excludes closed/private OSM and uncertain/closed Overture", () => {
    for (const tags of [
      { disused: "yes" },
      { access: "private" },
      { "abandoned:amenity": "hospital" },
      { "disused:shop": "bakery" },
    ] as Record<string, string>[]) {
      expect(ambientPlaceFromOsm({ ...osm, tags })).toBeNull();
    }
    for (const patch of [
      { confidence: 0.49 },
      { confidence: null },
      { operating_status: "permanently_closed" },
      { operating_status: "temporarily_closed" },
      { operating_status: null },
    ]) {
      expect(ambientPlaceFromOverture({ ...overture, ...patch })).toBeNull();
    }
    expect(ambientPlaceFromOverture({ ...overture, confidence: 0.5 })).not.toBeNull();
  });
  it("ranks Overture gaps monotonically by confidence within 0..49, strictly below OSM in every tier", () => {
    expect(AMBIENT_POLICY_VERSION).toBe(1);
    expect(overtureRankImportance(0.5)).toBe(0);
    expect(overtureRankImportance(1.0)).toBeCloseTo(0.49, 6);
    expect(overtureRankImportance(Number.NaN)).toBe(0);

    const confidences = [0.5, 0.6, 0.77, 0.92, 0.99, 1.0];
    const cafeRanks = confidences.map(
      (confidence) =>
        accepted(ambientPlaceFromOverture({ ...overture, basic_category: "cafe", confidence }))
          .rank,
    );
    expect(cafeRanks).toEqual([2000, 2010, 2026, 2041, 2048, 2049]);
    for (let i = 1; i < cafeRanks.length; i++) {
      expect(cafeRanks[i]).toBeGreaterThan(cafeRanks[i - 1] ?? -1);
    }

    for (const [osmCategory, overtureCategory, tierBase] of [
      ["tourism/artwork", "artwork", 1000],
      ["amenity/cafe", "cafe", 2000],
      ["amenity/hospital", "hospital", 3000],
    ] as const) {
      const osmMin = accepted(
        ambientPlaceFromOsm({ ...osm, category: osmCategory, importance: 0.5, tags: {} }),
      );
      const overtureMax = accepted(
        ambientPlaceFromOverture({
          ...overture,
          basic_category: overtureCategory,
          confidence: 1.0,
        }),
      );
      expect(Number.isInteger(overtureMax.rank)).toBe(true);
      expect(overtureMax.rank).toBe(tierBase + 49);
      expect(osmMin.rank).toBe(tierBase + 50);
      expect(overtureMax.rank).toBeLessThan(osmMin.rank);
      expect(overtureMax.rank < 2500 || overtureMax.rank >= 2600).toBe(true);
    }

    const osmHospital = accepted(
      ambientPlaceFromOsm({ ...osm, category: "amenity/hospital", importance: 0.7, tags: {} }),
    );
    const overtureHospital = accepted(
      ambientPlaceFromOverture({ ...overture, basic_category: "hospital", confidence: 1.0 }),
    );
    expect(overtureHospital.rank).toBeLessThan(osmHospital.rank);
  });
  it("normalizes indexed slash categories", () => {
    expect(ambientCategory("amenity/hospital")).toBe("hospital");
    expect(ambientCategory("hospitals")).toBe("hospital");
    expect(ambientPlaceFromOsm({ ...osm, category: "amenity/hospital" })?.minZoom).toBe(13);
    expect(ambientPlaceFromOsm({ ...osm, category: "shop/bakery" })?.minZoom).toBe(15);
    expect(ambientPlaceFromOsm({ ...osm, category: "shop/books" })?.minZoom).toBe(15);
    expect(ambientPlaceFromOsm({ ...osm, category: "tourism/artwork" })?.minZoom).toBe(16);
  });
  it("promotes only corroborated cultural landmarks and preserves exclusion/tenant policy", () => {
    const base = { ...osm, category: "amenity/place_of_worship" };
    const regional = { wikidata: "Q156475", heritage: "4" };
    const designated = { wikidata: "Q156475", basilica: "yes" };
    expect(ambientPlaceFromOsm({ ...base, tags: regional })?.minZoom).toBe(15);
    expect(ambientPlaceFromOsm({ ...base, tags: designated })?.minZoom).toBe(14);
    expect(
      ambientPlaceFromOsm({ ...base, tags: { heritage: "1", wikipedia: "de:Dom" } })?.minZoom,
    ).toBe(14);
    const controls: Record<string, string>[] = [
      {},
      { wikidata: "Q156475" },
      { heritage: "4" },
      { wikidata: "Q156475", heritage: "no" },
      { wikidata: "bad", heritage: "4" },
      { wikipedia: "no-prefix", heritage: "4" },
      { wikidata: "Q156475", heritage: "0" },
    ];
    for (const tags of controls) {
      expect(ambientPlaceFromOsm({ ...base, tags })?.minZoom).toBe(16);
    }
    expect(ambientPlaceFromOsm({ ...base, tags: { ...designated, level: "1" } })?.minZoom).toBe(18);
    expect(ambientPlaceFromOsm({ ...base, tags: { ...designated, access: "private" } })).toBeNull();
    expect(ambientPlaceFromOsm({ ...base, tags: { ...designated, disused: "yes" } })).toBeNull();
    expect(ambientPlaceFromOsm({ ...base, category: "shop/books", tags: regional })?.minZoom).toBe(
      15,
    );
    expect(
      ambientPlaceFromOsm({ ...base, category: "amenity/bench", tags: regional })?.minZoom,
    ).toBe(16);
    const landmark = accepted(ambientPlaceFromOsm({ ...base, tags: designated }));
    expect(landmark.rank).toBeGreaterThan(
      accepted(ambientPlaceFromOsm({ ...osm, category: "shop/bakery" })).rank,
    );
    expect(landmark.rank).toBeLessThan(accepted(ambientPlaceFromOsm(osm)).rank);
  });
  it("rejects serialized, malformed and non-object policy tags", () => {
    for (const tags of [
      JSON.stringify({ wikidata: "Q896410", basilica: "minor" }),
      "not-json",
      [],
      { access: true },
    ]) {
      expect(ambientPlaceFromOsm({ ...osm, tags } as never)).toBeNull();
    }
  });
  it("fuses only accepted links, preserves OSM location and survives excluded Overture", () => {
    const a = accepted(ambientPlaceFromOsm(osm));
    const b = accepted(ambientPlaceFromOverture(overture));
    assert.isDefined(b.gersId);
    const fused = mergeAmbientPlaces([a], [b], new Map([[a.id, b.gersId]]));
    expect(fused).toHaveLength(1);
    expect(fused[0]).toMatchObject({
      id: a.id,
      gersId: "gers-a",
      name: "Klinik",
      coordinates: [6.08, 50.77],
      sources: "osm,overture",
    });
    expect(fused[0]?.names.de).toBe("Krankenhaus");
    expect(mergeAmbientPlaces([a], [b], new Map())).toHaveLength(2);
    const identity = new Map([["gers-a", ambientOvertureIdentityEvidence(overture)]]);
    expect(
      mergeAmbientPlaces([a], [], new Map([[a.id, "gers-a"]]), new Set(), identity)[0],
    ).toMatchObject({ gersId: "gers-a", sources: "osm" });
  });
  it("never replaces an explicit different basemap OSM identity through proximity", () => {
    const a = accepted(ambientPlaceFromOsm(osm));
    const label = {
      key: "base/other",
      name: a.name,
      category: a.category,
      coordinates: a.coordinates,
      osmId: "osm:node/2",
    };
    expect(matchAmbientBasemap([a], [label]).size).toBe(0);
    expect(matchAmbientBasemap([a], [{ ...label, osmId: a.id }]).get(label.key)?.id).toBe(a.id);
  });
  it("matches alternate landmark representative points within ten metres conservatively", () => {
    const a = {
      ...accepted(ambientPlaceFromOsm(osm)),
      id: "osm:way/28562993",
      name: "Quirinus-Münster",
      names: {},
      category: "place_of_worship",
      coordinates: [6.6933392733335495, 51.19904645716551] as [number, number],
    };
    const label = {
      key: "base/quirinus",
      name: a.name,
      category: "place_of_worship",
      coordinates: [6.693227291107178, 51.19902166658045] as [number, number],
    };
    expect(matchAmbientBasemap([a], [label]).get(label.key)?.id).toBe(a.id);
    expect(matchAmbientBasemap([a, { ...a, id: "osm:way/2" }], [label]).size).toBe(0);
    expect(matchAmbientBasemap([{ ...a, tenant: true }], [label]).size).toBe(0);
    expect(matchAmbientBasemap([a], [{ ...label, coordinates: [6.6931, 51.199] }]).size).toBe(0);
  });
  it("matches unique nearby compatible basemap labels and refuses branches and tenants", () => {
    const a = accepted(ambientPlaceFromOsm(osm));
    const label = {
      key: "base/1",
      name: "Klinik",
      coordinates: [6.08, 50.77] as [number, number],
      category: "hospital",
    };
    expect(matchAmbientBasemap([a], [label]).get(label.key)?.id).toBe(a.id);
    expect(matchAmbientBasemap([a, { ...a, id: "osm:node/2" }], [label]).size).toBe(0);
    expect(matchAmbientBasemap([{ ...a, tenant: true }], [label]).size).toBe(0);
    expect(matchAmbientBasemap([a], [{ ...label, category: "restaurant" }]).size).toBe(0);
    expect(matchAmbientBasemap([a], [{ ...label, coordinates: [6.081, 50.77] }]).size).toBe(0);
  });
});

describe("accepted-link gap-fill identity", () => {
  it("keeps canonical identity when only GERS is in the regional view, and suppresses a known closed OSM match", () => {
    const p = accepted(ambientPlaceFromOverture(overture));
    const links = new Map([["osm:node/9007199254740993", "gers-a"]]);
    expect(mergeAmbientPlaces([], [p], links)[0]?.id).toBe("osm:node/9007199254740993");
    expect(mergeAmbientPlaces([], [p], links, new Set(["osm:node/9007199254740993"]))).toEqual([]);
  });
});

describe("global ambient coverage", () => {
  it("accepts native worldwide regions and the exact Mercator planet preset", () => {
    expect(validateAmbientRegion({ name: "東京", bounds: [139.6, 35.5, 139.9, 35.8] })).toEqual({
      name: "東京",
      bounds: [139.6, 35.5, 139.9, 35.8],
    });
    expect(
      validateAmbientRegion({
        name: "Planet",
        coverage: "planet",
        bounds: [-180, -85.051129, 180, 85.051129],
      }).coverage,
    ).toBe("planet");
    for (const bounds of [
      [-180, -90, 180, 90],
      [-179, -85.051129, 180, 85.051129],
    ]) {
      expect(() => validateAmbientRegion({ name: "Planet", coverage: "planet", bounds })).toThrow();
    }
    expect(() =>
      validateAmbientRegion({ name: "Too wide", bounds: [-74, 40, -73, 40.3] }),
    ).toThrow();
  });
});

describe("ambient ingestion caching, isolation and differential parity", () => {
  function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    for (const child of Object.values(value)) deepFreeze(child);
    return Object.freeze(value);
  }

  it("truncates astral characters, emoji and lone surrogates at exact 120 code points", () => {
    const cases = [
      `  ${"😀".repeat(125)}  `,
      `${"a".repeat(119)}😀tail`,
      `${"a".repeat(118)}😀😀tail`,
      `${"a".repeat(119)}\uD800tail`,
      `${"a".repeat(119)}\uDC00tail`,
      `  ${"😀".repeat(60)}  `,
      `  ${"äöüß".repeat(40)}  `,
    ];
    for (const rawName of cases) {
      const expected = [...rawName.trim()].slice(0, 120).join("");
      const osmPlace = accepted(
        ambientPlaceFromOsm({ ...osm, name: rawName, tags: { "name:de": rawName } }),
      );
      expect(osmPlace.name).toBe(expected);
      expect(osmPlace.names.de).toBe(expected);
      const otPlace = accepted(
        ambientPlaceFromOverture({
          ...overture,
          name: rawName,
          names: { common: { en: rawName } },
        }),
      );
      expect(otPlace.name).toBe(expected);
      expect(otPlace.names.en).toBe(expected);
    }
  });

  it("never serves stale data for mutable or shallowly frozen Overture catalogues", () => {
    const mutableCatalogue: Attribution[] = [{ sourceId: "overture", name: "Overture v1" }];
    const row1 = { ...overture, sources_catalogue: mutableCatalogue };
    expect(accepted(ambientPlaceFromOverture(row1)).contributors?.[0]?.name).toBe("Overture v1");
    expect(ambientOvertureIdentityEvidence(row1).fieldContributors?.gersId?.[0]?.name).toBe(
      "Overture v1",
    );

    mutableCatalogue[0] = { sourceId: "overture", name: "Overture v2" };
    expect(accepted(ambientPlaceFromOverture(row1)).contributors?.[0]?.name).toBe("Overture v2");
    expect(ambientOvertureIdentityEvidence(row1).fieldContributors?.gersId?.[0]?.name).toBe(
      "Overture v2",
    );

    // Outer array frozen, inner element still mutable: must NOT cache stale values.
    const innerReceipt: Attribution = { sourceId: "overture", name: "Shallow v1" };
    const shallowFrozen = Object.freeze([innerReceipt]);
    const row2 = { ...overture, sources_catalogue: shallowFrozen as Attribution[] };
    expect(accepted(ambientPlaceFromOverture(row2)).contributors?.[0]?.name).toBe("Shallow v1");
    innerReceipt.name = "Shallow v2";
    expect(accepted(ambientPlaceFromOverture(row2)).contributors?.[0]?.name).toBe("Shallow v2");

    // Deeply frozen catalogue produces identical output and still rejects invalid frozen arrays.
    const deeplyFrozen = deepFreeze([
      { sourceId: "overture", name: "Frozen Overture" },
      { sourceId: "meta-places", name: "Frozen Meta" },
    ]);
    const row3 = {
      ...overture,
      sources: [{ property: "/names/primary", dataset: "meta" }],
      sources_catalogue: deeplyFrozen,
    };
    const pA = accepted(ambientPlaceFromOverture(row3));
    const pB = accepted(ambientPlaceFromOverture(row3));
    expect(pA).toEqual(pB);
    expect(pA.contributors?.map((r) => r.name)).toEqual(["Frozen Overture", "Frozen Meta"]);
    expect(() =>
      ambientPlaceFromOverture({
        ...overture,
        sources_catalogue: deepFreeze([{ sourceId: "overture" }]) as never,
      }),
    ).toThrow(/no valid sources catalogue/);
  });

  it("returns fresh non-aliased contributor arrays and cloned sourceLineage across calls", () => {
    const osmA = accepted(ambientPlaceFromOsm(osm));
    const osmB = accepted(ambientPlaceFromOsm(osm));
    expect(osmA.contributors).not.toBe(osmB.contributors);
    expect(osmA.fieldContributors?.name).not.toBe(osmB.fieldContributors?.name);
    osmA.contributors?.push({ sourceId: "mutated", name: "Mutated" });
    (osmA.fieldContributors?.name as Attribution[] | undefined)?.push({
      sourceId: "mutated",
      name: "Mutated",
    });
    expect(osmB.contributors?.map((r) => r.sourceId)).toEqual(["openstreetmap"]);
    expect(osmB.fieldContributors?.name?.map((r) => r.sourceId)).toEqual(["openstreetmap"]);

    const frozenCat = deepFreeze([
      { sourceId: "overture", name: "Overture" },
      { sourceId: "meta-places", name: "Meta" },
    ]);
    const row = {
      ...overture,
      sources: [{ property: "/names/primary", dataset: "meta" }],
      sources_catalogue: frozenCat,
      release: "2026-10-01.0",
    };
    const otA = accepted(ambientPlaceFromOverture(row));
    const otB = accepted(ambientPlaceFromOverture(row));
    expect(otA.contributors).not.toBe(otB.contributors);
    expect(otA.fieldContributors?.gersId).not.toBe(otB.fieldContributors?.gersId);
    expect(otA.sourceLineage?.sources).not.toBe(otB.sourceLineage?.sources);
    expect(otA.sourceLineage?.sources[0]).not.toBe(otB.sourceLineage?.sources[0]);
    otA.contributors?.push({ sourceId: "mutated", name: "Mutated" });
    (otA.fieldContributors?.gersId as Attribution[] | undefined)?.push({
      sourceId: "mutated",
      name: "Mutated",
    });
    const firstSource = otA.sourceLineage?.sources[0] as { dataset?: string } | undefined;
    assert.isDefined(firstSource);
    firstSource.dataset = "corrupted";
    expect(otB.contributors?.map((r) => r.sourceId)).toEqual(["overture", "meta-places"]);
    expect(otB.fieldContributors?.gersId?.map((r) => r.sourceId)).toEqual(["overture"]);
    expect(otB.sourceLineage?.sources[0]?.dataset).toBe("meta");

    const evA = ambientOvertureIdentityEvidence(row);
    const evB = ambientOvertureIdentityEvidence(row);
    expect(evA.fieldContributors?.gersId).not.toBe(evB.fieldContributors?.gersId);
    expect(evA.sourceLineage?.sources).not.toBe(evB.sourceLineage?.sources);

    // Non-primitive nested source item falls back to structuredClone without aliasing.
    const nestedSource = { property: "", dataset: "meta", extra: { nested: [1, 2] } } as never;
    const nestedRow = { ...row, sources: [nestedSource] };
    const nestedPlace = accepted(ambientPlaceFromOverture(nestedRow));
    (nestedPlace.sourceLineage?.sources[0] as { extra: { nested: number[] } }).extra.nested.push(3);
    expect((nestedSource as { extra: { nested: number[] } }).extra.nested).toEqual([1, 2]);
  });

  it("matches naive reference oracle across randomized OSM, Overture and merge cases", () => {
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => {
      const value = items[Math.floor(rand() * items.length)];
      assert.isDefined(value);
      return value;
    };

    const refLabel = (v: unknown) =>
      typeof v === "string" ? [...v.trim()].slice(0, 120).join("") : "";
    const refOsm = (row: AmbientOsmRow): AmbientPlace | null => {
      const rawTags: unknown = row.tags ?? {};
      if (
        !rawTags ||
        typeof rawTags !== "object" ||
        Array.isArray(rawTags) ||
        !Object.values(rawTags).every((v) => typeof v === "string")
      )
        return null;
      const tags = rawTags as Record<string, string>;
      const name = refLabel(row.name);
      if (
        !name ||
        !row.category?.trim() ||
        !Number.isFinite(row.lng) ||
        !Number.isFinite(row.lat) ||
        Math.abs(row.lng) > 180 ||
        Math.abs(row.lat) > 85.051129 ||
        !/^(node|way|relation)$/.test(row.osm_type) ||
        !/^\d+$/.test(row.osm_id) ||
        tags.access === "private" ||
        ["disused", "abandoned", "demolished", "removed", "closed"].some(
          (k) => tags[k] === "yes" || Object.keys(tags).some((t) => t.startsWith(`${k}:`)),
        )
      )
        return null;
      const category = row.category ?? "place";
      const c = ambientCategory(category);
      const cultural = new Set([
        "place_of_worship",
        "museum",
        "gallery",
        "castle",
        "monument",
        "archaeological_site",
        "attraction",
      ]);
      let landmark: 14 | 15 | null = null;
      if (cultural.has(c)) {
        const identified =
          /^Q[1-9]\d*$/.test(tags.wikidata ?? "") ||
          /^[a-z]{2,3}(?:-[a-z]+)?:\S/.test(tags.wikipedia ?? "");
        const heritage = /^(?:[1-9]|10|yes)$/.test(tags.heritage ?? "");
        const designated =
          tags.building === "cathedral" ||
          tags["church:type"] === "cathedral" ||
          ["yes", "minor", "major"].includes(tags.basilica ?? "");
        if (identified && (heritage || designated)) {
          landmark = designated || /^[1-3]$/.test(tags.heritage ?? "") ? 14 : 15;
        }
      }
      const wholeBuilding =
        landmark !== null &&
        row.osm_type !== "node" &&
        ["cathedral", "church", "castle", "museum"].includes(tags.building ?? "") &&
        !tags.indoor &&
        !tags["building:part"];
      const tenant =
        !wholeBuilding &&
        [tags.level, tags.floor].some((v) => v !== undefined && v !== "0" && v !== "0.0");
      const names: Record<string, string> = {};
      for (const lang of ["de", "en"]) {
        const v = refLabel(tags[`name:${lang}`]);
        if (v) names[lang] = v;
      }
      const essential = new Set([
        "hospital",
        "doctor",
        "pharmacy",
        "station",
        "aerodrome",
        "townhall",
        "library",
        "police",
        "fire_station",
      ]);
      const everyday = new Set([
        "restaurant",
        "cafe",
        "bank",
        "hotel",
        "supermarket",
        "bakery",
        "fuel",
        "gas_station",
        "shop",
        "dentist",
        "post_office",
      ]);
      const tier = essential.has(c)
        ? 3
        : landmark
          ? 2.5
          : everyday.has(c) || category.startsWith("shop/")
            ? 2
            : 1;
      return {
        id: `osm:${row.osm_type}/${row.osm_id}`,
        name,
        names,
        coordinates: [row.lng, row.lat],
        category: c,
        rank:
          tier * 1000 +
          Math.round(
            Math.max(0, Math.min(1, Number.isFinite(row.importance) ? row.importance : 0)) * 99,
          ),
        minZoom: tenant ? 18 : tier === 3 ? 13 : (landmark ?? (tier === 2 ? 15 : 16)),
        tenant,
        sources: "osm",
        contributors: snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
        fieldContributors: Object.fromEntries(
          [
            "name",
            ...Object.keys(names).map((lang) => `names.${lang}`),
            "coordinates",
            "category",
            "id",
          ].map((field) => [field, snapshotContributors([OPENSTREETMAP_ATTRIBUTION])]),
        ),
      };
    };

    const refOverture = (row: AmbientOvertureRow): AmbientPlace | null => {
      const name = refLabel(row.name);
      if (
        !name ||
        !row.gers_id ||
        !Number.isFinite(row.longitude) ||
        !Number.isFinite(row.latitude) ||
        Math.abs(row.longitude) > 180 ||
        Math.abs(row.latitude) > 85.051129 ||
        row.operating_status !== "open" ||
        row.confidence === null ||
        !Number.isFinite(row.confidence) ||
        row.confidence < 0.5
      )
        return null;
      const names: Record<string, string> = {};
      for (const lang of ["de", "en"]) {
        const v = refLabel(row.names?.common?.[lang]);
        if (v) names[lang] = v;
      }
      const evidence = overtureTaxonomyCategoryEvidence({
        basicCategory: row.basic_category,
        primary: row.taxonomy_primary,
        hierarchy: row.taxonomy_hierarchy,
        alternates: row.taxonomy_alternates,
      });
      const category = ambientCategory(evidence.category ?? row.basic_category ?? "place");
      const essential = new Set([
        "hospital",
        "doctor",
        "pharmacy",
        "station",
        "aerodrome",
        "townhall",
        "library",
        "police",
        "fire_station",
      ]);
      const everyday = new Set([
        "restaurant",
        "cafe",
        "bank",
        "hotel",
        "supermarket",
        "bakery",
        "fuel",
        "gas_station",
        "shop",
        "dentist",
        "post_office",
      ]);
      const tier = essential.has(category)
        ? 3
        : everyday.has(category) || category.startsWith("shop/")
          ? 2
          : 1;
      const place: AmbientPlace = {
        id: `overture:${row.gers_id}`,
        gersId: row.gers_id,
        name,
        names,
        coordinates: [row.longitude, row.latitude],
        category,
        rank: tier * 1000 + Math.round(overtureRankImportance(row.confidence) * 99),
        minZoom: tier === 3 ? 13 : tier === 2 ? 15 : 16,
        tenant: false,
        sources: "overture",
      };
      const catalogue = parseContributors(row.sources_catalogue);
      assert.isDefined(catalogue);
      const captured = captureOvertureFieldContributors(place, row.sources, catalogue, {
        name: ["/names/primary"],
        ...Object.fromEntries(
          Object.keys(names).map((lang) => [`names.${lang}`, [`/names/common/${lang}`]]),
        ),
        coordinates: ["/geometry"],
        category: evidence.category
          ? evidence.propertyPointers
          : row.basic_category
            ? ["/basic_category"]
            : [],
      });
      captured.fieldContributors.gersId = snapshotContributors(
        catalogue.filter((r) => r.sourceId === "overture"),
      );
      captured.contributors = contributorsForRecords(
        Object.values(captured.fieldContributors).map((contributors) => ({ contributors })),
      );
      return {
        ...captured,
        sourceLineage: { sources: structuredClone(row.sources ?? []), release: row.release },
      };
    };

    const categories = [
      "amenity/hospital",
      "amenity/cafe",
      "shop/bakery",
      "amenity/place_of_worship",
      "tourism/museum",
      "tourism/artwork",
      "",
      null,
    ];
    const osmTypes = ["node", "way", "relation", "invalid"];
    const osmPlaces: AmbientPlace[] = [];
    for (let i = 0; i < 200; i++) {
      const tags: Record<string, string> = {};
      if (rand() < 0.5) tags["name:de"] = `DE ${i}`;
      if (rand() < 0.5) tags["name:en"] = `EN ${i}`;
      if (rand() < 0.15) tags.level = pick(["0", "0.0", "1", "-1"]);
      if (rand() < 0.1) tags.floor = pick(["0", "2"]);
      if (rand() < 0.1) tags.access = pick(["yes", "private"]);
      if (rand() < 0.15)
        tags[pick(["disused", "abandoned", "demolished", "removed", "closed"])] = pick([
          "yes",
          "no",
        ]);
      if (rand() < 0.1) tags[`${pick(["disused", "abandoned", "closed"])}:amenity`] = "cafe";
      if (rand() < 0.2) {
        tags.wikidata = "Q156475";
        tags.heritage = pick(["1", "4", "yes", "no"]);
        tags.building = pick(["cathedral", "church", "yes"]);
      }
      const row: AmbientOsmRow = {
        osm_type: pick(osmTypes),
        osm_id: rand() < 0.9 ? String(1000 + i) : "abc",
        name: rand() < 0.9 ? `Place ${i}` : "   ",
        lng: -170 + rand() * 340,
        lat: -80 + rand() * 160,
        category: pick(categories),
        importance: rand(),
        tags,
      };
      const got = ambientPlaceFromOsm(row);
      const expected = refOsm(row);
      expect(got).toEqual(expected);
      if (got) osmPlaces.push(got);
    }

    const rawCatalogue: Attribution[] = [
      { sourceId: "overture", name: "Overture Maps" },
      { sourceId: "overture", name: "Overture Maps" }, // intentional duplicate
      { sourceId: "meta-places", name: "Meta" },
      { sourceId: "microsoft-places", name: "Microsoft" },
      { sourceId: "foursquare", name: "Foursquare" },
    ];
    const frozenCatalogue = deepFreeze(structuredClone(rawCatalogue));
    const otDatasets = ["meta", "Microsoft", "Foursquare", "overture"];
    const otProps = [
      "",
      "/names/primary",
      "/names/common/de",
      "/names/common/en",
      "/geometry",
      "/basic_category",
      "/taxonomy/primary",
      "/taxonomy/hierarchy/0",
      "/phones",
    ];
    const otPlaces: AmbientPlace[] = [];
    for (let i = 0; i < 200; i++) {
      const sourceCount = Math.floor(rand() * 5);
      const sources = Array.from({ length: sourceCount }, () => ({
        property: pick(otProps),
        dataset: pick(otDatasets),
      }));
      const row: AmbientOvertureRow = {
        gers_id: `gers-${i}`,
        name: rand() < 0.9 ? `Overture ${i}` : "",
        longitude: -170 + rand() * 340,
        latitude: -80 + rand() * 160,
        basic_category: pick(["restaurant", "cafe", "hospital", "artwork", null]),
        taxonomy_primary: pick(["cafe", "bakery", "unmatched", null]),
        taxonomy_hierarchy:
          rand() < 0.5 ? ["eat_and_drink", pick(["cafe", "bakery", "other"])] : null,
        names: {
          common: {
            ...(rand() < 0.5 ? { de: `OT DE ${i}` } : {}),
            ...(rand() < 0.5 ? { en: `OT EN ${i}` } : {}),
          },
        },
        confidence: rand() < 0.85 ? 0.5 + rand() * 0.5 : 0.3,
        operating_status: rand() < 0.9 ? "open" : "permanently_closed",
        sources,
        sources_catalogue: i % 2 === 0 ? frozenCatalogue : rawCatalogue,
        release: "2026-10-01.0",
      };
      const got = ambientPlaceFromOverture(row);
      const expected = refOverture(row);
      expect(got).toEqual(expected);
      if (got) otPlaces.push(got);
    }

    // Verify mergeAmbientPlaces parity both with empty links and populated links
    const unlinked = mergeAmbientPlaces(osmPlaces, otPlaces, new Map());
    expect(unlinked).toHaveLength(osmPlaces.length + otPlaces.length);
    for (let i = 1; i < unlinked.length; i++) {
      const prev = unlinked[i - 1];
      const curr = unlinked[i];
      assert.isDefined(prev);
      assert.isDefined(curr);
      expect(
        prev.rank > curr.rank ||
          (prev.rank === curr.rank && prev.id.localeCompare(curr.id, "en") <= 0),
      ).toBe(true);
    }

    const links = new Map<string, string>();
    for (let i = 0; i < Math.min(40, osmPlaces.length, otPlaces.length); i++) {
      const o = osmPlaces[i];
      const ot = otPlaces[i];
      assert.isDefined(o);
      assert.isDefined(ot);
      if (ot.gersId) links.set(o.id, ot.gersId);
    }
    const merged = mergeAmbientPlaces(osmPlaces, otPlaces, links);
    expect(merged.filter((p) => p.sources === "osm,overture")).toHaveLength(links.size);
  });

  it("ignores inherited enumerable properties on Object.prototype when aggregating Overture fieldContributors", () => {
    const protoKey = "__test_ambient_inherited_field__";
    let place: AmbientPlace | null = null;
    Object.defineProperty(Object.prototype, protoKey, {
      value: [{ sourceId: "polluted", name: "Polluted Source" }],
      enumerable: true,
      writable: true,
      configurable: true,
    });
    try {
      place = ambientPlaceFromOverture(overture);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[protoKey];
    }
    expect(accepted(place).contributors?.map((c) => c.sourceId)).not.toContain("polluted");
  });

  it("does not cache an Overture catalogue with a non-enumerable mutable publisher", () => {
    const mutablePublisher = { name: "Initial Publisher" };
    const receipt: Record<string, unknown> = {
      sourceId: "overture",
      name: "Overture Maps",
    };
    Object.defineProperty(receipt, "publisher", {
      value: mutablePublisher,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    Object.freeze(receipt);
    const catalogue = Object.freeze([receipt]) as unknown as Attribution[];

    const first = accepted(ambientPlaceFromOverture({ ...overture, sources_catalogue: catalogue }));
    expect(first.contributors?.[0]?.publisher?.name).toBe("Initial Publisher");

    mutablePublisher.name = "Updated Publisher";
    const second = accepted(
      ambientPlaceFromOverture({ ...overture, sources_catalogue: catalogue }),
    );
    expect(second.contributors?.[0]?.publisher?.name).toBe("Updated Publisher");
  });
});
