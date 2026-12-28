import { describe, expect, it } from "vitest";
import { getPresetById, suggestPresets } from "./index";

describe("suggestPresets", () => {
  it.each([
    // Also a word of "Mountain Hostel", which mountain huts go by.
    ["Hostel", "en", "tourism/hostel"],
    ["Studio", "en", "amenity/studio"],
    // The schema calls it "Eisgeschäft".
    ["Eisdiele", "de", "amenity/ice_cream"],
    ["theatre", "en", "amenity/theatre"],
    ["Psychologin", "de", "healthcare/psychotherapist"],
    ["Spielplätze", "en", "leisure/playground"],
    ["burgers", "en", "amenity/fast_food/burger"],
    ["Döner", "de", "amenity/fast_food/kebab"],
    ["Italiener", "de", "amenity/restaurant/italian"],
  ])("puts the kind of place %s names first (%s)", (query, lang, id) => {
    expect(suggestPresets(query, lang, 5)[0]?.id).toBe(id);
  });

  it("gives an everyday word as the name that matched", () => {
    expect(suggestPresets("eisdiele", "de", 1)).toEqual([
      expect.objectContaining({ matchedOn: "alias", matchedValue: "eisdiele" }),
    ]);
  });

  it.each([
    ["pizza", "en", "Pizza"],
    ["chinesisch", "de", "Chinesisch"],
  ])("offers %s wherever it is served (%s)", (query, lang, name) => {
    const [dish] = suggestPresets(query, lang, 5);
    expect(dish?.name).toBe(name);
    expect(Object.keys(dish?.tags ?? {})).toEqual(["cuisine"]);
    expect(getPresetById(dish?.id ?? "")?.tags).toEqual(dish?.tags);
  });

  it("still finds the restaurants of a cuisine alone", () => {
    const [restaurant] = suggestPresets("pizza restaurant", "en", 5);
    expect(restaurant?.tags).toEqual({ amenity: "restaurant", cuisine: "pizza" });
  });

  it("leaves out what a category of the app stands for", () => {
    expect(suggestPresets("coffee shop", "en", 5).map(({ id }) => id)).not.toContain("shop/coffee");
    expect(suggestPresets("Apotheke", "de", 5).map(({ id }) => id)).not.toContain(
      "amenity/pharmacy",
    );
  });
});
