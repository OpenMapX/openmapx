import { categoriesToFilter, type FilterSelector, validateOverpassFilter } from "@openmapx/core";
import { isPlausibleNlSearch } from "@openmapx/integration-framework";
import { describe, expect, it } from "vitest";
import { SEMANTIC_TAXONOMY_CASES } from "../eval/corpus";
import { keywordProvider } from "../providers/keyword";

const ctx = {
  mapCenter: [2.3522, 48.8566] as [number, number],
  mapBbox: { south: 48.85, west: 2.33, north: 48.87, east: 2.37 },
};
const parse = (query: string) => keywordProvider.parseQuery(query, ctx);

const tagsOf = (selectors: readonly FilterSelector[]) =>
  selectors.flatMap(({ tags }) => tags.map(({ key, value }) => `${key}=${value}`));

const OUTDOOR_SEATING =
  "yes|only|sidewalk|street|parklet|pedestrian_zone|terrace|patio|veranda|balcony|roof|garden|beach";

describe("keywordProvider", () => {
  it("is neither a language model nor a network service", () => {
    expect(keywordProvider).toMatchObject({ id: "keyword", isAi: false, requiresNetwork: false });
  });

  it.each([
    ["coffee shop", "amenity=cafe"],
    ["Gas Station", "amenity=fuel"],
    ["ev charger", "amenity=charging_station"],
    ["Parking Lot", "amenity=parking"],
    ["Apotheken", "amenity=pharmacy"],
    ["Spielplätze", "leisure=playground"],
    ["butcher", "shop=butcher"],
    ["show me museums", "tourism=museum"],
    ["wo ist eine Toilette", "amenity=toilets"],
    ["Ich suche einen Zahnarzt", "amenity=dentist"],
    ["something to eat", "amenity=restaurant"],
    ["internet cafe", "amenity=internet_cafe"],
    ["donuts", "cuisine=donut"],
    ["fish and chips", "cuisine=fish_and_chips"],
  ])("finds the kind of place in %j", async (query, tag) => {
    const intent = await parse(query);
    expect(tagsOf(intent.filter.selectors)).toContain(tag);
    expect(intent).toMatchObject({
      filter: { selectors: expect.anything() },
      spatial_constraint: { type: "current_view" },
      time_constraint: null,
      sort_by: "relevance",
      unmapped_attributes: [],
      explanation: query,
    });
    expect(intent.filter.require).toBeUndefined();
    expect(isPlausibleNlSearch(intent)).toBe(true);
  });

  it.each([
    ["coffee with outdoor seating", { key: "outdoor_seating", op: "~", value: OUTDOOR_SEATING }],
    ["Cafés mit Außenplätzen", { key: "outdoor_seating", op: "~", value: OUTDOOR_SEATING }],
    ["step-free museums", { key: "wheelchair", op: "~", value: "yes|designated|limited" }],
    ["barrierefreies Museum", { key: "wheelchair", op: "~", value: "yes|designated|limited" }],
    ["restaurant with delivery", { key: "delivery", op: "~", value: "yes|only" }],
    ["vegane Restaurants", { key: "diet:vegan", op: "~", value: "yes|only" }],
    ["hundefreundliche Cafés", { key: "dog", op: "~", value: "yes|leashed" }],
    ["campsite with showers", { key: "shower", op: "=", value: "yes" }],
    ["kostenlose Museen", { key: "fee", op: "=", value: "no" }],
    ["Italian restaurants", { key: "cuisine", op: "~", value: "italian" }],
    ["italienisches Restaurant", { key: "cuisine", op: "~", value: "italian" }],
    ["Döner", { key: "cuisine", op: "~", value: "kebab" }],
    ["vegan-friendly cafés", { key: "diet:vegan", op: "~", value: "yes|only" }],
    // Not every hospital takes emergencies.
    ["nächste Notaufnahme", { key: "emergency", op: "=", value: "yes" }],
  ])("requires what %j asks for", async (query, predicate) => {
    expect((await parse(query)).filter.require).toEqual([predicate]);
  });

  it("combines several conditions in either language", async () => {
    for (const query of [
      "vegan cafes with wifi open now",
      "vegane Cafés mit WLAN jetzt geöffnet",
    ]) {
      const intent = await parse(query);
      expect(tagsOf(intent.filter.selectors)).toEqual(["amenity=cafe"]);
      expect(intent.filter.require?.map(({ key }) => key).sort()).toEqual([
        "diet:vegan",
        "internet_access",
      ]);
      expect(intent.time_constraint).toEqual({ type: "open_now" });
    }
  });

  it.each([
    ["pharmacy open now", { type: "open_now" }],
    ["geöffnete Apotheken", { type: "open_now" }],
    ["bar open 24h", { type: "open_24h" }],
    ["Tankstelle rund um die Uhr geöffnet", { type: "open_24h" }],
    ["supermarkets open on Sunday", { type: "open_at", day: "Sunday", time: "12:00" }],
    ["Supermarkt sonntags geöffnet", { type: "open_at", day: "Sunday", time: "12:00" }],
  ])("reads the hours in %j", async (query, time) => {
    expect((await parse(query)).time_constraint).toEqual(time);
  });

  it.each([
    ["nearest pharmacy", "distance"],
    ["pharmacies near me", "distance"],
    ["nächste Apotheke", "distance"],
    ["Apotheken in der Nähe", "distance"],
    ["best restaurants", "rating"],
    ["die besten Restaurants", "rating"],
    ["best restaurants near me", "rating"],
  ])("sorts %j by %s", async (query, order) => {
    const intent = await parse(query);
    expect(intent.sort_by).toBe(order);
    expect(intent.spatial_constraint).toEqual({ type: "current_view" });
  });

  it.each([
    ["cafés near the Louvre", "Louvre"],
    ["Spielplätze in Bad Reichenhall", "Bad Reichenhall"],
    ["Italian restaurants in Köln", "Köln"],
    ["Pizza in Neapel", "Neapel"],
    ["hotels near Big Ben", "Big Ben"],
    ["hotels in Berlin with a pool", "Berlin"],
    ["Hotels mit Sauna in Berlin", "Berlin"],
  ])("searches around the place in %j", async (query, place) => {
    expect((await parse(query)).spatial_constraint).toEqual({
      type: "near_place",
      place_name: place,
    });
  });

  it("reads several dishes as several kinds", async () => {
    const { filter } = await parse("pizza or burgers");
    expect(tagsOf(filter.selectors)).toEqual(["cuisine=pizza", "cuisine=burger"]);
    expect(filter.require).toBeUndefined();
  });

  it.each([
    ["cafés near Sandwich Station", "amenity=cafe", "Sandwich Station", undefined],
    ["restaurants near Burger King", "amenity=restaurant", "Burger King", undefined],
    ["near Burger King restaurants", "amenity=restaurant", "Burger King", undefined],
    ["cheap restaurants near Burger King", "amenity=restaurant", "Burger King", undefined],
    ["Restaurants in der Nähe von Pizza Hut", "amenity=restaurant", "Pizza Hut", undefined],
    ["Italian restaurants near Burger King", "amenity=restaurant", "Burger King", "italian"],
    ["cheap Italian restaurants near Burger King", "amenity=restaurant", "Burger King", "italian"],
    ["pizza near Burger King", "amenity=restaurant", "Burger King", "pizza"],
  ])("does not take a dish out of the name of the place in %j", async (query, tag, name, dish) => {
    const { filter, spatial_constraint } = await parse(query);
    expect(tagsOf(filter.selectors)).toContain(tag);
    expect(filter.require?.map(({ value }) => value)).toEqual(dish ? [dish] : undefined);
    expect(spatial_constraint).toEqual({ type: "near_place", place_name: name });
  });

  it("lists every kind asked for, once", async () => {
    const intent = await parse("restaurants or bars or hotels in Vienna");
    const tags = tagsOf(intent.filter.selectors);
    expect(tags).toEqual(expect.arrayContaining(["amenity=bar", "tourism=hotel"]));
    expect(new Set(tags).size).toBe(tags.length);
    expect(validateOverpassFilter(intent.filter).ok).toBe(true);
  });

  it.each([
    ["quiet cafés", ["quiet"]],
    ["günstige Hotels in Rom", ["günstige"]],
    ["restaurants tonight", ["tonight"]],
    ["campsite with a lake", ["lake"]],
    ["hotels with a pool in Berlin", ["pool"]],
    ["restaurants open at 19:00", ["open at 19:00"]],
    ["supermarkets open on Sunday until 10 pm", ["until 10 pm"]],
    // It has no outdoor seating.
    ["outdoor swimming pool", ["outdoor"]],
  ])("names what no filter covers in %j", async (query, unchecked) => {
    const intent = await parse(query);
    expect(intent.unmapped_attributes).toEqual(unchecked);
    expect(isPlausibleNlSearch(intent)).toBe(true);
  });

  it.each([
    "Cafe Central",
    "Hotel Adlon",
    "Hotel am Park",
    "Apotheke am Markt",
    "Restaurant zur Post",
    "Deutsches Museum",
    "Museum of Modern Art",
    "Central Park",
    "Bank of America",
    "Burger King",
    "Hauptbahnhof Hamburg",
    "In with the Lemurs",
    // Nobody searches like this, and it would take long to read.
    "bar or ".repeat(70),
    "10 Downing Street",
    // Not free of charge, and not vegan.
    "alcohol-free bars",
    "non-vegan restaurants",
    // More kinds than one search takes.
    "restaurants or hotels or supermarkets or parking or temples or atms",
    // A cuisine only says something about places that serve food.
    "Italian pharmacy",
  ])("leaves %j to the search by name", async (query) => {
    const intent = await parse(query);
    expect(intent.filter.selectors).toEqual([]);
    expect(isPlausibleNlSearch(intent)).toBe(false);
  });

  describe("on the searches of the evaluation", () => {
    it("understands most that describe a place, and finds that kind of place", async () => {
      const described = SEMANTIC_TAXONOMY_CASES.filter(
        ({ strata }) => strata.kind === "structured",
      );
      const understood = [];
      for (const { query, expected } of described) {
        const { selectors } = (await parse(query)).filter;
        if (selectors.length === 0 || expected.status !== "category") continue;
        understood.push(query);
        const wanted = tagsOf(
          categoriesToFilter(expected.acceptableCategoryIds, {})?.selectors ?? [],
        );
        expect(wanted, query).toEqual(expect.arrayContaining(tagsOf(selectors).slice(0, 1)));
      }
      expect(understood.length / described.length).toBeGreaterThan(0.8);
    });

    it("takes no name, brand or address for a description", async () => {
      for (const { query, expected } of SEMANTIC_TAXONOMY_CASES) {
        // Fuel and charging stations count as unsupported there, since integrations add them.
        if (expected.status !== "abstain" || expected.reasonFamily === "unsupported-category")
          continue;
        expect(isPlausibleNlSearch(await parse(query)), query).toBe(false);
      }
    });
  });

  describe("exhaustive EN and DE query coverage across all keyword rule groups", () => {
    it.each([
      // REQUEST prefixes and suffixes
      ["please show me cafes please", "amenity=cafe", undefined, null, "relevance", []],
      ["bitte zeige mir eine Apotheke bitte", "amenity=pharmacy", undefined, null, "relevance", []],
      ["I am looking for any bakeries", "shop=bakery", undefined, null, "relevance", []],
      ["ich brauche alle Geldautomaten", "amenity=atm", undefined, null, "relevance", []],
      ["where can I find a hospital", "amenity=hospital", undefined, null, "relevance", []],
      ["wo gibt es eine Tankstelle", "amenity=fuel", undefined, null, "relevance", []],
      ["gibt es eine Ladestation", "amenity=charging_station", undefined, null, "relevance", []],
      // HOURS: open_24h, open_now, all 7 weekdays
      ["open 24/7 pharmacy", "amenity=pharmacy", undefined, { type: "open_24h" }, "relevance", []],
      [
        "around the clock gas station",
        "amenity=fuel",
        undefined,
        { type: "open_24h" },
        "relevance",
        [],
      ],
      [
        "currently open pharmacy",
        "amenity=pharmacy",
        undefined,
        { type: "open_now" },
        "relevance",
        [],
      ],
      [
        "jetzt noch auf Apotheke",
        "amenity=pharmacy",
        undefined,
        { type: "open_now" },
        "relevance",
        [],
      ],
      [
        "pharmacies open on monday",
        "amenity=pharmacy",
        undefined,
        { type: "open_at", day: "Monday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "bars open tuesday",
        "amenity=bar",
        undefined,
        { type: "open_at", day: "Tuesday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "restaurants open wednesday",
        "amenity=restaurant",
        undefined,
        { type: "open_at", day: "Wednesday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "cafes open thursday",
        "amenity=cafe",
        undefined,
        { type: "open_at", day: "Thursday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "bakeries open friday",
        "shop=bakery",
        undefined,
        { type: "open_at", day: "Friday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "supermarkets open saturday",
        "shop=supermarket",
        undefined,
        { type: "open_at", day: "Saturday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "Apotheken am Montag geöffnet",
        "amenity=pharmacy",
        undefined,
        { type: "open_at", day: "Monday", time: "12:00" },
        "relevance",
        [],
      ],
      [
        "Bäckerei am Samstag offen",
        "shop=bakery",
        undefined,
        { type: "open_at", day: "Saturday", time: "12:00" },
        "relevance",
        [],
      ],
      // UNCHECKED_TIME
      ["open late bars", "amenity=bar", undefined, null, "relevance", ["open late"]],
      [
        "heute abend Restaurants",
        "amenity=restaurant",
        undefined,
        null,
        "relevance",
        ["heute abend"],
      ],
      [
        "bis 22 Uhr geöffnete Supermärkte",
        "shop=supermarket",
        undefined,
        null,
        "relevance",
        ["bis 22 Uhr geöffnete"],
      ],
      // All ATTRIBUTES
      ["kosher restaurants", "amenity=restaurant", ["diet:kosher"], null, "relevance", []],
      ["halal food", "amenity=restaurant", ["diet:halal"], null, "relevance", []],
      ["vegetarian cafes", "amenity=cafe", ["diet:vegetarian"], null, "relevance", []],
      ["gluten-free bakery", "shop=bakery", ["diet:gluten_free"], null, "relevance", []],
      ["glutenfreie Bäckerei", "shop=bakery", ["diet:gluten_free"], null, "relevance", []],
      ["takeaway pizza", "amenity=restaurant", ["cuisine", "takeaway"], null, "relevance", []],
      ["zum mitnehmen Sushi", "amenity=restaurant", ["cuisine", "takeaway"], null, "relevance", []],
      ["free wifi cafes", "amenity=cafe", ["internet_access"], null, "relevance", []],
      ["kostenloses WLAN Cafe", "amenity=cafe", ["internet_access"], null, "relevance", []],
      ["toilets with wheelchair access", "amenity=toilets", ["wheelchair"], null, "relevance", []],
      ["parks with toilets", "leisure=park", ["toilets"], null, "relevance", []],
      ["free museums", "tourism=museum", ["fee"], null, "relevance", []],
      ["kostenloser Eintritt Museum", "tourism=museum", ["fee"], null, "relevance", []],
      ["dogs allowed bars", "amenity=bar", ["dog"], null, "relevance", []],
      ["hunde erlaubt Restaurant", "amenity=restaurant", ["dog"], null, "relevance", []],
      // NEAREST and BEST
      ["closest to me hospital", "amenity=hospital", undefined, null, "distance", []],
      ["top rated hotels", "tourism=hotel", undefined, null, "rating", []],
      ["bestbewertete Hotels", "tourism=hotel", undefined, null, "rating", []],
      // UNCHECKED_QUALITY and UNCHECKED_EXTRA
      [
        "restaurants for 4 people",
        "amenity=restaurant",
        undefined,
        null,
        "relevance",
        ["for 4 people"],
      ],
      [
        "Restaurants für 6 Personen",
        "amenity=restaurant",
        undefined,
        null,
        "relevance",
        ["für 6 Personen"],
      ],
      ["outdoor bars", "amenity=bar", ["outdoor_seating"], null, "relevance", []],
      ["cheap romantic cafes", "amenity=cafe", undefined, null, "relevance", ["cheap", "romantic"]],
      [
        "cheap quiet hotels with a sauna",
        "tourism=hotel",
        undefined,
        null,
        "relevance",
        ["cheap", "quiet", "sauna"],
      ],
      // Multi-attribute + hours + sort + spatial
      [
        "please show me cheap wheelchair accessible vegan cafes with free wifi open on Sunday near Alexanderplatz",
        "amenity=cafe",
        ["diet:vegan", "internet_access", "wheelchair"],
        { type: "open_at", day: "Sunday", time: "12:00" },
        "relevance",
        ["cheap"],
      ],
    ])(
      "parses %j consistently",
      async (query, expectedTag, expectedRequireKeys, expectedTime, expectedSort, expectedUnmapped) => {
        const intent = await parse(query);
        expect(tagsOf(intent.filter.selectors)).toContain(expectedTag);
        expect(intent.filter.require?.map(({ key }) => key).sort()).toEqual(expectedRequireKeys);
        expect(intent.time_constraint).toEqual(expectedTime);
        expect(intent.sort_by).toBe(expectedSort);
        expect(intent.unmapped_attributes).toEqual(expectedUnmapped);
      },
    );

    it("handles multi-word alternatives and places in English and German", async () => {
      const en = await parse("cafes or bakeries and bars in Munich");
      expect(tagsOf(en.filter.selectors)).toEqual(
        expect.arrayContaining(["amenity=cafe", "shop=bakery", "amenity=bar"]),
      );
      expect(en.spatial_constraint).toEqual({ type: "near_place", place_name: "Munich" });

      const de = await parse("Cafés oder Bäckereien in Hamburg");
      expect(tagsOf(de.filter.selectors)).toEqual(
        expect.arrayContaining(["amenity=cafe", "shop=bakery"]),
      );
      expect(de.spatial_constraint).toEqual({ type: "near_place", place_name: "Hamburg" });
    });

    it.each([
      "Friedrichstrasse 43 Berlin Mitte",
      "Kaiser Wilhelm Gedächtniskirche",
      "Potsdamer Platz Arkaden",
      "Brandenburger Tor",
      "Schloss Charlottenburg",
      "East Side Gallery",
      "Checkpoint Charlie",
      "Times Square New York",
      "Eiffel Tower Paris",
      "London Eye",
      "Sagrada Familia Barcelona",
      "Colosseum Rome",
      "Rijksmuseum Amsterdam",
      "Stephansdom Wien",
    ])("abstains on proper name or address %j", async (query) => {
      const intent = await parse(query);
      expect(intent.filter.selectors).toEqual([]);
      expect(intent.confidence).toBe(0.2);
      expect(isPlausibleNlSearch(intent)).toBe(false);
    });
  });
});
