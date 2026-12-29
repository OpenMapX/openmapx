import { describe, expect, it } from "vitest";
import { CATEGORY_DEFINITIONS } from "../../types/category";
import type { AutocompleteResult } from "../../types/geocoding";
import { exactCategoryAlias } from "../categoryAliases";
import { categoryNamed, categoryWords, type NamedCategory } from "../categoryNames";
import { CATEGORY_WORDS } from "../categoryWords";
import { nameInFull, normalizeSearchTerm } from "../searchSuggestion";
import { findWhere, placeCategoryAnswer, splitWhatAndWhere } from "../whatAndWhere";

/** The names the German app gives some categories, one of them owned by an integration. */
const GERMAN: Record<string, string> = {
  pharmacies: "Apotheken",
  bakeries: "Bäckereien",
  bars: "Bars & Kneipen",
  hospitals: "Krankenhäuser",
  museums: "Museen",
  restaurants: "Restaurants",
};
const categories = [
  { id: "fuel", label: "Gas Stations", name: "Tankstellen" },
  { id: "parking", label: "Parking", name: "Parken" },
  ...CATEGORY_DEFINITIONS.map((category) => ({ ...category, name: GERMAN[category.id] })),
];
const split = (query: string) =>
  splitWhatAndWhere(query, (phrase) => categoryNamed(phrase, categories));

describe("splitWhatAndWhere", () => {
  it.each([
    ["Apotheke Köln", "pharmacies", "Köln"],
    ["Köln Apotheke", "pharmacies", "Köln"],
    ["apotheken köln ehrenfeld", "pharmacies", "köln ehrenfeld"],
    ["Bäckerei Bonn", "bakeries", "Bonn"],
    ["Krankenhaus Aachen", "hospitals", "Aachen"],
    ["Museum Hamburg", "museums", "Hamburg"],
    ["Tankstelle Husum", "fuel", "Husum"],
    ["Parkplatz Potsdam", "parking", "Potsdam"],
    ["Kneipe Leipzig", "bars", "Leipzig"],
    ["Zahnärzte Görlitz", "dentists", "Görlitz"],
    ["pharmacy London", "pharmacies", "London"],
    ["gas station Boston", "fuel", "Boston"],
    ["London bakeries", "bakeries", "London"],
    ["café am Alexanderplatz", "cafes", "Alexanderplatz"],
  ])("reads “%s” as %s, %s", (query, categoryId, where) => {
    expect(split(query)).toEqual({ categoryId, where, explicit: false });
  });

  it.each([
    ["Apotheke in Köln", "pharmacies", "Köln"],
    ["Apotheke in der Nähe von Köln", "pharmacies", "Köln"],
    ["Apotheken in der Naehe vom Alexanderplatz", "pharmacies", "Alexanderplatz"],
    ["Restaurants in der Nähe des Brandenburger Tors", "restaurants", "Brandenburger Tors"],
    ["Tankstelle bei Husum", "fuel", "Husum"],
    ["Hotels nahe Messe Berlin", "hotels", "Messe Berlin"],
    ["bakery near Big Ben", "bakeries", "Big Ben"],
    ["in Köln Apotheke", "pharmacies", "Köln"],
  ])("takes the preposition in “%s” as saying where", (query, categoryId, where) => {
    expect(split(query)).toEqual({ categoryId, where, explicit: true });
  });

  it.each([
    ["Restaurants rund um den Alexanderplatz", "restaurants", "den", "Alexanderplatz"],
    ["parking close to the Louvre", "parking", "the", "Louvre"],
    ["cafes in the City of London", "cafes", "the", "City of London"],
    ["pharmacy in The Hague", "pharmacies", "The", "Hague"],
    ["Hotels in Den Haag", "hotels", "Den", "Haag"],
  ])("keeps the article of “%s” apart", (query, categoryId, article, where) => {
    expect(split(query)).toEqual({ categoryId, where, article, explicit: true });
  });

  it.each([
    ["Apotheke in der Nähe", "pharmacies"],
    ["Geldautomaten in meiner Nähe", "atms"],
    ["restaurants nearby", "restaurants"],
    ["museum near me", "museums"],
    ["nearby cafes", "cafes"],
  ])("reads “%s” as the area on the map", (query, categoryId) => {
    expect(split(query)).toEqual({ categoryId, where: null, explicit: true });
  });

  it("knows German words in an app shown in English, without any integration", () => {
    const named = (phrase: string) => categoryNamed(phrase, CATEGORY_DEFINITIONS);
    expect(splitWhatAndWhere("Parken in Köln", named)).toEqual({
      categoryId: "parking",
      where: "Köln",
      explicit: true,
    });
  });

  it.each([
    // One word, or no category at either end.
    "Apotheke",
    "Köln",
    "Friedrichstraße 43",
    "Unter den Linden",
    // A category's name is matched whole, never by its start.
    "Muse near me",
    "Muse Berlin",
    // What is left names a category too, or nothing at all.
    "Hotel Restaurant",
    "coffee shop",
    "Hotel am Park",
    "Apotheke in",
    "near me",
    // Words a category does not cover would be lost.
    "Cafe Central nearby",
    "restaurants open now nearby",
    "Oslo S",
    // The way to somewhere is no place to look up.
    "Tankstelle an der Route",
    "coffee on my route",
    "restaurants on the way",
    // Loose tags of a category are not its name.
    "trust Berlin",
    "machine London",
  ])("leaves “%s” alone", (query) => {
    expect(split(query)).toBeNull();
  });
});

