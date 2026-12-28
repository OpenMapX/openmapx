import { describe, expect, it } from "vitest";
import { getCategoryLabel, getExactTagLabel, getTagLabel } from "./tag-labels";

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
    ["amenity", "parking", "Parking", "Parkplatz"],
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

describe("getExactTagLabel", () => {
  it.each([
    [{ leisure: "pitch", sport: "table_tennis" }, "Tischtennisplatte"],
    [{ amenity: "vending_machine", vending: "cigarettes" }, "Zigarettenautomat"],
    [{ tourism: "information", information: "guidepost" }, "Wegweiser"],
    [{ amenity: "parking", parking: "underground" }, "Tiefgarage"],
    [{ amenity: "place_of_worship", religion: "muslim" }, "Moschee"],
    [{ amenity: "place_of_worship", religion: "hindu" }, "Hindutempel"],
    [{ amenity: "recycling", recycling_type: "centre" }, "Wertstoffhof"],
    [{ amenity: "recycling", recycling_type: "container" }, "Recyclingcontainer"],
    // Nothing more exact is known, or it would be wrong.
    [{ leisure: "pitch" }, "Sportplatz"],
    [{ amenity: "recycling" }, "Recycling"],
    [{ leisure: "pitch", sport: "soccer;basketball" }, "Sportplatz"],
    [{ amenity: "restaurant", sport: "swimming" }, "Restaurant"],
    [{ amenity: "place_of_worship", religion: "bahai" }, "Andachtsstätte"],
    [
      {
        amenity: "social_facility",
        social_facility: "group_home",
        "social_facility:for": "refugee",
      },
      "Sozialeinrichtung",
    ],
  ])("names %o", (osmTags, label) => {
    const [key = "", value = ""] = Object.entries(osmTags)[0] ?? [];
    expect(getExactTagLabel(key, value, osmTags, "de")).toBe(label);
  });
});

describe("getCategoryLabel", () => {
  it("names the exact tag a category comes from", () => {
    expect(getCategoryLabel("fast_food", { amenity: "fast_food" }, "de")).toBe("Schnellimbiss");
    // The same value is something else as an amenity.
    expect(getCategoryLabel("kitchen", { shop: "kitchen" }, "de")).toBe("Küchenfachmarkt");
    expect(getCategoryLabel("yes", { building: "yes", wheelchair: "yes" }, "de")).toBe("Gebäude");
    expect(getCategoryLabel("parking", { amenity: "parking", parking: "underground" }, "de")).toBe(
      "Tiefgarage",
    );
  });

  it("takes the main tag of our own categories", () => {
    expect(getCategoryLabel("supermarkets", undefined, "de")).toBe("Supermarkt");
    expect(getCategoryLabel("mosques", undefined, "en")).toBe("Mosque");
    expect(getCategoryLabel("recycling", undefined, "de")).toBe("Wertstoffhof");
    expect(getCategoryLabel("restaurants", { brand: "Acme" }, "de")).toBe("Restaurant");
  });

  it("does not guess at anything else", () => {
    expect(getCategoryLabel("kitchen", { brand: "Acme" }, "de")).toBeUndefined();
    expect(getCategoryLabel("coffee_shop_chain", undefined, "de")).toBeUndefined();
  });
});
