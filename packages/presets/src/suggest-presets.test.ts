import { describe, expect, it } from "vitest";
import { suggestPresets } from "./index";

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
  ])("puts the kind of place %s names first (%s)", (query, lang, id) => {
    expect(suggestPresets(query, lang, 5)[0]?.id).toBe(id);
  });

  it("gives an everyday word as the name that matched", () => {
    expect(suggestPresets("eisdiele", "de", 1)).toEqual([
      expect.objectContaining({ matchedOn: "alias", matchedValue: "eisdiele" }),
    ]);
  });

  it("leaves out what a category of the app stands for", () => {
    expect(suggestPresets("coffee shop", "en", 5).map(({ id }) => id)).not.toContain("shop/coffee");
    expect(suggestPresets("Apotheke", "de", 5).map(({ id }) => id)).not.toContain(
      "amenity/pharmacy",
    );
  });
});