const BERLIN: [number, number] = [13.405, 52.52];
const KOELN: [number, number] = [6.957, 50.938];
const row = (
  label: string,
  coordinates: [number, number],
  extra: Partial<AutocompleteResult> = {},
): AutocompleteResult => ({ id: `osm:node/${label}`, label, coordinates, type: "poi", ...extra });
const area = (label: string, coordinates: [number, number], rank: string, sublabel?: string) =>
  row(label, coordinates, {
    type: "region",
    rawCategory: `place/${rank}`,
    ...(sublabel ? { sublabel } : {}),
  });
const fromBerlin = { proximity: BERLIN, zoom: 13 };

describe("findWhere", () => {
  const koeln = area("Köln", KOELN, "city", "Köln, Nordrhein-Westfalen, Deutschland");

  it("takes a town named in full, wherever the map is", () => {
    const rows = [row("Köln-Apotheke", BERLIN), koeln];
    expect(findWhere(rows, { where: "köln", explicit: false }, fromBerlin)?.row).toBe(koeln);
  });

  it("takes a district named with its town in either order", () => {
    const ehrenfeld = area("Ehrenfeld", [6.91, 50.95], "suburb", "Ehrenfeld, Köln, Deutschland");
    for (const where of ["köln ehrenfeld", "ehrenfeld köln"])
      expect(findWhere([ehrenfeld], { where, explicit: false }, fromBerlin)?.row).toBe(ehrenfeld);
  });

  it("takes a station or a landmark on the map", () => {
    const station = row("Alexanderplatz", [13.41, 52.521], { rawCategory: "railway/station" });
    const landmark = row("Fernsehturm", [13.409, 52.521], { fame: 0.7 });
    expect(
      findWhere([station], { where: "alexanderplatz", explicit: false }, fromBerlin)?.row,
    ).toBe(station);
    expect(findWhere([landmark], { where: "fernsehturm", explicit: false }, fromBerlin)?.row).toBe(
      landmark,
    );
  });

  it("takes a business or an address only when a preposition says so", () => {
    const hall = row("Messe Berlin", [13.27, 52.5], { rawCategory: "amenity/exhibition_centre" });
    const where = "messe berlin";
    expect(findWhere([hall], { where, explicit: false }, fromBerlin)).toBeUndefined();
    expect(findWhere([hall], { where, explicit: true }, fromBerlin)?.row).toBe(hall);
  });

  it("takes the start of a name only after a preposition", () => {
    expect(findWhere([koeln], { where: "köl", explicit: false }, fromBerlin)).toBeUndefined();
    expect(findWhere([koeln], { where: "köl", explicit: true }, fromBerlin)?.row).toBe(koeln);
  });

  it("allows a slip in a town's name, but does not take one street for another", () => {
    const lane = row("Alter Landweg", [13.4, 52.53], { type: "street" });
    const near = (place: AutocompleteResult, where: string) =>
      findWhere([place], { where, explicit: true }, fromBerlin)?.row;
    expect(near(area("Potsdam", [13.06, 52.4], "city"), "potsdma")?.label).toBe("Potsdam");
    expect(near(lane, "alder lane")).toBeUndefined();
  });

  it("leaves out an obscure namesake far from the map", () => {
    // "Hotel Adler" from Berlin does not mean the district of Sochi.
    const adler = area("Adler", [39.92, 43.43], "suburb", "Adler, Sotschi, Russland");
    expect(findWhere([adler], { where: "adler", explicit: false }, fromBerlin)).toBeUndefined();
  });

  it("leaves out countries and states, which no map view covers", () => {
    const bavaria = area("Bayern", [11.4, 48.9], "state", "Bayern, Deutschland");
    expect(findWhere([bavaria], { where: "bayern", explicit: true }, fromBerlin)).toBeUndefined();
  });

  it("prefers the place whose name starts with the article", () => {
    const found = (rows: AutocompleteResult[], article: string, where: string) =>
      findWhere(rows, { where, article, explicit: true }, fromBerlin)?.row;
    const haag = area("Haag", [12.18, 48.16], "town");
    const denHaag = area("Den Haag", [4.31, 52.08], "city");
    expect(found([haag, denHaag], "Den", "Haag")).toBe(denHaag);
    expect(found([denHaag], "Den", "Haa")).toBe(denHaag);
    const louvre = row("Louvre", [2.34, 48.86], { fame: 0.9 });
    expect(found([louvre], "the", "Louvre")).toBe(louvre);
    const hotel = row("The Louvre Hotel", BERLIN);
    expect(found([hotel, louvre], "the", "Louvre")).toBe(louvre);
  });

  it("leaves out areas whose size is unknown", () => {
    // Photon files districts, counties and whole states as administrative boundaries.
    const county = row("Rhein-Sieg-Kreis", [7.4, 50.77], {
      type: "region",
      rawCategory: "boundary/administrative",
    });
    const island = area("Rügen", [13.4, 54.43], "island");
    for (const place of [county, island])
      expect(
        findWhere([place], { where: place.label, explicit: true }, fromBerlin),
      ).toBeUndefined();
  });

  it("searches near a square or a lake", () => {
    const square = area("Gendarmenmarkt", [13.393, 52.513], "square");
    const found = findWhere([square], { where: "gendarmenmarkt", explicit: false }, fromBerlin);
    expect(found).toMatchObject({ row: square, area: false });
    const lake = row("Wannsee", [13.17, 52.43], { type: "region", rawCategory: "natural/water" });
    expect(findWhere([lake], { where: "wannsee", explicit: false }, fromBerlin)).toBeUndefined();
    expect(findWhere([lake], { where: "wannsee", explicit: true }, fromBerlin)?.row).toBe(lake);
  });

  it("frames a town wider than a square", () => {
    const square = row("Alexanderplatz", BERLIN, { rawCategory: "railway/station" });
    const found = (place: AutocompleteResult) =>
      findWhere([place], { where: place.label, explicit: true }, fromBerlin);
    expect(found(koeln)?.area).toBe(true);
    expect(found(square)?.area).toBe(false);
    expect(found(koeln)?.radiusMetres).toBeGreaterThan(found(square)?.radiusMetres ?? 0);
  });
});

