import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATEGORY_FILTERS, matchesCategoryFilter } from "@openmapx/core/places/osmCategoryFilters";
import { describe, expect, it } from "vitest";
import {
  cleanupFilteredOsmPbf,
  deduplicateOsmPoiRecords,
  featureToOsmPoiRecord,
  osmTagsToCategory,
  representativePoint,
} from "../../src/jobs/overture/extract-osm-pois.js";

describe("OSM POI batch deduplication", () => {
  it("keeps the later geometry for duplicate source identities", () => {
    const first = featureToOsmPoiRecord({
      id: "w42",
      geometry: {
        type: "LineString",
        coordinates: [
          [1, 1],
          [2, 2],
        ],
      },
      properties: { name: "First" },
    });
    const later = featureToOsmPoiRecord({
      id: "a84",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [1, 1],
            [2, 1],
            [1, 1],
          ],
        ],
      },
      properties: { name: "Later" },
    });
    if (!first || !later) throw new Error("expected records");

    expect(deduplicateOsmPoiRecords([first, later])).toEqual([later]);
  });
});

describe("OSM POI export streaming", () => {
  it("removes the country-scale filtered PBF after export", () => {
    const dir = mkdtempSync(join(tmpdir(), "openmapx-filtered-pbf-"));
    const path = join(dir, "region-pois.osm.pbf");
    writeFileSync(path, "temporary");
    cleanupFilteredOsmPbf(path);
    expect(existsSync(path)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("featureToOsmPoiRecord", () => {
  it("maps a named Point feature with a type_id to an OsmPoiRecord", () => {
    const rec = featureToOsmPoiRecord({
      id: "n123",
      geometry: { type: "Point", coordinates: [13.4, 52.5] },
      properties: { name: "Späti", shop: "convenience" },
    });
    expect(rec).toEqual({
      osmType: "node",
      osmId: "123",
      name: "Späti",
      lat: 52.5,
      lng: 13.4,
      h3R8: expect.any(String),
      category: expect.anything(),
      tags: { name: "Späti", shop: "convenience" },
    });
  });

  it.each([
    [{ amenity: "place_of_worship", religion: "muslim" }, "mosques"],
    [{ amenity: "place_of_worship", religion: "christian" }, "churches"],
    [{ amenity: "place_of_worship", religion: "bahai" }, undefined],
    // It is still a bank, and a cafe belongs to the later of its categories.
    [{ amenity: "bank", atm: "yes" }, "banks"],
    [{ amenity: "cafe" }, "cafes"],
  ])("puts %o into the category %s", (tags, category) => {
    expect(osmTagsToCategory(tags)).toBe(category);
  });

  it("derives osmType from the way/relation id prefix and uses a representative point", () => {
    const way = featureToOsmPoiRecord({
      id: "w999",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [10, 50],
            [12, 50],
            [12, 52],
            [10, 52],
            [10, 50],
          ],
        ],
      },
      properties: { name: "Park" },
    });
    expect(way?.osmType).toBe("way");
    expect(way?.osmId).toBe("999");
    expect(way?.lat).toBeCloseTo(51, 0);
  });

  it("uses Osmium source attributes for areas and excludes them from OSM tags", () => {
    const area = featureToOsmPoiRecord({
      id: "a999",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [9, 49],
            [10, 49],
            [10, 50],
            [9, 49],
          ],
        ],
      },
      properties: { "@type": "way", "@id": "25422078", name: "WVV", amenity: "parking" },
    });

    expect(area).toMatchObject({
      osmType: "way",
      osmId: "25422078",
      name: "WVV",
      tags: { name: "WVV", amenity: "parking" },
    });
    expect(area?.tags).toEqual({ name: "WVV", amenity: "parking" });
  });

  it("decodes Osmium area IDs when source attributes are unavailable", () => {
    const wayArea = featureToOsmPoiRecord({
      id: "a200",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [1, 1],
            [2, 1],
            [1, 1],
          ],
        ],
      },
      properties: { name: "Way area" },
    });
    const relationArea = featureToOsmPoiRecord({
      id: "a203",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [1, 1],
            [2, 1],
            [1, 1],
          ],
        ],
      },
      properties: { name: "Relation area" },
    });

    expect(wayArea).toMatchObject({ osmType: "way", osmId: "100" });
    expect(relationArea).toMatchObject({ osmType: "relation", osmId: "101" });
  });

  it("returns null for unnamed features, missing geometry, or unparseable ids", () => {
    expect(
      featureToOsmPoiRecord({ id: "n1", geometry: { type: "Point", coordinates: [1, 2] } }),
    ).toBeNull();
    expect(featureToOsmPoiRecord({ id: "n1", properties: { name: "x" } })).toBeNull();
    expect(
      featureToOsmPoiRecord({
        id: "",
        geometry: { type: "Point", coordinates: [1, 2] },
        properties: { name: "x" },
      }),
    ).toBeNull();
  });

  it("rejects coordinates that cannot be indexed by H3", () => {
    expect(
      featureToOsmPoiRecord({
        id: "n1",
        geometry: { type: "Point", coordinates: [13.4, 95] },
        properties: { name: "Invalid" },
      }),
    ).toBeNull();
  });

  it("rejects empty, non-string, or inherited names and preserves tag filtering parity", () => {
    expect(
      featureToOsmPoiRecord({
        id: "n1",
        geometry: { type: "Point", coordinates: [13.4, 52.5] },
        properties: { name: "", amenity: "cafe" },
      }),
    ).toBeNull();
    expect(
      featureToOsmPoiRecord({
        id: "n2",
        geometry: { type: "Point", coordinates: [13.4, 52.5] },
        properties: { name: 42, amenity: "cafe" },
      }),
    ).toBeNull();
    const inheritedProps = Object.assign(Object.create({ name: "Inherited" }), {
      amenity: "cafe",
    }) as Record<string, unknown>;
    expect(
      featureToOsmPoiRecord({
        id: "n3",
        geometry: { type: "Point", coordinates: [13.4, 52.5] },
        properties: inheritedProps,
      }),
    ).toBeNull();

    const rec = featureToOsmPoiRecord({
      id: "n4",
      geometry: { type: "Point", coordinates: [13.4, 52.5] },
      properties: {
        "@type": "node",
        "@id": 987654,
        "@version": 2,
        name: "Coffee Spot",
        amenity: "cafe",
        seats: 24,
        outdoor: true,
      },
    });
    expect(rec).toEqual({
      osmType: "node",
      osmId: "987654",
      name: "Coffee Spot",
      lat: 52.5,
      lng: 13.4,
      h3R8: expect.any(String),
      category: "cafes",
      tags: { name: "Coffee Spot", amenity: "cafe" },
    });
  });

  it("matches reference CATEGORY_FILTERS lookup with zero parity mismatches", () => {
    const referenceByTag = new Map<
      string,
      Array<{ catId: string; filter: (typeof CATEGORY_FILTERS)[string][number] }>
    >();
    for (const [catId, filters] of Object.entries(CATEGORY_FILTERS).reverse()) {
      for (const filter of filters) {
        const tag = `${filter.key}=${filter.value}`;
        referenceByTag.set(tag, [...(referenceByTag.get(tag) ?? []), { catId, filter }]);
      }
    }
    const referenceLookup = (tags: Record<string, string>): string | undefined => {
      for (const [key, value] of Object.entries(tags)) {
        const match = referenceByTag
          .get(`${key}=${value}`)
          ?.find(({ filter }) => matchesCategoryFilter(filter, tags));
        if (match) return match.catId;
      }
      return undefined;
    };

    const samples: Record<string, string>[] = [
      {},
      { name: "Plain", highway: "residential", surface: "asphalt" },
      { amenity: "bank", atm: "yes" },
      { atm: "yes", amenity: "bank" },
      { amenity: "place_of_worship", religion: "christian" },
      { amenity: "place_of_worship", religion: "jewish" },
      { amenity: "place_of_worship", religion: "unknown" },
      { amenity: "recycling", recycling_type: "container" },
      { amenity: "recycling", recycling_type: "centre" },
      Object.assign(Object.create({ amenity: "cafe" }), { shop: "books" }) as Record<
        string,
        string
      >,
    ];
    for (const filters of Object.values(CATEGORY_FILTERS)) {
      for (const filter of filters) {
        samples.push({
          name: "Test POI",
          [filter.key]: filter.value,
          ...(filter.tags ?? {}),
        });
        if (filter.tags) {
          samples.push({ name: "Missing extra tag", [filter.key]: filter.value });
        }
      }
    }

    for (const tags of samples) {
      expect(osmTagsToCategory(tags)).toBe(referenceLookup(tags));
    }
  });
});

