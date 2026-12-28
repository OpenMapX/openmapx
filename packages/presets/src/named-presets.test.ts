import { describe, expect, it } from "vitest";
import { cuisineNamed, presetNamed } from "./named-presets";

describe("presetNamed", () => {
  it.each([
    ["playground", "leisure/playground"],
    ["playgrounds", "leisure/playground"],
    ["spielplatz", "leisure/playground"],
    // "Spielplätze", as `normalizeSearchTerm` writes it.
    ["spielplatze", "leisure/playground"],
    ["breweries", "craft/brewery"],
    ["butcher", "shop/butcher"],
    ["shoe store", "shop/shoes"],
    ["shoe shop", "shop/shoes"],
    // One of the names in "Rathaus, Gemeindeamt".
    ["rathaus", "amenity/townhall"],
    ["eisdielen", "amenity/ice_cream"],
    ["baumarkte", "shop/doityourself"],
    // A dish, and no plural of "Burg".
    ["burger", "amenity/fast_food/burger"],
    ["chinesisch", "amenity/fast_food/chinese"],
  ])("finds the preset %j names", (phrase, presetId) => {
    expect(presetNamed(phrase)).toBe(presetId);
  });

  it.each([
    "",
    // Search terms of the schema, but not what the places are called.
    "book",
    "machine",
    "barn",
    "playground equipment",
    // Things on the map that nobody goes to.
    "room",
    "motorway",
    "fence",
  ])("finds none for %j", (phrase) => {
    expect(presetNamed(phrase)).toBeUndefined();
  });
});

describe("cuisineNamed", () => {
  it.each([
    ["italian", "italian"],
    ["italienische", "italian"],
    ["italienisches", "italian"],
    ["pizza", "pizza"],
    ["sushi", "sushi"],
    ["burgers", "burger"],
    ["doner", "kebab"],
  ])("finds the cuisine %j names", (word, cuisine) => {
    expect(cuisineNamed(word)).toBe(cuisine);
  });

  it("finds none for other words", () => {
    expect(cuisineNamed("cheap")).toBeUndefined();
  });
});