describe("placeCategoryAnswer", () => {
  const answer = row("Hotels in Berlin", BERLIN, { id: "category-hotels", type: "category" });
  const order = (rows: AutocompleteResult[], query = "hotel berlin", proximity = BERLIN) =>
    placeCategoryAnswer(rows, answer, { query, proximity, zoom: 13 }, categories);

  it("leads the list", () => {
    const rows = [row("Hotel Adlon", BERLIN)];
    expect(order(rows, "hotel berlin mitte")).toEqual([answer, ...rows]);
  });

  it("comes after a place called exactly what was typed", () => {
    const named = row("Hotel Berlin", BERLIN);
    const other = row("Hotel Adlon", BERLIN);
    expect(order([named, other])).toEqual([named, answer, other]);
  });

  it("comes after a place whose name only repeats its town", () => {
    const named = row("Hotel Berlin, Berlin", BERLIN);
    expect(order([named])).toEqual([named, answer]);
    // Any other word makes it one of the hotels there.
    const other = row("Hotel Berlin Mitte", BERLIN);
    expect(order([other])).toEqual([answer, other]);
  });

  it("comes after a town called exactly what was typed", () => {
    const town = area("Markt Schwaben", [11.87, 48.19], "town");
    expect(order([town], "markt schwaben")).toEqual([town, answer]);
  });

  it("leads an obscure namesake far from the map", () => {
    const named = row("Hotel Berlin", BERLIN);
    expect(order([named], "hotel berlin", KOELN)).toEqual([answer, named]);
  });

  it("leads places called no more than the category", () => {
    // A pharmacy mapped as "Apotheke" in Köln does not answer "apotheke köln" better.
    const generic = row("Hotel", BERLIN, { sublabel: "Hotel, Berlin, Deutschland" });
    expect(order([generic])).toEqual([answer, generic]);
  });

  it("keeps saved places first", () => {
    const home = row("Home", BERLIN, { type: "labeled_place" });
    expect(order([home])).toEqual([home, answer]);
  });
});

