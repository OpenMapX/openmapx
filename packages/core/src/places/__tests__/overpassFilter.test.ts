import { describe, expect, it, vi } from "vitest";
import { OVERPASS_FETCH_LIMIT } from "../overpass.service";
import {
  buildFilterQuery,
  categoriesToFilter,
  FILTER_LIMITS,
  normalizeFilter,
  type OverpassFilter,
  removeFilterPredicate,
  searchByFilter,
  validateOverpassFilter,
} from "../overpassFilter";

vi.mock("../overpass", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../overpass")>()),
  overpassQuery: vi.fn().mockResolvedValue({
    elements: [
      {
        type: "node",
        id: 1,
        lat: 48.86,
        lon: 2.35,
        tags: { amenity: "cafe", name: "Test Cafe" },
      },
    ],
  }),
}));

describe("validateOverpassFilter", () => {
  it("accepts a minimal single-selector filter and applies the op default", () => {
    const r = validateOverpassFilter({
      selectors: [{ tags: [{ key: "amenity", value: "cafe" }] }],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.filter.selectors[0]?.tags[0]).toEqual({ key: "amenity", op: "=", value: "cafe" });
    }
  });

  it("rejects a filter with no selectors", () => {
    expect(validateOverpassFilter({ selectors: [] }).ok).toBe(false);
  });

  it("rejects an empty selector (would match all)", () => {
    expect(validateOverpassFilter({ selectors: [{ tags: [] }] }).ok).toBe(false);
  });

  it("rejects a key with QL metacharacters", () => {
    expect(
      validateOverpassFilter({ selectors: [{ tags: [{ key: 'amenity"]node[', value: "x" }] }] }).ok,
    ).toBe(false);
  });

  it("rejects too many selectors", () => {
    const selectors = Array.from({ length: FILTER_LIMITS.MAX_SELECTORS + 1 }, () => ({
      tags: [{ key: "amenity", value: "cafe" }],
    }));
    expect(validateOverpassFilter({ selectors }).ok).toBe(false);
  });

  it("requires a value for = and ~ but not exists", () => {
    expect(
      validateOverpassFilter({ selectors: [{ tags: [{ key: "amenity", op: "=" }] }] }).ok,
    ).toBe(false);
    expect(
      validateOverpassFilter({ selectors: [{ tags: [{ key: "internet_access", op: "exists" }] }] })
        .ok,
    ).toBe(true);
  });

  it("rejects an over-long regex value", () => {
    const value = "a".repeat(FILTER_LIMITS.MAX_REGEX_LEN + 1);
    expect(
      validateOverpassFilter({ selectors: [{ tags: [{ key: "cuisine", op: "~", value }] }] }).ok,
    ).toBe(false);
  });

  it("rejects when total predicate count exceeds the cap", () => {
    const selectors = Array.from({ length: 6 }, () => ({
      tags: Array.from({ length: 8 }, () => ({ key: "amenity", value: "x" })),
    }));
    expect(validateOverpassFilter({ selectors }).ok).toBe(false);
  });
});

const BBOX = { south: 48.85, west: 2.33, north: 48.87, east: 2.37 };

