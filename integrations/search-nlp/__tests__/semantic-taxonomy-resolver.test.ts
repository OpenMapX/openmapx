import { normalizeSearchTerm, type SearchIntent } from "@openmapx/core";
import { nth } from "@openmapx/integration-framework/testing";
import { buildSemanticCategoryCatalog, type SemanticCategoryDocument } from "@openmapx/presets";
import { describe, expect, it, vi } from "vitest";
import type { SemanticCategoryIndex } from "../semantic-category-index.js";
import {
  createSemanticTaxonomyResolver,
  looksLikeAddressOrCodeIntent,
  looksLikeGermanProperName,
  planSemanticResolution,
} from "../semantic-taxonomy-resolver.js";
import {
  type SemanticCalibration,
  SemanticEmbeddingError,
  type SemanticScoreResult,
} from "../semantic-taxonomy-types.js";

const catalog: SemanticCategoryDocument[] = [
  {
    categoryId: "libraries",
    labels: { en: "Libraries", de: "Bibliotheken" },
    document:
      "Place category: Libraries. German label: Bibliotheken. English terms: library. German terms: bibliothek.",
    filter: { selectors: [{ tags: [{ key: "amenity", op: "=", value: "library" }] }] },
  },
  {
    categoryId: "pharmacies",
    labels: { en: "Pharmacies", de: "Apotheken" },
    document:
      "Place category: Pharmacies. German label: Apotheken. English terms: pharmacy. German terms: apotheke.",
    filter: { selectors: [{ tags: [{ key: "amenity", op: "=", value: "pharmacy" }] }] },
  },
];

const calibration: SemanticCalibration = {
  version: 1,
  model: "qwen3-embedding:0.6b",
  modelDigest: "sha256:test",
  dimensions: 256,
  embeddingSchemaVersion: 1,
  resolutionPolicyVersion: 1,
  behaviorChecksum: "a".repeat(64),
  catalogChecksum: "b".repeat(64),
  minimumScore: 0.7,
  minimumMargin: 0.1,
  activationConfidence: 0.55,
};

const libraryScore: SemanticScoreResult = {
  top: { categoryId: "libraries", score: 0.9 },
  second: { categoryId: "pharmacies", score: 0.4 },
  margin: 0.5,
};

function intent(
  selectors: SearchIntent["filter"]["selectors"] = [],
  confidence = 0.2,
): SearchIntent {
  return {
    filter: {
      selectors,
      require: [{ key: "wheelchair", op: "=", value: "yes" }],
      exclude: [{ key: "brand", op: "exists" }],
      elementTypes: ["node"],
    },
    spatial_constraint: { type: "current_view" },
    time_constraint: { type: "open_now" },
    sort_by: "distance",
    unmapped_attributes: ["quiet"],
    confidence,
    explanation: "original",
  };
}