function referenceCategoryNamed(
  phrase: string,
  list: readonly NamedCategory[],
): string | undefined {
  return list.find(
    ({ id, label, name }) =>
      nameInFull(phrase, [name, label, ...categoryWords(id)]) !== undefined ||
      exactCategoryAlias(id, phrase) !== undefined,
  )?.id;
}

describe("categoryNamed differential parity and mutation safety", () => {
  it("matches reference implementation across all categories, plurals, compounds and aliases", () => {
    const fullCategories: NamedCategory[] = [
      { id: "fuel", label: "Gas Stations", name: "Tankstellen" },
      { id: "ev-charging", label: "EV Charging", name: "Ladestationen" },
      { id: "parking", label: "Parking", name: "Parken" },
      { id: "s_edge", label: "S", name: "S" },
      ...CATEGORY_DEFINITIONS.map((c) => ({ ...c, name: GERMAN[c.id] })),
    ];

    const phrases = new Set<string>([
      "",
      "s",
      "ss",
      "cafe",
      "cafes",
      "cafess",
      "park",
      "parks",
      "bar",
      "bars",
      "kneipe",
      "kneipen",
      "bars kneipen",
      "doctors",
      "clinics",
      "aeds",
      "aed",
      "defibrillator",
      "defibrillators",
      "pharmacie",
      "farmacia",
      "apteka",
      "supermarche",
      "supermercado",
      "caffe",
      "kawiarnia",
      "カフェ",
      "喫茶店",
      "Cafe",
      "PARK",
      "berlin",
      "alexanderplatz",
      "trust",
      "machine",
      "ev charging",
      "ladestation",
      "ladestationen",
    ]);

    for (const cat of fullCategories) {
      for (const raw of [cat.label, cat.name]) {
        if (!raw) continue;
        for (const part of [raw, ...raw.split(/[&/()]/u)]) {
          const norm = normalizeSearchTerm(part);
          if (!norm) continue;
          phrases.add(norm);
          phrases.add(`${norm}s`);
          if (norm.endsWith("s")) phrases.add(norm.slice(0, -1));
        }
      }
    }
    for (const words of Object.values(CATEGORY_WORDS)) {
      for (const word of words) {
        const norm = normalizeSearchTerm(word);
        if (!norm) continue;
        phrases.add(norm);
        phrases.add(`${norm}s`);
        if (norm.endsWith("s")) phrases.add(norm.slice(0, -1));
      }
    }

    for (const phrase of phrases) {
      expect(categoryNamed(phrase, fullCategories), `phrase=${JSON.stringify(phrase)}`).toBe(
        referenceCategoryNamed(phrase, fullCategories),
      );
    }
  });

  it("preserves first-category-wins ordering across names, words and exact aliases", () => {
    const duplicateCategories: NamedCategory[] = [
      { id: "first_parks", label: "Parks" },
      { id: "second_parks", label: "Parks" },
      { id: "cafes", label: "Coffee" },
      { id: "other_caffe", label: "Caffè" },
    ];
    for (const phrase of ["park", "parks", "caffe", "cafe", "cafes"]) {
      expect(categoryNamed(phrase, duplicateCategories), phrase).toBe(
        referenceCategoryNamed(phrase, duplicateCategories),
      );
    }
    expect(categoryNamed("park", duplicateCategories)).toBe("first_parks");
    expect(categoryNamed("caffe", duplicateCategories)).toBe("cafes");
  });

  it("stays sound under in-place mutation of the categories array and its items", () => {
    const first: NamedCategory = { id: "cafes", label: "Cafes", name: "Cafés" };
    const second: NamedCategory = { id: "parks", label: "Parks" };
    const mutable: NamedCategory[] = [first, second];
    expect(categoryNamed("cafe", mutable)).toBe("cafes");
    expect(categoryNamed("bakery", mutable)).toBeUndefined();

    // Mutate item name in place.
    first.name = "Kaffeehaus";
    expect(categoryNamed("kaffeehaus", mutable)).toBe("cafes");
    expect(categoryNamed("cafe", mutable)).toBe("cafes");

    // Mutate item label and id in place.
    second.id = "bakeries";
    second.label = "Bakeries";
    expect(categoryNamed("bakery", mutable)).toBe("bakeries");
    expect(categoryNamed("parks", mutable)).toBeUndefined();

    // Push and pop items in place.
    mutable.push({ id: "pharmacies", label: "Pharmacies" });
    expect(categoryNamed("pharmacie", mutable)).toBe("pharmacies");
    mutable.pop();
    expect(categoryNamed("pharmacie", mutable)).toBeUndefined();
  });

  it("matches reference categoryNamed inside splitWhatAndWhere across diverse EN and DE queries", () => {
    const queries = [
      "Apotheke Köln",
      "Köln Apotheke",
      "Apotheke in der Nähe von Köln",
      "Restaurants rund um den Alexanderplatz",
      "parking close to the Louvre",
      "pharmacy in The Hague",
      "Hotels in Den Haag",
      "Apotheke in der Nähe",
      "restaurants nearby",
      "nearby cafes",
      "hier Apotheke",
      "Apotheke hier",
      "in meiner Umgebung Bäckerei",
      "close by bar",
      "around here coffee",
      "Pharmacie Paris",
      "Caffè Roma",
      "カフェ Tokyo",
      "EV Charging Berlin",
      "charging station near Alexanderplatz",
      "public toilet near Hyde Park",
      "Hotel Restaurant",
      "coffee shop",
      "Hotel am Park",
      "in Apotheke",
      "Apotheke in",
      "Tankstelle an der Route",
      "Friedrichstraße 43",
      "Unter den Linden",
      "near me",
      "in der nahe hier",
      "",
      "   ",
    ];
    const refNamed = (phrase: string) => referenceCategoryNamed(phrase, categories);
    const fastNamed = (phrase: string) => categoryNamed(phrase, categories);
    for (const q of queries) {
      expect(splitWhatAndWhere(q, fastNamed), q).toEqual(splitWhatAndWhere(q, refNamed));
    }
  });
});