describe("buildFilterQuery", () => {
  it("ORs selectors and ANDs require + exclude across each", () => {
    const filter = validateOverpassFilter({
      selectors: [
        { tags: [{ key: "amenity", value: "cafe" }] },
        { tags: [{ key: "shop", value: "bakery" }] },
      ],
      require: [
        { key: "diet:vegan", op: "~", value: "yes|only" },
        { key: "internet_access", op: "exists" },
      ],
      exclude: [{ key: "brand", op: "exists" }],
    });
    expect(filter.ok).toBe(true);
    if (!filter.ok) return;
    const q = buildFilterQuery(filter.filter, BBOX);
    expect(q).toContain(
      'nwr["amenity"="cafe"]["diet:vegan"~"yes|only"]["internet_access"]["brand"!~"."]["name"](48.85,2.33,48.87,2.37);',
    );
    expect(q).toContain(
      'nwr["shop"="bakery"]["diet:vegan"~"yes|only"]["internet_access"]["brand"!~"."]["name"](48.85,2.33,48.87,2.37);',
    );
    expect(q.startsWith("[out:json][timeout:15];")).toBe(true);
    expect(q.trimEnd().endsWith(`out center ${OVERPASS_FETCH_LIMIT + 1};`)).toBe(true);
  });

  it("asks for places without a name only where most have none", () => {
    const lines = (selectors: OverpassFilter["selectors"]) =>
      buildFilterQuery({ selectors }, BBOX).match(/nwr.*(?=\()/g);
    expect(
      lines([
        { tags: [{ key: "leisure", value: "park" }] },
        { tags: [{ key: "leisure", value: "playground" }] },
        { tags: [{ key: "amenity", value: "bench" }] },
        { tags: [{ key: "amenity", op: "~", value: "restaurant|cafe" }] },
        { tags: [{ key: "shop", op: "exists" }] },
        {
          tags: [
            { key: "drinking_water", op: "exists" },
            { key: "amenity", value: "toilets" },
          ],
        },
      ]),
    ).toEqual([
      'nwr["leisure"="park"]["name"]',
      'nwr["leisure"="playground"]',
      'nwr["amenity"="bench"]',
      'nwr["amenity"~"restaurant|cafe"]["name"]',
      'nwr["shop"]["name"]',
      'nwr["drinking_water"]["amenity"="toilets"]',
    ]);
  });

  it("escapes literal values and regex values", () => {
    const filter = validateOverpassFilter({
      selectors: [
        {
          tags: [
            { key: "name", op: "~", value: "a.b" },
            { key: "operator", value: 'A "B"' },
          ],
        },
      ],
    });
    if (!filter.ok) throw new Error("expected ok");
    const q = buildFilterQuery(filter.filter, BBOX);
    expect(q).toContain(String.raw`["name"~"a\\.b"]`);
    expect(q).toContain('["operator"="A \\"B\\""]');
  });

  it("matches or excludes a value within a list, for tags that hold lists", () => {
    const filter = validateOverpassFilter({
      selectors: [{ tags: [{ key: "amenity", value: "doctors" }] }],
      require: [{ key: "healthcare:speciality", value: "cardiology" }],
      exclude: [{ key: "cuisine", value: "pizza" }],
    });
    if (!filter.ok) throw new Error("expected ok");
    expect(buildFilterQuery(filter.filter, BBOX)).toContain(
      'nwr["amenity"="doctors"]["healthcare:speciality"~"(^|;) *cardiology *(;|$)"]["cuisine"!~"(^|;) *pizza *(;|$)"]',
    );
  });

  it("honors elementTypes override", () => {
    const filter = validateOverpassFilter({
      selectors: [{ tags: [{ key: "amenity", value: "cafe" }] }],
      elementTypes: ["node"],
    });
    if (!filter.ok) throw new Error("expected ok");
    const q = buildFilterQuery(filter.filter, BBOX);
    expect(q).toContain('node["amenity"="cafe"]');
    expect(q).not.toContain("way[");
  });
});

describe("query size", () => {
  const pred = (i: number, op: "=" | "~" = "=") => ({ key: `key${i}`, op, value: "x".repeat(60) });

  it("compiles each element type once however often it is listed", () => {
    const result = validateOverpassFilter({
      selectors: [{ tags: [{ key: "amenity", value: "cafe" }] }],
      elementTypes: Array.from({ length: 10_000 }, (_, i) => (i % 2 ? "node" : "way")),
    });
    if (!result.ok) throw new Error(result.error);
    expect(result.filter.elementTypes).toEqual(["way", "node"]);
  });

  it("refuses a filter whose shared predicates multiply past the query limit", () => {
    const shared = Array.from({ length: 8 }, (_, i) => pred(i));
    const selectors = Array.from({ length: 12 }, (_, i) => ({ tags: [pred(i)] }));
    expect(
      validateOverpassFilter({
        selectors,
        require: shared,
        exclude: shared,
        elementTypes: ["node", "way", "relation"],
      }),
    ).toEqual({ ok: false, error: "filter is too complex" });
    expect(validateOverpassFilter({ selectors, elementTypes: ["node", "way"] }).ok).toBe(true);
  });
});

describe("categoriesToFilter", () => {
  it("maps known categories to OR'd selectors and attributes to require", () => {
    const f = categoriesToFilter(["cafes", "bakeries"], { "diet:vegan": "yes" });
    expect(f).not.toBeNull();
    expect(
      f?.selectors.some((s) => s.tags[0]?.key === "amenity" && s.tags[0]?.value === "cafe"),
    ).toBe(true);
    expect(
      f?.selectors.some((s) => s.tags[0]?.key === "shop" && s.tags[0]?.value === "bakery"),
    ).toBe(true);
    expect(f?.require).toEqual([{ key: "diet:vegan", op: "=", value: "yes" }]);
  });
  it("keeps the further tags of a kind of place", () => {
    expect(categoriesToFilter(["synagogues"], {})?.selectors).toEqual([
      {
        tags: [
          { key: "amenity", op: "=", value: "place_of_worship" },
          { key: "religion", op: "=", value: "jewish" },
        ],
      },
      { tags: [{ key: "building", op: "=", value: "synagogue" }] },
    ]);
  });
  it("stays within the limits for a search that names several large categories", () => {
    const filter = categoriesToFilter(["restaurants", "hotels", "temples", "atms"], {});
    expect(validateOverpassFilter(filter)).toMatchObject({ ok: true });
  });
  it("returns null when no known categories", () => {
    expect(categoriesToFilter(["definitely_not_a_category"], {})).toBeNull();
  });
});

describe("normalizeFilter", () => {
  it("orders predicates deterministically for stable hashing", () => {
    const a = normalizeFilter({
      selectors: [
        {
          tags: [
            { key: "b", op: "=", value: "2" },
            { key: "a", op: "=", value: "1" },
          ],
        },
      ],
    });
    const b = normalizeFilter({
      selectors: [
        {
          tags: [
            { key: "a", op: "=", value: "1" },
            { key: "b", op: "=", value: "2" },
          ],
        },
      ],
    });
    expect(JSON.stringify(a)).toEqual(JSON.stringify(b));
  });

  it("treats explicit empty require/exclude the same as absent for stable hashing", () => {
    const selectors = [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }];
    const withEmpty = normalizeFilter({ selectors, require: [], exclude: [] });
    const withAbsent = normalizeFilter({ selectors });
    expect(JSON.stringify(withEmpty)).toEqual(JSON.stringify(withAbsent));
  });
});

