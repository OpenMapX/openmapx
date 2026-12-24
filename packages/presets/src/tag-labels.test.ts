import { describe, expect, it } from "vitest";
import { getCategoryLabel, getTagLabel } from "./tag-labels";

describe("getTagLabel", () => {
  it.each([
    ["tourism", "attraction", "Tourist Attraction", "Sehenswürdigkeit"],
    ["shop", "convenience", "Convenience Store", "Minimarkt"],
    // Names the schema words for map editors.
    ["railway", "halt", "Train Station", "Bahnhof"],
    ["highway", "bus_stop", "Bus Stop", "Bushaltestelle"],
    ["amenity", "hospital", "Hospital", "Krankenhaus"],
    ["amenity", "school", "School", "Schule"],
    ["leisure", "sports_centre", "Sports Center", "Sportzentrum"],
    ["amenity", "bank", "Bank", "Bank"],
  ])("names %s=%s for visitors in both languages", (key, value, en, de) => {
    expect(getTagLabel(key, value)).toBe(en);
    expect(getTagLabel(key, value, "de")).toBe(de);
  });

  it("falls back to English and then to the tag itself", () => {
    expect(getTagLabel("tourism", "attraction", "../en")).toBe("Tourist Attraction");
    expect(getTagLabel("amenity", "no_such_value", "de")).toBe("No Such Value");
    expect(getTagLabel("no_such_key", "yes", "de")).toBe("No Such Key");
    expect(getTagLabel("shop", "crêpe_stand", "de")).toBe("Crêpe Stand");
  });
});

describe("getCategoryLabel", () => {
  it("names the exact tag a category comes from", () => {
    expect(getCategoryLabel("fast_food", { amenity: "fast_food" }, "de")).toBe("Schnellimbiss");
    // The same value is something else as an amenity.
    expect(getCategoryLabel("kitchen", { shop: "kitchen" }, "de")).toBe("Küchenfachmarkt");
    expect(getCategoryLabel("yes", { building: "yes", wheelchair: "yes" }, "de")).toBe("Gebäude");
  });

  it("takes the main tag of our own categories", () => {
    expect(getCategoryLabel("supermarkets", undefined, "de")).toBe("Supermarkt");
    expect(getCategoryLabel("restaurants", { brand: "Acme" }, "de")).toBe("Restaurant");
  });

  it("does not guess at anything else", () => {
    expect(getCategoryLabel("kitchen", { brand: "Acme" }, "de")).toBeUndefined();
    expect(getCategoryLabel("coffee_shop_chain", undefined, "de")).toBeUndefined();
  });
});
