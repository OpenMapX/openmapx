import { assert, describe, expect, it } from "vitest";
import type { CategoryPlace } from "../types/category";
import {
  applyFacetFilters,
  brandOptions,
  CATEGORY_FACETS,
  detectDominantCategory,
  facetOptions,
  facetsForCategory,
} from "./categoryFacets";

function place(id: string, osmTags?: Record<string, string>): CategoryPlace {
  return { id, name: id, coordinates: [0, 0], osmTags };
}

describe("detectDominantCategory", () => {
  it("takes a bank for a bank although those with an ATM are listed as ATMs too", () => {
    const banks = ["a", "b"].map((id) => ({ ...place(id), category: "bank" }));
    expect(detectDominantCategory([...banks, { ...place("c"), category: "atm" }])).toBe("banks");
  });
});

describe("applyFacetFilters", () => {
  it("returns everything when no facet is selected", () => {
    const results = [place("a", { wheelchair: "no" })];
    expect(applyFacetFilters(results, {})).toBe(results);
  });

  it("toggle facet keeps matching tag values (wheelchair: yes/designated/limited)", () => {
    const results = [
      place("yes", { wheelchair: "yes" }),
      place("designated", { wheelchair: "designated" }),
      place("limited", { wheelchair: "limited" }),
      place("no", { wheelchair: "no" }),
      place("none"),
    ];
    const ids = applyFacetFilters(results, { wheelchairAccessible: ["on"] }).map((p) => p.id);
    expect(ids).toEqual(["yes", "designated", "limited"]);
  });

  it("uses the current toggle values each time a filter is applied", () => {
    const facet = CATEGORY_FACETS.find(({ id }) => id === "wheelchairAccessible");
    assert.isDefined(facet);
    const original = facet.matchValues;
    const yes = place("yes", { wheelchair: "yes" });
    const results = [yes, place("limited", { wheelchair: "limited" })];
    const selection = { wheelchairAccessible: ["on"] };
    expect(applyFacetFilters(results, selection)).toEqual(results);
    try {
      facet.matchValues = ["yes"];
      expect(applyFacetFilters(results, selection)).toEqual([yes]);
    } finally {
      facet.matchValues = original;
    }
  });

  it("keeps places that name their kind of outdoor seating", () => {
    const results = [
      place("yes", { outdoor_seating: "yes" }),
      place("terrace", { outdoor_seating: "terrace" }),
      place("several", { outdoor_seating: "garden;sidewalk" }),
      place("no", { outdoor_seating: "no" }),
      place("unknown", { outdoor_seating: "unknown" }),
    ];
    const ids = applyFacetFilters(results, { outdoorSeating: ["on"] }).map((p) => p.id);
    expect(ids).toEqual(["yes", "terrace", "several"]);
  });

  it("does not take a terminal or a cable for Wi-Fi", () => {
    const results = [
      place("wlan", { internet_access: "wlan" }),
      place("both", { internet_access: "terminal;wlan" }),
      place("terminal", { internet_access: "terminal" }),
      place("wired", { internet_access: "wired" }),
    ];
    const ids = applyFacetFilters(results, { wifi: ["on"] }).map((p) => p.id);
    expect(ids).toEqual(["wlan", "both"]);
  });

  it("ANDs multiple active facets together", () => {
    const results = [
      place("both", { outdoor_seating: "yes", takeaway: "yes" }),
      place("onlyOutdoor", { outdoor_seating: "yes" }),
    ];
    const ids = applyFacetFilters(results, { outdoorSeating: ["on"], takeaway: ["on"] }).map(
      (p) => p.id,
    );
    expect(ids).toEqual(["both"]);
  });

  it("multi facet (cuisine) matches any selected value, honoring ; lists", () => {
    const results = [
      place("italian", { cuisine: "italian" }),
      place("pizzaKebab", { cuisine: "pizza;kebab" }),
      place("sushi", { cuisine: "sushi" }),
    ];
    const ids = applyFacetFilters(results, { cuisine: ["italian", "kebab"] }).map((p) => p.id);
    expect(ids).toEqual(["italian", "pizzaKebab"]);
  });

  it("keeps a place whose brand chip was derived from operator:wikidata, not brand:wikidata", () => {
    const results = [
      place("qpark", { "operator:wikidata": "Q1127798", operator: "Q-Park" }),
      place("other", { "operator:wikidata": "Q9999999", operator: "Someone Else" }),
    ];
    // Mirrors what CategoryFilterBar does: derive the chip from brandOptions,
    // then filter on the qid it reports.
    const [chip] = brandOptions(results);
    assert.isDefined(chip);
    expect(chip.qid).toBe("Q1127798");
    const ids = applyFacetFilters(results, { brand: [chip.qid] }).map((p) => p.id);
    expect(ids).toEqual(["qpark"]);
  });

  it("keeps a place whose brand chip was derived from network:wikidata (EV charging)", () => {
    const results = [
      place("ionity", { "network:wikidata": "Q42717773", operator: "Ionity" }),
      place("other", { "network:wikidata": "Q1", operator: "Other Network" }),
    ];
    const ids = applyFacetFilters(results, { brand: ["Q42717773"] }).map((p) => p.id);
    expect(ids).toEqual(["ionity"]);
  });

  it("handles semicolon-separated brand QIDs, missing tags and whitespace gracefully", () => {
    const results = [
      place("multiBrand", { "operator:wikidata": " Q1 ; Q42717773 " }),
      place("blank", { wheelchair: "  ;  ", cuisine: " ; unknown ; " }),
      place("noTags"),
    ];
    expect(applyFacetFilters(results, { brand: ["Q42717773"] }).map((p) => p.id)).toEqual([
      "multiBrand",
    ]);
    expect(applyFacetFilters(results, { wheelchairAccessible: ["on"] })).toEqual([]);
    expect(applyFacetFilters(results, { cuisine: ["italian"] })).toEqual([]);
  });
});

