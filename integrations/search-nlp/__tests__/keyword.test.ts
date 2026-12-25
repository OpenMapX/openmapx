import { categoriesToFilter, type FilterSelector } from "@openmapx/core";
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
    ["coffee with outdoor seating", { key: "outdoor_seating", op: "~", value: "yes" }],
    ["Cafés mit Außenplätzen", { key: "outdoor_seating", op: "~", value: "yes" }],
    ["step-free museums", { key: "wheelchair", op: "~", value: "yes|designated|limited" }],
    ["barrierefreies Museum", { key: "wheelchair", op: "~", value: "yes|designated|limited" }],
    ["restaurant with delivery", { key: "delivery", op: "~", value: "yes" }],
    ["vegane Restaurants", { key: "diet:vegan", op: "~", value: "yes|only" }],
    ["hundefreundliche Cafés", { key: "dog", op: "~", value: "yes|leashed" }],
    ["campsite with showers", { key: "shower", op: "=", value: "yes" }],
    ["kostenlose Museen", { key: "fee", op: "=", value: "no" }],
    ["Italian restaurants", { key: "cuisine", op: "~", value: "italian" }],
    ["italienisches Restaurant", { key: "cuisine", op: "~", value: "italian" }],
    ["Döner", { key: "cuisine", op: "~", value: "kebab" }],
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
  ])("searches around the place in %j", async (query, place) => {
    expect((await parse(query)).spatial_constraint).toEqual({
      type: "near_place",
      place_name: place,
    });
  });

  it("lists every kind asked for, once", async () => {
    const intent = await parse("bars or cafés or coffee shops in Vienna");
    const tags = tagsOf(intent.filter.selectors);
    expect(tags).toEqual(expect.arrayContaining(["amenity=bar", "amenity=cafe"]));
    expect(tags.filter((tag) => tag === "amenity=cafe")).toHaveLength(1);
  });

  it.each([
    ["quiet cafés", ["quiet"]],
    ["günstige Hotels in Rom", ["günstige"]],
    ["restaurants tonight", ["tonight"]],
    ["campsite with a lake", ["lake"]],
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
    // A cuisine only says something about places that serve food.
    "Italian pharmacy",
  ])("leaves %j to the search by name", async (query) => {
    const intent = await parse(query);
    expect(intent.filter.selectors).toEqual([]);
    expect(isPlausibleNlSearch(intent)).toBe(false);
  });

  describe("on the searches of the evaluation", () => {
    it("understands most that describe a place, none of them wrongly", async () => {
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
});
