import { describe, expect, it } from "vitest";
import {
  deriveImportance,
  extractTerms,
  generateAcronym,
  isSearchableFeature,
  normalizeSearchTerm,
} from "../../src/jobs/search-index/terms.js";

describe("search index term policy", () => {
  it("normalizes terms exactly like consumer search", () => {
    expect(normalizeSearchTerm("  MÜNCHEN—Hbf  ")).toBe("munchen hbf");
    expect(normalizeSearchTerm("A.B.C.")).toBe("a b c");
  });
  it("generates approved institutional acronyms with English and German stopwords", () => {
    expect(
      generateAcronym("University of North Carolina at Charlotte", { amenity: "university" }),
    ).toBe("UNCC");
    expect(generateAcronym("Museum of Modern Art", { tourism: "museum" })).toBe("MOMA");
    expect(generateAcronym("Museum für Kunst und Gewerbe", { tourism: "museum" })).toBe("MKG");
  });

  it("does not generate acronyms for generic businesses or invalid lengths", () => {
    expect(generateAcronym("Joe's Coffee Shop", { amenity: "cafe" })).toBeNull();
    expect(generateAcronym("University", { amenity: "university" })).toBeNull();
    expect(
      generateAcronym("Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India", {
        amenity: "university",
      }),
    ).toBeNull();
  });

  it("extracts only approved aliases and code namespaces", () => {
    const terms = extractTerms({
      name: "Example Institute",
      short_name: "EX; EI ; EX",
      alt_name: "Example Academy",
      old_name: "Former Example",
      "ref:IFOPT": "de:123",
      "ref:utility": "secret-7",
      amenity: "university",
    });
    expect(terms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "explicit_alias", displayValue: "EX" }),
        expect.objectContaining({ kind: "authoritative_code", namespace: "ref:IFOPT" }),
      ]),
    );
    expect(terms.filter((term) => term.displayValue === "EX")).toHaveLength(1);
    expect(terms.some((term) => term.namespace === "ref:utility")).toBe(false);
    expect(terms.some((term) => term.displayValue === "Former Example")).toBe(false);
  });

  it("allows generic ref only for selected place and transport features", () => {
    expect(extractTerms({ name: "Berlin", place: "city", ref: "BE" })).toContainEqual(
      expect.objectContaining({ kind: "explicit_reference", namespace: "ref" }),
    );
    expect(extractTerms({ name: "Cafe", amenity: "cafe", ref: "table-4" })).not.toContainEqual(
      expect.objectContaining({ namespace: "ref" }),
    );
  });

  it("applies the closed feature allowlist", () => {
    expect(isSearchableFeature({ name: "Berlin", place: "city" })).toBe(true);
    expect(isSearchableFeature({ name: "Airport", aeroway: "aerodrome" })).toBe(true);
    expect(isSearchableFeature({ name: "House", building: "yes" })).toBe(false);
    expect(isSearchableFeature({ name: "Road", highway: "primary" })).toBe(false);
    expect(isSearchableFeature({ name: "Unknown", "ref:iata": "XYZ" })).toBe(true);
  });

  it("derives bounded importance values", () => {
    expect(deriveImportance({ place: "city" })).toBe(0.9);
    expect(deriveImportance({ amenity: "university" })).toBe(0.7);
    expect(deriveImportance({ amenity: "cafe" })).toBe(0.5);
    expect(deriveImportance({ place: "city", wikidata: "Q64" })).toBe(1);
  });

  it("matches the Unicode NFKD reference across ASCII, punctuation, diacritics, and surrogates", () => {
    const referenceNormalize = (value: string): string =>
      value
        .normalize("NFKD")
        .replace(/\p{Mark}/gu, "")
        .toLocaleLowerCase("und")
        .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
        .trim();

    const samples: string[] = [
      "",
      " ",
      "   ",
      "\t\r\n",
      "abc",
      "a b",
      "a  b",
      " a b ",
      "a b ",
      " a b",
      "aB",
      "a B",
      "A.B.C.",
      "Foo_Bar-Baz/123",
      "0123456789",
      "HELLO WORLD 42",
      "  leading  and   trailing  ",
      "Berlin-Brandenburg (BER)",
      "Muenchen",
      "München",
      "Straße",
      "STRASSE",
      "Café naïve résumé",
      "İstanbul İZMİR",
      "喫茶店 123",
      "Rocket 🚀 Station",
      "NBSP\u00a0Space",
      "null\0byte",
    ];
    for (let code = 0; code < 128; code++) {
      const ch = String.fromCharCode(code);
      samples.push(ch, `a${ch}b`, `${ch}A${ch}`);
    }
    let mismatches = 0;
    for (const sample of samples) {
      if (normalizeSearchTerm(sample) !== referenceNormalize(sample)) mismatches++;
    }
    expect(mismatches).toBe(0);
  });

  it("matches the acronym and term extraction reference on collisions and edge cases", () => {
    const stopwords = new Set([
      "a",
      "an",
      "and",
      "at",
      "for",
      "in",
      "of",
      "on",
      "the",
      "to",
      "am",
      "auf",
      "bei",
      "das",
      "der",
      "die",
      "für",
      "fur",
      "im",
      "und",
      "vom",
      "von",
      "zu",
      "zum",
      "zur",
    ]);
    const referenceAcronym = (name: string, preserveEnglishOf: boolean): string | null => {
      const words = name
        .normalize("NFKD")
        .replace(/\p{Mark}/gu, "")
        .match(/[\p{Letter}\p{Number}]+/gu)
        ?.filter((word) => {
          const normalized = word.toLocaleLowerCase("und");
          return !stopwords.has(normalized) || (preserveEnglishOf && normalized === "of");
        });
      if (!words || words.length < 2) return null;
      const acronym = words
        .map((word) => Array.from(word)[0])
        .join("")
        .toLocaleUpperCase("und");
      return /^[\p{Letter}\p{Number}]{2,8}$/u.test(acronym) ? acronym : null;
    };

    const names = [
      "University of North Carolina at Charlotte",
      "Museum of Modern Art",
      "Museum für Kunst und Gewerbe",
      "Museum fur Kunst und Gewerbe",
      "Alpha Beta",
      "A B C D E F G H",
      "Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India",
      "Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Über",
      "The of and in",
      "St. Mary's Hospital 2",
      "Universität der Künste Berlin",
      "ÉCOLE NATIONALE SUPÉRIEURE",
      "🚀 Space Agency",
      "One",
      "",
    ];
    for (const name of names) {
      expect(generateAcronym(name, { amenity: "university" })).toBe(referenceAcronym(name, false));
      expect(generateAcronym(name, { tourism: "museum" })).toBe(referenceAcronym(name, true));
    }

    // Acronym colliding with explicit alias or code is omitted, but ref does not block it.
    const withShortCollision = extractTerms({
      name: "Berlin Brandenburg Airport",
      aeroway: "aerodrome",
      short_name: "bba",
    });
    expect(withShortCollision.some((t) => t.kind === "generated_acronym")).toBe(false);

    const withRefOnly = extractTerms({
      name: "Berlin Brandenburg Airport",
      aeroway: "aerodrome",
      ref: "BBA",
    });
    expect(
      withRefOnly.some((t) => t.kind === "generated_acronym" && t.displayValue === "BBA"),
    ).toBe(true);

    const withSemicolonNameCollision = extractTerms({
      name: "Alpha Beta; ABA",
      amenity: "university",
    });
    expect(withSemicolonNameCollision.some((t) => t.kind === "generated_acronym")).toBe(false);

    // Semicolon-only or NBSP-only allowlisted terms do not make a feature searchable.
    expect(isSearchableFeature({ name: "House", building: "yes", short_name: " ; ; " })).toBe(
      false,
    );
    expect(isSearchableFeature({ name: "House", building: "yes", short_name: ";\u00a0;" })).toBe(
      false,
    );
    expect(isSearchableFeature({ name: "\u00a0", place: "city" })).toBe(false);
    expect(isSearchableFeature({ name: "House", building: "yes", short_name: ";\0;" })).toBe(true);
  });
});