describe("facetsForCategory", () => {
  it("offers food facets for restaurants but not for pharmacies", () => {
    const restaurant = facetsForCategory("restaurants").map((f) => f.id);
    expect(restaurant).toContain("wheelchairAccessible");
    expect(restaurant).toContain("cuisine");
    expect(restaurant).toContain("outdoorSeating");

    const pharmacy = facetsForCategory("pharmacies").map((f) => f.id);
    expect(pharmacy).toContain("wheelchairAccessible");
    expect(pharmacy).not.toContain("cuisine");
    expect(pharmacy).not.toContain("outdoorSeating");
  });

  it("returns nothing for an unknown/empty category", () => {
    expect(facetsForCategory(null)).toEqual([]);
  });
});

const facet = (id: string) => {
  const found = CATEGORY_FACETS.find((candidate) => candidate.id === id);
  assert.isDefined(found);
  return found;
};

describe("facetOptions", () => {
  it("collects distinct, sorted cuisine values across results", () => {
    const results = [
      place("a", { cuisine: "italian;pizza" }),
      place("b", { cuisine: "italian" }),
      place("c", { cuisine: "burger" }),
      place("d"),
    ];
    expect(facetOptions(facet("cuisine"), results)).toEqual(["burger", "italian", "pizza"]);
  });

  it("offers and filters two tags for one cuisine as one", () => {
    const results = [
      place("a", { cuisine: "noodle" }),
      place("b", { cuisine: "noodles;soup" }),
      place("c", { cuisine: "soup" }),
    ];
    expect(facetOptions(facet("cuisine"), results)).toEqual(["noodle", "soup"]);
    expect(applyFacetFilters(results, { cuisine: ["noodle"] }).map((p) => p.id)).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("speciality and sport facets", () => {
  it("offers what doctors treat and which sports gyms have", () => {
    for (const category of ["doctors", "dentists", "hospitals"])
      expect(facetsForCategory(category).map((f) => f.id)).toContain("speciality");
    expect(facetsForCategory("gyms").map((f) => f.id)).toContain("sport");
    expect(facetsForCategory("restaurants").map((f) => f.id)).not.toContain("speciality");
  });

  it("finds a doctor by any of their specialities, under one name for two tags", () => {
    const results = [
      place("a", { "healthcare:speciality": "internal;cardiology" }),
      place("b", { "healthcare:speciality": "otorhinolaryngology" }),
      place("c", { "healthcare:speciality": "otolaryngology" }),
      place("d"),
    ];
    expect(facetOptions(facet("speciality"), results)).toEqual([
      "cardiology",
      "internal",
      "otolaryngology",
    ]);
    const ids = (selected: string) =>
      applyFacetFilters(results, { speciality: [selected] }).map((p) => p.id);
    expect(ids("cardiology")).toEqual(["a"]);
    expect(ids("otolaryngology")).toEqual(["b", "c"]);
  });

  it("offers one choice however a sport is written, and none for a placeholder", () => {
    const results = [
      place("a", { sport: "Soccer" }),
      place("b", { sport: "soccer; exercise" }),
      place("c", { sport: "unknown" }),
      place("d", { sport: "yes" }),
    ];
    expect(facetOptions(facet("sport"), results)).toEqual(["fitness", "soccer"]);
    expect(applyFacetFilters(results, { sport: ["soccer"] }).map((p) => p.id)).toEqual(["a", "b"]);
  });
});

describe("brandOptions", () => {
  it("counts a place tagged only with brand:wikidata", () => {
    const results = [
      place("a", { "brand:wikidata": "Q37158", brand: "Starbucks" }),
      place("b", { "brand:wikidata": "Q37158", brand: "Starbucks" }),
    ];
    expect(brandOptions(results)).toEqual([{ qid: "Q37158", name: "Starbucks", count: 2 }]);
  });

  it("counts a place tagged only with network:wikidata (e.g. an EV charging network)", () => {
    const results = [place("a", { "network:wikidata": "Q42717773", operator: "Ionity" })];
    expect(brandOptions(results)).toEqual([{ qid: "Q42717773", name: "Ionity", count: 1 }]);
  });

  it("counts a place tagged only with operator:wikidata", () => {
    const results = [place("a", { "operator:wikidata": "Q1127798", operator: "Q-Park" })];
    expect(brandOptions(results)).toEqual([{ qid: "Q1127798", name: "Q-Park", count: 1 }]);
  });

  it("prefers brand:wikidata over network:wikidata and operator:wikidata", () => {
    const results = [
      place("a", {
        "brand:wikidata": "Q37158",
        "network:wikidata": "Q42717773",
        "operator:wikidata": "Q1127798",
      }),
    ];
    expect(brandOptions(results)).toEqual([{ qid: "Q37158", name: "Q37158", count: 1 }]);
  });

  it("falls back from brand to operator, then the bare QID, for the display name", () => {
    expect(
      brandOptions([place("a", { "network:wikidata": "Q42717773", operator: "Ionity" })]),
    ).toEqual([{ qid: "Q42717773", name: "Ionity", count: 1 }]);
    expect(brandOptions([place("b", { "network:wikidata": "Q42717773" })])).toEqual([
      { qid: "Q42717773", name: "Q42717773", count: 1 },
    ]);
  });

  it("ignores a malformed QID", () => {
    expect(brandOptions([place("a", { "brand:wikidata": "not-a-qid" })])).toEqual([]);
  });

  it("returns nothing when no result carries a brand identity", () => {
    expect(brandOptions([place("a", { amenity: "fuel" }), place("b")])).toEqual([]);
  });
});
