import { describe, expect, it } from "vitest";
import { loadPresetIndex } from "./loader";
import { canonicalTagSet, searchPresets } from "./matcher";

const index = loadPresetIndex(["en", "de"]);
const noSuppression = new Set<string>();

describe("searchPresets", () => {
  it.each([
    ["sweet", "name", "Sweet Store"],
    ["dessert kiosk", "alias", "dessert kiosk"],
    ["dessert", "alias", "dessert kiosk"],
    ["frozen dessert", "term", "frozen dessert"],
    ["frozen", "term", "frozen dessert"],
    ["rozen", "term", "frozen dessert"],
  ])("preserves the full winning candidate for %s", (q, matchedOn, matchedValue) => {
    const controlled = new Map([
      [
        "en",
        [
          {
            presetId: "shop/sweets",
            displayName: "Sweet Store",
            normalizedName: "sweet store",
            normalizedAliases: ["dessert kiosk"],
            normalizedTerms: ["frozen dessert"],
            tags: { shop: "confectionery" },
            matchScore: 1,
          },
        ],
      ],
    ]);
    expect(
      searchPresets(controlled, { q, lang: "en", limit: 8, suppressTagSets: noSuppression })[0],
    ).toMatchObject({ matchedOn, matchedValue });
  });
  it("finds an OSM ice-cream shop by German term 'Eisdiele'", () => {
    const results = searchPresets(index, {
      q: "eisdiele",
      lang: "de",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]?.id).toBe("amenity/ice_cream");
    expect(results[0]?.matchedOn).toBe("term");
    expect(results[0]?.tags).toEqual({ amenity: "ice_cream" });
  });

  it("finds fuel by German colloquial 'Tanke'", () => {
    const results = searchPresets(index, {
      q: "tanke",
      lang: "de",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]?.id).toBe("amenity/fuel");
  });

  it("finds pharmacy by German 'Apotheke'", () => {
    const results = searchPresets(index, {
      q: "apotheke",
      lang: "de",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]?.id).toBe("amenity/pharmacy");
  });

  it("finds theatres by a name with soft hyphens in the German schema", () => {
    const results = searchPresets(index, {
      q: "theater",
      lang: "de",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]).toMatchObject({
      id: "amenity/theatre",
      name: "Theater",
      matchedOn: "name",
    });
  });

  it("finds ice cream shop by English query and returns the display-cased name", () => {
    const results = searchPresets(index, {
      q: "ice cream",
      lang: "en",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]?.id).toBe("amenity/ice_cream");
    expect(results[0]?.matchedOn).toBe("name");
    expect(results[0]?.name).toBe("Ice Cream Shop");
  });

  it("returns empty for nonsense", () => {
    const results = searchPresets(index, {
      q: "qzxqzxqzx",
      lang: "en",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results).toEqual([]);
  });

  it("is case- and diacritic-insensitive", () => {
    const a = searchPresets(index, {
      q: "CAFÉ",
      lang: "en",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    const b = searchPresets(index, {
      q: "cafe",
      lang: "en",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(a.map((r) => r.id)).toEqual(b.map((r) => r.id));
    expect(a.length).toBeGreaterThan(0);
  });

  it("falls back to English when language is missing", () => {
    const results = searchPresets(index, {
      q: "ice cream",
      lang: "fr",
      limit: 8,
      suppressTagSets: noSuppression,
    });
    expect(results[0]?.id).toBe("amenity/ice_cream");
  });

  it("respects the limit", () => {
    const results = searchPresets(index, {
      q: "shop",
      lang: "en",
      limit: 3,
      suppressTagSets: noSuppression,
    });
    expect(results.length).toBeLessThanOrEqual(3);
  });

  it("suppresses presets whose tag-set is in suppressTagSets", () => {
    const suppress = new Set([canonicalTagSet({ amenity: "ice_cream" })]);
    const results = searchPresets(index, {
      q: "ice cream",
      lang: "en",
      limit: 8,
      suppressTagSets: suppress,
    });
    expect(results.find((r) => r.id === "amenity/ice_cream")).toBeUndefined();
  });

  it("ignores empty queries", () => {
    expect(
      searchPresets(index, { q: "", lang: "en", limit: 8, suppressTagSets: noSuppression }),
    ).toEqual([]);
    expect(
      searchPresets(index, { q: "  ", lang: "en", limit: 8, suppressTagSets: noSuppression }),
    ).toEqual([]);
  });
});

describe("canonicalTagSet", () => {
  const referenceCanonicalTagSet = (tags: Record<string, string>): string =>
    JSON.stringify(Object.entries(tags).sort(([a], [b]) => a.localeCompare(b)));

  it("is order-independent", () => {
    expect(canonicalTagSet({ a: "1", b: "2" })).toBe(canonicalTagSet({ b: "2", a: "1" }));
  });

  it("differs between distinct tag sets", () => {
    expect(canonicalTagSet({ amenity: "fuel" })).not.toBe(
      canonicalTagSet({ amenity: "restaurant" }),
    );
  });

  it("matches the reference implementation for 0, 1, 2, multi-key and special-character tag sets", () => {
    const cases: Record<string, string>[] = [
      {},
      { amenity: "cafe" },
      { "": "" },
      { 'quote"key\\slash': 'line1\n"line2"\t🎉' },
      { "addr:housenumber": "12/A", amenity: "parking" },
      { z: "1", a: "2" },
      { amenity: "charging_station", fee: "yes", access: "public", capacity: "4" },
      { über: "ja", a: "1", ä: "2" },
    ];
    for (const tags of cases) {
      expect(canonicalTagSet(tags)).toBe(referenceCanonicalTagSet(tags));
    }

    // Prototype properties must be ignored, matching Object.entries.
    const inherited = Object.assign(Object.create({ inheritedKey: "ignored" }), {
      amenity: "bench",
    }) as Record<string, string>;
    expect(canonicalTagSet(inherited)).toBe(referenceCanonicalTagSet(inherited));
  });

  it("matches the reference implementation for every preset in the loaded schema", () => {
    const enSlice = index.get("en") ?? [];
    expect(enSlice.length).toBeGreaterThan(1000);
    for (const entry of enSlice) {
      expect(canonicalTagSet(entry.tags)).toBe(referenceCanonicalTagSet(entry.tags));
    }
  });
});

describe("searchPresets parity", () => {
  it("matches a naive reference matcher across queries, languages and suppression sets", () => {
    const referenceCanonical = (tags: Record<string, string>) =>
      JSON.stringify(Object.entries(tags).sort(([a], [b]) => a.localeCompare(b)));
    const normalize = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();

    const naiveSearch = (q: string, lang: string, limit: number, suppressTagSets: Set<string>) => {
      const qn = normalize(q);
      if (qn.length === 0) return [];
      const slice = index.get(lang) ?? index.get("en") ?? [];
      const hits: Array<{
        entry: (typeof slice)[number];
        score: number;
        matchedOn: "name" | "alias" | "term";
        matchedValue: string;
      }> = [];
      for (const entry of slice) {
        if (suppressTagSets.has(referenceCanonical(entry.tags))) continue;
        let hit: (typeof hits)[number] | undefined;
        if (entry.normalizedName === qn) {
          hit = {
            entry,
            score: 1000 * entry.matchScore,
            matchedOn: "name",
            matchedValue: entry.displayName,
          };
        } else if (entry.normalizedName.startsWith(qn)) {
          hit = {
            entry,
            score: 500 * entry.matchScore,
            matchedOn: "name",
            matchedValue: entry.displayName,
          };
        } else if (entry.normalizedName.includes(qn)) {
          hit = {
            entry,
            score: 250 * entry.matchScore,
            matchedOn: "name",
            matchedValue: entry.displayName,
          };
        } else {
          const exactAlias = entry.normalizedAliases.find((a) => a === qn);
          const prefixAlias = exactAlias
            ? undefined
            : entry.normalizedAliases.find((a) => a.startsWith(qn));
          const exactTerm =
            exactAlias || prefixAlias ? undefined : entry.normalizedTerms.find((t) => t === qn);
          const partialTerm =
            exactAlias || prefixAlias || exactTerm
              ? undefined
              : entry.normalizedTerms.find((t) => t.includes(qn));
          if (exactAlias) {
            hit = {
              entry,
              score: 200 * entry.matchScore,
              matchedOn: "alias",
              matchedValue: exactAlias,
            };
          } else if (prefixAlias) {
            hit = {
              entry,
              score: 150 * entry.matchScore,
              matchedOn: "alias",
              matchedValue: prefixAlias,
            };
          } else if (exactTerm) {
            hit = {
              entry,
              score: 100 * entry.matchScore,
              matchedOn: "term",
              matchedValue: exactTerm,
            };
          } else if (partialTerm) {
            hit = {
              entry,
              score: 50 * entry.matchScore,
              matchedOn: "term",
              matchedValue: partialTerm,
            };
          }
        }
        if (hit) hits.push(hit);
      }
      hits.sort((a, b) => b.score - a.score);
      return hits.slice(0, limit).map((h) => ({
        id: h.entry.presetId,
        name: h.entry.displayName,
        iconKey: h.entry.icon,
        tags: h.entry.tags,
        matchedOn: h.matchedOn,
        matchedValue: h.matchedValue,
      }));
    };

    const suppressSome = new Set([
      referenceCanonical({ amenity: "restaurant" }),
      referenceCanonical({ amenity: "cafe" }),
      referenceCanonical({ amenity: "parking" }),
      referenceCanonical({ amenity: "ice_cream" }),
      referenceCanonical({ shop: "supermarket" }),
    ]);

    const queries = [
      "",
      "   ",
      "a",
      "c",
      "e",
      "p",
      "x",
      "z",
      "ä",
      "ö",
      "ü",
      "ß",
      "ca",
      "ba",
      "ei",
      "st",
      "sh",
      "zz",
      "äu",
      "üb",
      "ße",
      "cafe",
      "CAFÉ",
      "  Ice Cream  ",
      "coff",
      "coffee",
      "banana",
      "tattoo",
      "rest",
      "hosp",
      "park",
      "supe",
      "phar",
      "bake",
      "Bäckerei",
      "Bücherei",
      "ÖPNV",
      "Straße",
      "Fußball",
      "hote",
      "muse",
      "stat",
      "eisdiele",
      "tanke",
      "apotheke",
      "ice cream",
      "shop",
      "charging",
      "toilet",
      "qzxqzxqzx",
    ];

    for (const lang of ["en", "de", "fr"]) {
      for (const suppress of [noSuppression, suppressSome]) {
        for (const limit of [0, 1, 5, 50]) {
          for (const q of queries) {
            const actual = searchPresets(index, { q, lang, limit, suppressTagSets: suppress });
            const expected = naiveSearch(q, lang, limit, suppress);
            expect(actual, `lang=${lang} limit=${limit} q=${JSON.stringify(q)}`).toEqual(expected);
          }
        }
      }
    }
  });

  it("sees middle replacements and edits to names, aliases and terms", () => {
    const makeEntry = (name: string) => ({
      presetId: name,
      displayName: name,
      normalizedName: name,
      normalizedAliases: ["shop"],
      normalizedTerms: ["store"],
      tags: { shop: name },
      matchScore: 1,
    });
    const entries = ["first", "middle", "last"].map(makeEntry);
    const dynamic = new Map([["en", entries]]);
    const search = (q: string) =>
      searchPresets(dynamic, { q, lang: "en", limit: 3, suppressTagSets: noSuppression });
    expect(search("middle")[0]?.id).toBe("middle");
    const replacement = makeEntry("zoo");
    entries[1] = replacement;
    expect(search("zoo")[0]?.id).toBe("zoo");
    replacement.normalizedName = "airport";
    expect(search("airport")[0]?.id).toBe("zoo");
    replacement.normalizedAliases[0] = "quay";
    expect(search("quay")[0]?.matchedOn).toBe("alias");
    replacement.normalizedTerms.push("xylophone");
    expect(search("xylophone")[0]?.matchedOn).toBe("term");
  });

  it.each([1, 10])("uses current tags after mutating a returned hit with limit %i", (limit) => {
    const entries = ["red", "green", "blue"].map((name) => ({
      presetId: name,
      displayName: name,
      normalizedName: "shop",
      normalizedAliases: [],
      normalizedTerms: [],
      tags: { shop: name },
      matchScore: 1,
    }));
    const dynamic = new Map([["en", entries]]);
    const search = () =>
      searchPresets(dynamic, {
        q: "shop",
        lang: "en",
        limit,
        suppressTagSets: new Set([canonicalTagSet({ shop: "hidden" })]),
      });
    const first = search()[0];
    if (!first) throw new Error("Missing first hit");
    first.tags.shop = "hidden";
    expect(search()[0]?.id).toBe("green");
  });

  it("preserves exact equal-score tie-breaking order and invalidates when a slice is mutated", () => {
    const entries = [
      {
        presetId: "shop/first",
        displayName: "Alpha Bakery",
        normalizedName: "alpha bakery",
        normalizedAliases: ["fresh bread"],
        normalizedTerms: ["pastry", "rolls"],
        tags: { shop: "bakery_1" },
        matchScore: 1,
      },
      {
        presetId: "shop/second",
        displayName: "Beta Bakery",
        normalizedName: "beta bakery",
        normalizedAliases: ["fresh buns"],
        normalizedTerms: ["pastry", "cake"],
        tags: { shop: "bakery_2" },
        matchScore: 1,
      },
      {
        presetId: "shop/third",
        displayName: "Gamma Bakery",
        normalizedName: "gamma bakery",
        normalizedAliases: ["fresh loaf"],
        normalizedTerms: ["pastry", "pie"],
        tags: { shop: "bakery_3" },
        matchScore: 1,
      },
    ];
    const dynamicIndex = new Map([["en", entries]]);

    expect(
      searchPresets(dynamicIndex, {
        q: "bakery",
        lang: "en",
        limit: 10,
        suppressTagSets: noSuppression,
      }).map((r) => r.id),
    ).toEqual(["shop/first", "shop/second", "shop/third"]);

    expect(
      searchPresets(dynamicIndex, {
        q: "fresh",
        lang: "en",
        limit: 10,
        suppressTagSets: noSuppression,
      }).map((r) => [r.id, r.matchedOn, r.matchedValue]),
    ).toEqual([
      ["shop/first", "alias", "fresh bread"],
      ["shop/second", "alias", "fresh buns"],
      ["shop/third", "alias", "fresh loaf"],
    ]);

    expect(
      searchPresets(dynamicIndex, {
        q: "pastry",
        lang: "en",
        limit: -1,
        suppressTagSets: noSuppression,
      }),
    ).toEqual([]);

    entries.push({
      presetId: "shop/fourth",
      displayName: "Delta Bakery",
      normalizedName: "delta bakery",
      normalizedAliases: [],
      normalizedTerms: ["sourdough"],
      tags: { shop: "bakery_4" },
      matchScore: 1,
    });

    expect(
      searchPresets(dynamicIndex, {
        q: "sourdough",
        lang: "en",
        limit: 10,
        suppressTagSets: noSuppression,
      }).map((r) => r.id),
    ).toEqual(["shop/fourth"]);
  });
});