describe("semantic taxonomy policy", () => {
  it.each([
    "",
    "12345",
    "https://example.com/cafe",
    "FRA",
    "52062 Aachen",
    "Friedrichstraße 43",
    "50.7753, 6.0839",
    "9F28+4V Aachen",
    "A1 exit 12",
    "Starbucks",
    "Hotel Adlon",
    "Cafe Central",
  ])("guards %s before scoring", (query) => {
    expect(
      planSemanticResolution({ query, intent: intent(), calibration, catalog, shadow: false }).kind,
    ).toBe("decided");
  });

  it.each(["24 hour pharmacy", "24h Apotheke", "restaurant for 2", "wheelchair parking level 2"])(
    "does not confuse numeric modifiers with addresses: %s",
    (query) => {
      expect(looksLikeAddressOrCodeIntent(query)).toBe(false);
      expect(
        planSemanticResolution({
          query,
          lang: query.includes("Apotheke") ? "de" : "en",
          intent: intent(),
          calibration,
          catalog,
          shadow: false,
        }),
      ).toEqual({ kind: "needs-score" });
    },
  );

  it("preserves plausible parser output outside shadow mode", () => {
    const original = intent([{ tags: [{ key: "amenity", op: "=", value: "pharmacy" }] }], 0.6);
    const result = planSemanticResolution({
      query: "medicine nearby",
      intent: original,
      calibration,
      catalog,
      score: libraryScore,
      shadow: false,
    });
    expect(result).toMatchObject({ kind: "decided", intent: original, applied: false });
  });

  it("adds selectors immutably while preserving every other constraint", () => {
    const original = intent();
    const result = planSemanticResolution({
      query: "somewhere quiet to study",
      lang: "de-DE",
      intent: original,
      calibration,
      catalog,
      score: libraryScore,
      shadow: false,
    });
    expect(result.kind).toBe("decided");
    if (result.kind !== "decided") return;
    expect(result.applied).toBe(true);
    expect(result.intent).not.toBe(original);
    expect(original.filter.selectors).toEqual([]);
    expect(result.intent.filter.selectors).toEqual(nth(catalog, 0).filter.selectors);
    expect(result.intent.filter.require).toBe(original.filter.require);
    expect(result.intent.filter.exclude).toBe(original.filter.exclude);
    expect(result.intent.filter.elementTypes).toBe(original.filter.elementTypes);
    expect(result.intent.spatial_constraint).toBe(original.spatial_constraint);
    expect(result.intent.time_constraint).toBe(original.time_constraint);
    expect(result.intent.unmapped_attributes).toBe(original.unmapped_attributes);
    expect(result.intent.explanation).toBe("Suche nach Bibliotheken");
    expect(result.intent.confidence).toBe(0.55);
  });

  it("corroborates identical low-confidence selectors and rejects conflicts", () => {
    const matching = intent(nth(catalog, 0).filter.selectors, 0.2);
    const corroborated = planSemanticResolution({
      query: "quiet place for study",
      intent: matching,
      calibration,
      catalog,
      score: libraryScore,
      shadow: false,
    });
    expect(corroborated).toMatchObject({ kind: "decided", applied: true });
    const conflict = intent(nth(catalog, 1).filter.selectors, 0.2);
    const rejected = planSemanticResolution({
      query: "quiet place for study",
      intent: conflict,
      calibration,
      catalog,
      score: libraryScore,
      shadow: false,
    });
    expect(rejected).toMatchObject({
      kind: "decided",
      applied: false,
      intent: conflict,
      outcome: { status: "abstained", reason: "selector-conflict" },
    });
  });

  it("applies score and margin thresholds independently", () => {
    expect(
      planSemanticResolution({
        query: "quiet study room",
        intent: intent(),
        calibration,
        catalog,
        score: { ...libraryScore, top: { ...libraryScore.top, score: 0.6 } },
        shadow: false,
      }),
    ).toMatchObject({ outcome: { reason: "below-score" } });
    expect(
      planSemanticResolution({
        query: "quiet study room",
        intent: intent(),
        calibration,
        catalog,
        score: { ...libraryScore, margin: 0.05 },
        shadow: false,
      }),
    ).toMatchObject({ outcome: { reason: "below-margin" } });
  });

  it("maps typed index failures to unavailable without throwing", async () => {
    const index = {
      score: vi.fn().mockRejectedValue(new SemanticEmbeddingError("timeout", "late")),
    } as unknown as SemanticCategoryIndex;
    const resolver = createSemanticTaxonomyResolver({ index, calibration, catalog });
    await expect(
      resolver.resolve({
        query: "somewhere quiet to study",
        intent: intent(),
        signal: new AbortController().signal,
        shadow: false,
      }),
    ).resolves.toMatchObject({ outcome: { status: "unavailable", reason: "timeout" } });
  });
});