describe("representativePoint", () => {
  it("returns the mean lat/lng for a simple Polygon ring", () => {
    const geom = {
      type: "Polygon",
      coordinates: [
        [
          [10, 50],
          [12, 50],
          [12, 52],
          [10, 52],
          [10, 50],
        ],
      ],
    };
    const result = representativePoint(geom);
    if (result === null) throw new Error("expected a representative point");
    const [lng, lat] = result;
    expect(lat).toBeCloseTo(50.8, 1);
    // Circular mean of [10, 12, 12, 10, 10] ≈ 10.8 (slightly below arithmetic 10.8
    // due to circular path vs straight line at these small angles)
    expect(lng).toBeCloseTo(10.8, 0);
  });

  it("returns null for an empty ring", () => {
    expect(representativePoint({ type: "Polygon", coordinates: [[]] })).toBeNull();
  });

  it("antimeridian ring: lngs straddling ±180 yield a representative lng near ±180, not ~0", () => {
    // A ring with vertices at lng -179 and lng 179 should resolve near ±180
    // via circular mean, not to ~0 which arithmetic mean would give.
    const geom = {
      type: "Polygon",
      coordinates: [
        [
          [-179, 60],
          [179, 60],
          [179, 61],
          [-179, 61],
          [-179, 60],
        ],
      ],
    };
    const result = representativePoint(geom);
    if (result === null) throw new Error("expected a representative point");
    const [lng, lat] = result;
    // Circular mean of -179 and 179 (via sin/cos) should yield ±180 (wraps to 180 or -180).
    // The absolute value of the result should be close to 180, not 0.
    expect(Math.abs(lng)).toBeGreaterThan(170);
    expect(lat).toBeCloseTo(60.4, 1);
  });
});