describe("searchByFilter", () => {
  it("passes the compiled QL, its area and cancellation signal to Overpass and maps results", async () => {
    const filter = validateOverpassFilter({
      selectors: [{ tags: [{ key: "amenity", value: "cafe" }] }],
    });
    if (!filter.ok) throw new Error("expected ok");
    const { signal } = new AbortController();
    const { results, truncated } = await searchByFilter(filter.filter, BBOX, signal);
    const { overpassQuery } = await import("../overpass");
    expect(overpassQuery).toHaveBeenLastCalledWith(
      expect.stringContaining('nwr["amenity"="cafe"]["name"](48.85,2.33,48.87,2.37);'),
      { signal, area: BBOX },
    );
    expect(vi.mocked(overpassQuery).mock.lastCall?.[1]?.signal).toBe(signal);
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("Test Cafe");
    expect(truncated).toBe(false);
  });
});

describe("removeFilterPredicate", () => {
  const baseFilter = {
    selectors: [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }],
    require: [
      { key: "outdoor_seating", op: "=" as const, value: "yes" },
      { key: "wheelchair", op: "=" as const, value: "yes" },
    ],
    exclude: [{ key: "brand", op: "exists" as const }],
  };

  it("removes a require predicate by index and returns a new filter without it", () => {
    const before = structuredClone(baseFilter);
    const result = removeFilterPredicate(baseFilter, "require", 0);
    expect(baseFilter).toEqual(before);
    expect(result.require).toHaveLength(1);
    expect(result.require?.[0]?.key).toBe("wheelchair");
    expect(result.selectors).toEqual(baseFilter.selectors);
    expect(result.exclude).toEqual(baseFilter.exclude);
  });

  it("omits the require list entirely when removing the last predicate", () => {
    const single = {
      selectors: [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }],
      require: [{ key: "outdoor_seating", op: "=" as const, value: "yes" }],
    };
    const result = removeFilterPredicate(single, "require", 0);
    expect(result.require).toBeUndefined();
  });

  it("removes an exclude predicate and omits the list when it becomes empty", () => {
    const result = removeFilterPredicate(baseFilter, "exclude", 0);
    expect(result.exclude).toBeUndefined();
    expect(result.require).toEqual(baseFilter.require);
  });

  it("is a no-op for an out-of-range index", () => {
    const result = removeFilterPredicate(baseFilter, "require", 99);
    expect(result.require).toEqual(baseFilter.require);
    expect(result.exclude).toEqual(baseFilter.exclude);
  });
});