describe("looksLikeGermanProperName caching and parity", () => {
  const cues = [
    "wo",
    "suche",
    "suchen",
    "finde",
    "finden",
    "brauche",
    "brauchen",
    "möchte",
    "irgendwo",
    "in der nähe",
    "zum",
    "zur",
  ];
  const modifiers = new Set([
    "nah",
    "nahe",
    "näher",
    "nächste",
    "nächster",
    "ruhig",
    "ruhige",
    "günstig",
    "günstige",
    "geöffnet",
    "barrierefrei",
    "barrierefreie",
    "gut",
    "gute",
    "beste",
    "besten",
  ]);

  function naiveLooksLikeGermanProperName(
    query: string,
    cat: readonly SemanticCategoryDocument[],
  ): boolean {
    const trimmed = query.trim();
    const tokens = trimmed
      .split(/\s+/)
      .map((token) => token.replace(/^\p{P}+|\p{P}+$/gu, ""))
      .filter(Boolean);
    if (tokens.length < 2) return false;
    const normalized = normalizeSearchTerm(trimmed);
    if (cues.some((cue) => normalized.includes(normalizeSearchTerm(cue)))) return false;
    const covered = new Set<string>();
    for (const category of cat) {
      const phrases = [category.labels.de, ...category.document.split(/[,.\n:]+/)];
      for (const phrase of phrases) {
        for (const token of normalizeSearchTerm(phrase).split(" ")) covered.add(token);
      }
    }
    return tokens.some((token) => {
      if (!/^\p{Lu}/u.test(token)) return false;
      const normalizedToken = normalizeSearchTerm(token);
      return !covered.has(normalizedToken) && !modifiers.has(normalizedToken);
    });
  }

  it("matches naive oracle across frozen production catalog on repeated calls", () => {
    const fullCatalog = buildSemanticCategoryCatalog();
    const queries = [
      "Apotheke",
      "24h Apotheke",
      "Cafe Central",
      "Hotel Adlon",
      "gute Bäckerei",
      "ruhige Bibliothek",
      "wo finde ich ein Café",
      "in der Nähe Bäckerei",
      "Restaurant Bella Italia",
      "nächster Supermarkt",
      "geöffnet Krankenhaus",
      "Krankenhaus Nord",
      "barrierefrei Parkplatz",
      "(Apotheke) (Bibliothek)",
      "zum Bahnhof",
      "lowercase only query",
    ];
    for (let round = 0; round < 3; round++) {
      for (const query of queries) {
        expect(looksLikeGermanProperName(query, fullCatalog)).toBe(
          naiveLooksLikeGermanProperName(query, fullCatalog),
        );
      }
    }
  });

  it("invalidates cached tokens when a mutable catalog is edited in place", () => {
    const mutable: SemanticCategoryDocument[] = [
      {
        categoryId: "libraries",
        labels: { en: "Libraries", de: "Bibliotheken" },
        document: "German terms: bibliothek.",
        filter: { selectors: [] },
      },
    ];
    expect(looksLikeGermanProperName("gute Bäckerei", mutable)).toBe(true);

    // Push a new category covering Bäckerei
    mutable.push({
      categoryId: "bakeries",
      labels: { en: "Bakeries", de: "Bäckereien" },
      document: "German terms: bäckerei.",
      filter: { selectors: [] },
    });
    expect(looksLikeGermanProperName("gute Bäckerei", mutable)).toBe(false);

    // Mutate document in place
    const second = nth(mutable, 1);
    mutable[1] = { ...second, document: "German terms: brot." };
    expect(looksLikeGermanProperName("gute Bäckerei", mutable)).toBe(true);

    // Mutate labels.de in place on existing object
    (nth(mutable, 1).labels as { de: string }).de = "Bäckerei";
    expect(looksLikeGermanProperName("gute Bäckerei", mutable)).toBe(false);

    // Pop entry
    mutable.pop();
    expect(looksLikeGermanProperName("gute Bäckerei", mutable)).toBe(true);
  });

  it("does not take the immutable shortcut for a frozen category with a labels getter", () => {
    let currentLabels = Object.freeze({ en: "Libraries", de: "Bibliotheken" });
    const dynamicCategory: SemanticCategoryDocument = Object.freeze(
      Object.defineProperties(
        {
          categoryId: "dynamic",
          document: "German terms: bibliothek.",
          filter: Object.freeze({ selectors: Object.freeze([]) }),
        },
        {
          labels: {
            enumerable: true,
            configurable: false,
            get: () => currentLabels,
          },
        },
      ) as SemanticCategoryDocument,
    );
    const frozenWithGetter = Object.freeze([dynamicCategory]);

    expect(looksLikeGermanProperName("gute Bäckerei", frozenWithGetter)).toBe(true);
    currentLabels = Object.freeze({ en: "Bakeries", de: "Bäckerei" });
    expect(looksLikeGermanProperName("gute Bäckerei", frozenWithGetter)).toBe(false);

    let activeCategory = Object.freeze({
      categoryId: "initial",
      labels: Object.freeze({ en: "Libraries", de: "Bibliotheken" }),
      document: "German terms: bibliothek.",
      filter: Object.freeze({ selectors: Object.freeze([]) }),
    }) as SemanticCategoryDocument;
    const arrayWithIndexGetter: SemanticCategoryDocument[] = [];
    Object.defineProperty(arrayWithIndexGetter, 0, {
      enumerable: true,
      configurable: false,
      get: () => activeCategory,
    });
    Object.freeze(arrayWithIndexGetter);

    expect(looksLikeGermanProperName("gute Bäckerei", arrayWithIndexGetter)).toBe(true);
    activeCategory = Object.freeze({
      categoryId: "updated",
      labels: Object.freeze({ en: "Bakeries", de: "Bäckerei" }),
      document: "German terms: bäckerei.",
      filter: Object.freeze({ selectors: Object.freeze([]) }),
    }) as SemanticCategoryDocument;
    expect(looksLikeGermanProperName("gute Bäckerei", arrayWithIndexGetter)).toBe(false);
  });
});
