import { assert, describe, expect, it } from "vitest";
import { CATEGORY_DEFINITIONS } from "../../types/category";
import type { AutocompleteResult } from "../../types/geocoding";
import type { ChipTranslation, PresetMatch } from "../../types/presetMatch";
import { exactCategoryAlias } from "../categoryAliases";
import { categoryWords } from "../categoryNames";
import {
  CONFIDENT_TEXT_SCORE,
  mergeAutocompleteSuggestions,
  nameInFull,
  normalizeSearchTerm,
  prepareQuery,
  type SuggestionScoreContext,
  textMatchScore,
  textMatchScoreForLabel,
} from "../searchSuggestion";
import {
  type AutocompleteCandidates,
  type AutocompleteRowLimits,
  brandSuggestionRows,
  type CategoryMatchInput,
  enterAction,
  matchCategorySuggestions,
  matchRecentSearches,
  presetSuggestionRows,
  rankAutocompleteRows,
} from "../suggestionRanking";
import distinctBusinesses from "./fixtures/distinct-businesses.json";

function rankWithProviders(
  {
    places = [],
    brands = [],
    presets = [],
    ...local
  }: AutocompleteCandidates & { brands?: AutocompleteResult[]; presets?: AutocompleteResult[] },
  context: SuggestionScoreContext,
  limits?: AutocompleteRowLimits,
) {
  return rankAutocompleteRows(
    { ...local, places: mergeAutocompleteSuggestions([...places, ...brands, ...presets], context) },
    context,
    limits,
  );
}

const BERLIN: [number, number] = [13.405, 52.52];

const place = (
  id: string,
  label: string,
  coordinates: [number, number],
  extra: Partial<AutocompleteResult> = {},
): AutocompleteResult => ({ id, label, coordinates, type: "poi", ...extra });

const brand = (
  id: string,
  label: string,
  brandPresence: AutocompleteResult["brandPresence"],
): AutocompleteResult => ({ id: `brand:${id}`, label, type: "brand", brandPresence });

const preset = (id: string, label: string): AutocompleteResult => ({
  id: `category-preset:${id}`,
  label,
  type: "category",
});

const cafes: AutocompleteResult = {
  id: "category-cafes",
  label: "Cafe",
  type: "category",
  searchMatch: { kind: "explicit_alias", value: "coffee", normalized: "coffee" },
};

describe("rankAutocompleteRows", () => {
  it("preserves remote order and identity, even for adjacent namesakes", () => {
    const remote = [place("remote", "Square", [13.414, 52.52]), place("local", "Square", BERLIN)];
    expect(
      rankAutocompleteRows({ places: remote }, { query: "square", proximity: BERLIN }),
    ).toEqual(remote);
  });
  it.each([
    "railway station",
    "railway halt",
    "railway_station",
    "railway_halt",
    "train station",
    "railway/station",
    "public_transport/station",
    "building/train_station",
  ])(
    "recognizes %s so the Neuss station beats the signal box at both recorded map centers",
    (category) => {
      const station = place(
        "maptiler:poi.14564580",
        "Neuss Hbf",
        [6.6846707090735435, 51.204437672300486],
        { rawCategory: category },
      );
      const signal = place(
        "maptiler:poi.32849890",
        "Neuss Hbf Nf",
        [6.685013716752906, 51.20621048226127],
        { rawCategory: "building" },
      );
      for (const proximity of [
        [6.6847, 51.2044],
        [6.684, 51.207],
      ] as [number, number][]) {
        const rows = rankWithProviders(
          { places: [signal, station] },
          { query: "Hauptbahnhof Neuss", proximity, zoom: 14 },
        );
        expect(rows[0]?.id).toBe(station.id);
      }
    },
  );

  it.each(["Taxi", "Parking"])(
    "does not promote a MapTiler station over explicit %s intent",
    (amenity) => {
      const station = place("station", "Neuss Hbf", [6.6847, 51.2044], {
        rawCategory: "railway station",
      });
      const requested = place("amenity", `${amenity} Neuss Hbf`, [6.6847, 51.2044], {
        rawCategory: amenity.toLowerCase(),
      });
      expect(
        rankWithProviders(
          { places: [requested, station] },
          { query: `${amenity} Neuss Hbf`, proximity: [6.6847, 51.2044], zoom: 14 },
        )[0]?.id,
      ).toBe("amenity");
    },
  );

  it.each([
    ["Kentucky Fried Chicken", "open"],
    ["Kentucky", "open"],
    ["Fried", "search"],
  ])("uses the full brand alias without inflating %s confidence", (query, action) => {
    const rows = rankWithProviders(
      {
        brands: brandSuggestionRows(
          [
            {
              qid: "Q524757",
              name: "KFC",
              kind: ["brand"],
              matchedOn: "alias",
              matchedValue: "kentucky fried chicken",
              presence: "here",
            },
          ],
          "",
        ),
      },
      { query },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe("KFC");
    expect(rows[0]?.searchMatch?.value).toBe("kentucky fried chicken");
    expect(enterAction(rows, { query }).kind).toBe(action);
  });

  it.each(["frozen dessert", "frozen", "rozen"])(
    "keeps a preset term visible with weak %s confidence",
    (query) => {
      const rows = rankWithProviders(
        {
          presets: presetSuggestionRows(
            [
              {
                id: "shop/sweets",
                name: "Sweet Store",
                tags: { shop: "confectionery" },
                matchedOn: "term",
                matchedValue: "frozen dessert",
              },
            ],
            "",
          ),
        },
        { query },
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.searchMatch?.value).toBe("frozen dessert");
      const [frozen] = rows;
      assert.isDefined(frozen);
      expect(textMatchScore(frozen, query)).toBeLessThan(CONFIDENT_TEXT_SCORE);
      expect(enterAction(rows, { query }).kind).toBe("search");
    },
  );

  it("normalizes curated alias case and diacritics using the client text rules", () => {
    const [row] = brandSuggestionRows(
      [
        {
          qid: "Q1",
          name: "CDM",
          kind: ["brand"],
          matchedOn: "alias",
          matchedValue: "cafe du monde",
          presence: "global",
        },
      ],
      "",
    );
    assert.isDefined(row);
    expect(enterAction([row], { query: "CAFÉ DU MONDE" })).toMatchObject({
      kind: "open",
      row: { label: "CDM" },
    });
    expect(row.searchMatch?.value).toBe("cafe du monde");
  });

  it("keeps partial place keywords at their existing confidence", () => {
    const row = place("p1", "Sweet Store", BERLIN, {
      searchMatch: { kind: "keyword", value: "frozen dessert", normalized: "frozen dessert" },
    });
    expect(enterAction([row], { query: "rozen" })).toEqual({ kind: "search", weak: true });
  });
  it("orders the coffee search from Berlin: category, nearby cafés, then capped chains", () => {
    const rows = rankWithProviders(
      {
        categories: [cafes],
        presets: [
          preset("amenity/cafe/coffee_shop", "Coffeehouse"),
          preset("shop/coffee", "Coffee Store"),
          preset("amenity/vending_machine/coffee", "Coffee Vending Machine"),
        ],
        brands: [
          brand("Q1", "Coffee Lab", "elsewhere"),
          brand("Q2", "Coffee Fellows", "here"),
          brand("Q3", "Coffee Culture", "elsewhere"),
          brand("Q4", "Coffee Company", "elsewhere"),
        ],
        places: [
          place("county-1", "Coffee", [-82.84, 31.53], {
            type: "region",
            rawCategory: "place/county",
          }),
          place("circle", "Coffee Circle", [13.4, 52.52]),
          place("jungle", "Coffee Jungle", [13.41, 52.525]),
          place("airfield", "Coffee Point Airstrip", [-157.44, 58.21], {
            rawCategory: "aeroway/aerodrome",
            importance: 0.2,
          }),
        ],
      },
      { query: "coffee", proximity: BERLIN, zoom: 14 },
    );

    expect(rows.map((row) => row.id)).toEqual([
      "category-cafes",
      "category-preset:amenity/cafe/coffee_shop",
      "circle",
      "jungle",
      "brand:Q2",
      "county-1",
      "airfield",
      "brand:Q1",
    ]);
  });

  it("keeps saved places first and respects the total cap", () => {
    const saved: AutocompleteResult = {
      id: "labeled-home",
      label: "Home",
      type: "labeled_place",
      coordinates: BERLIN,
    };
    const places = Array.from({ length: 20 }, (_, i) =>
      place(`p${i}`, `Rewe ${i}`, [13.4 + i / 100, 52.52]),
    );
    const rows = rankWithProviders(
      { saved: [saved], places },
      { query: "rewe", proximity: BERLIN },
      { total: 5, categories: 2, brands: 2, recents: 2 },
    );
    expect(rows).toHaveLength(5);
    expect(rows[0]?.id).toBe("labeled-home");
    expect(rows[1]?.id).toBe("p0");
  });

  it("drops a preset that repeats a built-in category and shortcuts that only contain the text", () => {
    const rows = rankWithProviders(
      {
        categories: [cafes],
        presets: [preset("amenity/cafe", "Cafe")],
        brands: [brand("Q9", "Palmers Brewery", "unknown")],
      },
      { query: "coffee" },
    );
    expect(rows.map((row) => row.id)).toEqual(["category-cafes"]);
  });

  it("keeps the preset for something else a category lists", () => {
    const rows = rankAutocompleteRows(
      {
        categories: [{ id: "category-museums", label: "Museen", type: "category" }],
        places: [preset("tourism/museum", "Museum"), preset("tourism/gallery", "Galerie")],
      },
      { query: "" },
    );
    expect(rows.map((row) => row.id)).not.toContain("category-preset:tourism/museum");
    expect(rows.map((row) => row.id)).toContain("category-preset:tourism/gallery");
  });

  it("drops the preset of the religion a category lists places of worship for", () => {
    const rows = rankAutocompleteRows(
      {
        categories: [{ id: "category-mosques", label: "Moscheen", type: "category" }],
        places: [
          preset("amenity/place_of_worship/muslim", "Muslimische Moschee"),
          preset("amenity/place_of_worship", "Andachtsstätte"),
        ],
      },
      { query: "" },
    );
    const ids = rows.map((row) => row.id);
    expect(ids).not.toContain("category-preset:amenity/place_of_worship/muslim");
    expect(ids).toContain("category-preset:amenity/place_of_worship");
  });

  it("drops the preset a translated category mainly lists, and keeps narrower ones", () => {
    const rows = rankAutocompleteRows(
      {
        categories: [{ id: "category-bakeries", label: "Bäckereien", type: "category" }],
        places: [
          ...presetSuggestionRows(
            [
              {
                id: "shop/bakery",
                name: "Bäckerei",
                tags: { shop: "bakery" },
                matchedOn: "name",
                matchedValue: "Bäckerei",
              },
            ],
            "",
          ),
          place("shop", "Bäckerei", BERLIN),
          preset("shop/bakery/x", "Bäckerei-Café"),
        ],
      },
      { query: "bäckerei", proximity: BERLIN },
    );
    // Typed in full, the category comes before a shop that is only called that.
    expect(rows.map((row) => row.id)).toEqual([
      "category-bakeries",
      "shop",
      "category-preset:shop/bakery/x",
    ]);
    expect(enterAction(rows, { query: "bäckerei", proximity: BERLIN })).toMatchObject({
      kind: "open",
      row: { id: "category-bakeries" },
    });
  });

  it("deduplicates the same place reported by two sources", () => {
    const rows = rankWithProviders(
      {
        places: [
          place("geo", "Alexanderplatz", [13.4133, 52.5219]),
          place("agg", "Alexanderplatz", [13.4134, 52.522], { type: "transit_stop" }),
        ],
      },
      { query: "alexanderplatz", proximity: BERLIN },
    );
    expect(rows).toHaveLength(1);
  });

  it("preserves both controlled nearby branches with their original identity and address", () => {
    const rows = rankWithProviders(
      { places: distinctBusinesses as AutocompleteResult[] },
      { query: "REWE", proximity: [13.4, 52.52], zoom: 15 },
    );
    expect(rows).toMatchObject([
      { id: "maptiler:branch-a", sublabel: "REWE, Street A 1, Berlin", coordinates: [13.4, 52.52] },
      {
        id: "maptiler:branch-b",
        sublabel: "REWE, Street B 2, Berlin",
        coordinates: [13.405, 52.52],
      },
    ]);
  });
});

describe("matchCategorySuggestions", () => {
  it("finds a category through a localized search term at a word start", () => {
    const rows = matchCategorySuggestions({
      query: "coffee",
      categories: CATEGORY_DEFINITIONS,
      chipTranslations: { cafes: { name: "Cafe", terms: ["bistro", "coffee", "espresso"] } },
      sublabel: "Search category",
    });
    expect(rows).toEqual([
      expect.objectContaining({
        id: "category-cafes",
        label: "Cafe",
        sublabel: "Search category",
        searchMatch: { kind: "explicit_alias", value: "coffee", normalized: "coffee" },
      }),
    ]);
  });

  it("prefers the shown name over the English one where both match", () => {
    const [row] = matchCategorySuggestions({
      query: "café",
      categories: CATEGORY_DEFINITIONS.filter(({ id }) => id === "cafes"),
      chipTranslations: { cafes: { name: "Café", terms: [] } },
      sublabel: "",
    });
    expect(row).toMatchObject({ label: "Café", searchMatch: { value: "Café" } });
  });

  it("ignores text in the middle of a word", () => {
    const rows = matchCategorySuggestions({
      query: "tea",
      categories: CATEGORY_DEFINITIONS,
      chipTranslations: { restaurants: { name: "Restaurant", terms: ["steak house"] } },
      sublabel: "",
    });
    expect(rows.map((row) => row.id)).not.toContain("category-restaurants");
  });

  it.each([
    ["Kita", "kindergartens", "Kita"],
    ["petrol stations", "fuel", "petrol station"],
    ["werkst", "car_repair", "Werkstatt"],
    ["kneipen", "bars", "Bars & Kneipen"],
  ])("finds a category by the everyday word %s", (query, id, value) => {
    const [row] = matchCategorySuggestions({
      query,
      categories: CATEGORY_DEFINITIONS.map((category) =>
        category.id === "bars" ? { ...category, name: "Bars & Kneipen" } : category,
      ),
      integrationCategories: [{ id: "fuel", label: "Gas Stations" }],
      sublabel: "",
    });
    expect(row).toMatchObject({ id: `category-${id}`, searchMatch: { value } });
  });

  it("does not take a slip of an everyday word for another", () => {
    const options = { categories: CATEGORY_DEFINITIONS, sublabel: "" };
    expect(matchCategorySuggestions({ query: "Hölle", ...options })).toEqual([]);
    expect(matchCategorySuggestions({ query: "stand", ...options })).toEqual([]);
  });

  it("keeps a street before the category that only a word of another language names", () => {
    const query = "Strand";
    const london: [number, number] = [-0.12, 51.51];
    const street = place("street", "Strand", [-0.1201, 51.511], {
      type: "street",
      provider: "geocoder",
    });
    const ranked = (name: string) =>
      rankWithProviders(
        {
          categories: matchCategorySuggestions({
            query,
            categories: CATEGORY_DEFINITIONS,
            chipTranslations: { beaches: { name, terms: [] } },
            sublabel: "",
          }),
          places: [street],
        },
        { query, proximity: london, zoom: 13 },
      ).map((row) => row.id);
    expect(ranked("Beach")).toEqual(["street", "category-beaches"]);
    expect(ranked("Strand")).toEqual(["category-beaches", "street"]);
  });

  it.each(["theater", "Theaters"])(
    "puts the kind of place named %s before one with it as a term",
    (query) => {
      const categories = matchCategorySuggestions({
        query,
        categories: CATEGORY_DEFINITIONS,
        chipTranslations: { cinemas: { name: "Cinema", terms: ["movie", "theater"] } },
        sublabel: "",
      });
      const theater: PresetMatch = {
        id: "amenity/theatre",
        name: "Theater",
        tags: { amenity: "theatre" },
        matchedOn: "alias",
        matchedValue: query,
      };
      const places = presetSuggestionRows([theater], "");
      expect(rankAutocompleteRows({ categories, places }, { query }).map((row) => row.id)).toEqual([
        "category-preset:amenity/theatre",
        "category-cinemas",
      ]);
    },
  );

  it("lets an integration category own a built-in id", () => {
    const rows = matchCategorySuggestions({
      query: "park",
      categories: CATEGORY_DEFINITIONS,
      integrationCategories: [{ id: "parking", label: "Parking", iconPath: "M0" }],
      sublabel: "",
    });
    expect(rows.filter((row) => row.id === "category-parking")).toEqual([
      expect.objectContaining({ iconPath: "M0" }),
    ]);
  });

  it("finds an integration category through its localized search terms", () => {
    const rows = matchCategorySuggestions({
      query: "tanke",
      categories: CATEGORY_DEFINITIONS,
      integrationCategories: [{ id: "fuel", label: "Gas Stations" }],
      chipTranslations: { fuel: { name: "Tankstelle", terms: ["tankstelle", "tanke"] } },
      sublabel: "",
    });
    expect(rows).toEqual([expect.objectContaining({ id: "category-fuel", label: "Tankstelle" })]);
  });

  it("finds the snake_case translation of a kebab-case integration category", () => {
    const rows = matchCategorySuggestions({
      query: "ladestation",
      categories: CATEGORY_DEFINITIONS,
      integrationCategories: [{ id: "ev-charging", label: "EV Charging" }],
      chipTranslations: { ev_charging: { name: "Ladestation", terms: ["ladestation"] } },
      sublabel: "",
    });
    expect(rows).toEqual([expect.objectContaining({ id: "category-ev-charging" })]);
  });
});

describe("matchRecentSearches", () => {
  it("matches word starts and leaves out the query itself", () => {
    expect(
      matchRecentSearches(["Berlin Hauptbahnhof", "hauptbahnhof", "Bahnhofstraße"], "hauptbahnhof"),
    ).toEqual([
      { id: "recent:berlin hauptbahnhof", label: "Berlin Hauptbahnhof", type: "recent_search" },
    ]);
  });
});

describe("enterAction", () => {
  const AACHEN: [number, number] = [6.084, 50.775];
  const at = (query: string, proximity: [number, number] = BERLIN, zoom = 14) => ({
    query,
    proximity,
    zoom,
  });
  const area = (
    id: string,
    label: string,
    coordinates: [number, number],
    rawCategory: string,
  ): AutocompleteResult => ({ id, label, coordinates, type: "region", rawCategory });
  const decide = (places: AutocompleteResult[], context: ReturnType<typeof at>, extra = {}) =>
    enterAction(rankWithProviders({ places, ...extra }, context), context);

  it("opens a place the text names, counting a square and its station as one", () => {
    const action = decide(
      [
        area("square", "Alexanderplatz", [13.4132, 52.5219], "place/square"),
        place("station", "Alexanderplatz", [13.4115, 52.5219], {
          rawCategory: "railway/station",
        }),
      ],
      at("alexanderpl"),
    );
    expect(action).toMatchObject({ kind: "open", row: { label: "Alexanderplatz" } });
  });

  it("searches the area when several nearby places answer as well", () => {
    // A chain's branches.
    expect(
      decide(
        [
          place("a1", "Aldi", [13.39, 52.51], { rawCategory: "shop/supermarket" }),
          place("a2", "Aldi", [13.42, 52.53], { rawCategory: "shop/supermarket" }),
        ],
        at("aldi"),
      ),
    ).toEqual({ kind: "search", weak: false });
    // A word many names start with.
    expect(
      decide(
        [
          place("v1", "Vegang", [13.41, 52.53], { rawCategory: "amenity/restaurant" }),
          place("v2", "Vegan Haus", [13.42, 52.54], { rawCategory: "amenity/restaurant" }),
        ],
        at("vegan"),
      ),
    ).toEqual({ kind: "search", weak: false });
  });

  it("keeps the choice between two shops of the same name a short walk apart", () => {
    const branches = distinctBusinesses as AutocompleteResult[];
    const context = at("REWE", [13.4025, 52.52]);
    expect(decide(branches, context)).toEqual({ kind: "search", weak: false });
    expect(decide(branches, context, { brands: [brand("Q123", "REWE", "here")] })).toMatchObject({
      kind: "open",
      row: { type: "brand" },
    });
  });

  it.each([
    ["shop/mall", "amenity/parking"],
    ["amenity/hospital", "building/hospital"],
    ["leisure/park", "leisure/playground"],
  ])("opens the %s even with a nearby %s of the same name", (primary, secondary) => {
    const rows = [
      place("osm:1", "Westend", BERLIN, { rawCategory: primary }),
      place("osm:2", "Westend", [13.406, 52.52], { rawCategory: secondary }),
    ];
    expect(decide(rows, at("Westend", BERLIN))).toMatchObject({
      kind: "open",
      row: { id: "osm:1" },
    });
  });

  it("opens a notable place also returned by a geocoder, locally or from afar", () => {
    const colosseum: [number, number] = [12.492, 41.8902];
    const rows = [
      place("wikidata:Q10285", "Colosseum", colosseum, { ids: { wikidata: "Q10285" }, fame: 0.9 }),
      place("maptiler:poi.123", "Colosseum", [12.4925, 41.8902], {
        ids: { wikidata: "Q10285" },
        rawCategory: "architecture",
        fame: 0.8,
      }),
    ];
    expect(decide(rows, at("Colosseum", colosseum))).toMatchObject({ kind: "open" });
    expect(decide(rows, at("Colosseum", BERLIN))).toMatchObject({ kind: "open" });
  });

  it("counts a notable theatre and its geocoder row together unless their identities disagree", () => {
    const theatre = place("wikidata:Q123", "City Theatre", BERLIN, {
      ids: { wikidata: "Q123" },
      fame: 0.34,
    });
    const geocoder = place("nominatim:way:2", "City Theatre", [13.406, 52.52], {
      rawCategory: "amenity/theatre",
      importance: 0.36,
    });
    const context = at("City Theatre", BERLIN);
    expect(decide([theatre, geocoder], context)).toMatchObject({ kind: "open" });
    expect(decide([theatre, { ...geocoder, ids: { wikidata: "Q456" } }], context)).toMatchObject({
      kind: "search",
    });
  });

  it("counts a landmark and the stop named after it as one destination", () => {
    const rows = [
      place("gate", "Brandenburger Tor", [13.3777, 52.5163], { rawCategory: "historic/monument" }),
      place("stop", "Brandenburger Tor", [13.381, 52.5163], { rawCategory: "railway/station" }),
    ];
    expect(decide(rows, at("Brandenburger Tor"))).toMatchObject({ kind: "open" });
  });

  it("opens the chain when its branches tie and it trades in the map's country", () => {
    const branches = [
      place("a1", "Aldi", [13.39, 52.51], { rawCategory: "shop/supermarket" }),
      place("a2", "Aldi", [13.42, 52.53], { rawCategory: "shop/supermarket" }),
    ];
    expect(
      decide(branches, at("aldi"), { brands: [brand("Q125054", "Aldi", "here")] }),
    ).toMatchObject({ kind: "open", row: { type: "brand" } });
    expect(decide(branches, at("aldi"), { brands: [brand("Q1", "Aldi", "elsewhere")] })).toEqual({
      kind: "search",
      weak: false,
    });
  });

  it("never opens an obscure namesake far away", () => {
    const hamlets = [
      area("no", "Vegan", [9.7, 59.3], "place/hamlet"),
      area("us", "Vegan", [-84.0, 34.8], "place/hamlet"),
    ];
    // Something nearby starts with the word: search here.
    expect(
      decide(
        [...hamlets, place("v", "Veganland", [6.15, 50.86], { rawCategory: "amenity/fast_food" })],
        at("vegan", AACHEN),
      ),
    ).toEqual({ kind: "search", weak: false });
    // Nothing nearby: show what there is.
    expect(decide(hamlets, at("vegan", AACHEN))).toEqual({ kind: "choose" });
  });

  // Representative results from Tachyon with German addresses and worldwide towns.
  it("asks before opening an exact local namesake of a prominent region", () => {
    const dueren: [number, number] = [6.4832, 50.8054];
    const restaurant = place("restaurant", "Tokyo", [6.48319, 50.80545], {
      rawCategory: "amenity/restaurant",
      sublabel: "Tokyo, Düren, Germany",
    });
    const city = area("city", "Tokyo", [139.76389, 35.67686], "place/province");
    const rows = [restaurant, city];
    expect(decide(rows, at("tokyo", dueren, 13))).toEqual({ kind: "choose" });
    expect(decide(rows, at("tokyo", AACHEN, 13))).toMatchObject({
      kind: "open",
      row: { id: "city" },
    });
    expect(decide(rows, at("Tokyo Düren", dueren, 13))).toMatchObject({
      kind: "open",
      row: { id: "restaurant" },
    });
    const neighbourhood = area("nearby", "Tokyo", dueren, "place/suburb");
    expect(enterAction([restaurant, neighbourhood], at("Tokyo", dueren, 13))).toMatchObject({
      kind: "open",
      row: { id: "restaurant" },
    });
    expect(decide([restaurant], at("Tokyo", dueren, 13))).toMatchObject({
      kind: "open",
      row: { id: "restaurant" },
    });
  });

  it("keeps distant namesakes selectable even when only one is within trip reach", () => {
    const model = place("artwork", "Eiffelturm", [7.96858, 52.34511], {
      rawCategory: "tourism/artwork",
    });
    const tower = place("tower", "Eiffelturm", [2.2945, 48.85826], {
      rawCategory: "man_made/tower",
    });
    expect(decide([model, tower], at("eiffelturm", AACHEN, 13))).toEqual({ kind: "choose" });
    expect(decide([model, tower], at("eiffelturm", [2.29, 48.86], 13))).toMatchObject({
      kind: "open",
      row: { id: "tower" },
    });
  });

  it("asks which of several equally famous places far away is meant", () => {
    expect(
      decide(
        [
          area("il", "Springfield", [-89.65, 39.8], "place/city"),
          area("mo", "Springfield", [-93.29, 37.21], "place/city"),
        ],
        at("springfield"),
      ),
    ).toEqual({ kind: "choose" });
  });

  it("opens a famous place over a namesake far less known", () => {
    // Big Ben in London over the volcano of that name; the Louvre over a bar.
    expect(
      decide(
        [
          place("ben", "Big Ben", [-0.1246, 51.5007], { fame: 0.81 }),
          place("volcano", "Big Ben", [73.5, -53.1], { fame: 0.52 }),
        ],
        at("big ben"),
      ),
    ).toMatchObject({ kind: "open", row: { id: "ben" } });
    expect(
      decide(
        [
          place("museum", "Louvre", [2.336, 48.861], { fame: 0.89 }),
          place("bar", "Louvre", [13.36, 52.5]),
        ],
        at("louvre"),
      ),
    ).toMatchObject({ kind: "open", row: { id: "museum" } });
  });

  it("counts places a short walk apart as one destination, whatever they are called", () => {
    // The Brandenburg Gate and the station named after it are not alternatives.
    expect(
      decide(
        [
          place("gate", "Brandenburg Gate", [13.3777, 52.5163], {
            fame: 0.76,
            searchMatch: {
              kind: "name",
              value: "Brandenburger Tor",
              normalized: "brandenburger tor",
            },
          }),
          place("station", "Berlin Brandenburger Tor station", [13.3811, 52.5169], {
            fame: 0.45,
            searchMatch: {
              kind: "name",
              value: "Brandenburger Tor",
              normalized: "brandenburger tor",
            },
          }),
        ],
        at("brandenburger tor"),
      ),
    ).toMatchObject({ kind: "open", row: { id: "gate" } });
  });

  it("opens a famous city far away, not rivalled by its own airport", () => {
    expect(
      decide(
        [
          area("koeln", "Köln", [6.96, 50.94], "place/city"),
          place("cgn", "Cologne Bonn Airport", [7.14, 50.87], {
            rawCategory: "aeroway/aerodrome",
            importance: 0.9,
            searchMatch: { kind: "name", value: "Köln", normalized: "koln" },
          }),
        ],
        at("köln"),
      ),
    ).toMatchObject({ kind: "open", row: { label: "Köln" } });
  });

  it("opens an address with the house number typed, wherever it is", () => {
    expect(
      decide(
        [{ ...place("h", "Hauptstraße 5, Köln", [6.96, 50.94]), type: "address" }],
        at("hauptstraße 5 köln"),
      ),
    ).toMatchObject({ kind: "open" });
  });

  it("opens a category or other shortcut the text names", () => {
    const context = at("coffee");
    expect(enterAction(rankWithProviders({ categories: [cafes] }, context), context)).toEqual({
      kind: "open",
      row: cafes,
    });
  });

  it("leaves a weak match to the geocoder and the area search", () => {
    expect(
      decide([place("b", "Einstein", BERLIN, { sublabel: "Unter den Linden 42" })], at("linden")),
    ).toEqual({ kind: "search", weak: true });
    expect(enterAction([], at("anything"))).toEqual({ kind: "search", weak: true });
  });
});

describe("exact category aliases", () => {
  const match = (query: string, categories = CATEGORY_DEFINITIONS) =>
    matchCategorySuggestions({ query, categories, sublabel: "Category" });

  it.each([
    ["Farmácia", "pharmacies"],
    ["PHARMACIE", "pharmacies"],
    ["supermarche", "supermarkets"],
    ["スーパーマーケット", "supermarkets"],
    ["Kawiarnia", "cafes"],
    ["喫茶店", "cafes"],
    ["CAFFÈ", "cafes"],
  ])("matches the complete name %s locally", (query, id) => {
    expect(match(query)).toContainEqual(
      expect.objectContaining({
        id: `category-${id}`,
        searchMatch: expect.objectContaining({ kind: "explicit_alias" }),
      }),
    );
  });

  it.each([
    "farm",
    "farmac",
    "Farmacia García",
    "カフェ Berlin",
    "Apteka 12",
    "Via Farmacia 3",
    "cafetería",
  ])("does not add an extra category for %s", (query) => {
    expect(match(query).map((row) => row.id)).not.toContain("category-pharmacies");
    expect(match(query).map((row) => row.id)).not.toContain("category-cafes");
  });

  it("respects availability, private rows, shared category IDs and recent search boundaries", () => {
    const query = "apteka";
    expect(match(query, [])).toEqual([]);
    const categories = matchCategorySuggestions({
      query,
      categories: CATEGORY_DEFINITIONS,
      integrationCategories: [{ id: "pharmacies", label: "Pharmacy" }],
      sublabel: "",
    });
    expect(categories).toHaveLength(1);
    const saved = place("saved", "Apteka", BERLIN);
    const recents = matchRecentSearches(["Apteka", "Farmacia"], query);
    expect(recents).toEqual([]);
    expect(rankAutocompleteRows({ saved: [saved], categories, recents }, { query })[0]).toBe(saved);
  });

  it("keeps the narrower exact German supermarket preset when it is offered", () => {
    const query = "supermarkt";
    const categories = matchCategorySuggestions({
      query,
      categories: CATEGORY_DEFINITIONS,
      chipTranslations: { supermarkets: { name: "Supermarkt", terms: [] } },
      sublabel: "",
    });
    const narrow = preset("shop/supermarket", "Supermarkt");
    const rows = rankAutocompleteRows({ categories, places: [narrow] }, { query });
    expect(rows).toEqual([narrow]);
    expect(enterAction(rows, { query })).toEqual({ kind: "open", row: narrow });
  });
});

function referenceMatchCategorySuggestions({
  query,
  categories,
  integrationCategories = [],
  chipTranslations = {},
  sublabel,
}: CategoryMatchInput): AutocompleteResult[] {
  const pq = prepareQuery(query);
  const normalizedQuery = pq.normalized;
  if (!normalizedQuery) return [];
  const rows = new Map<string, AutocompleteResult>();
  const queryLength = pq.normalized.length;

  for (const category of [...integrationCategories, ...categories]) {
    const rowId = `category-${category.id}`;
    if (rows.has(rowId)) continue;
    const translation =
      chipTranslations[category.id] ?? chipTranslations[category.id.replaceAll("-", "_")];
    const names = [translation?.name, category.name, category.label];
    const terms = translation?.terms ?? [];
    const words = categoryWords(category.id);
    const named =
      nameInFull(normalizedQuery, [...names, ...terms]) ??
      exactCategoryAlias(category.id, normalizedQuery);
    const inFull = named ?? nameInFull(normalizedQuery, words);
    const startedWords = words.filter((word) =>
      normalizeSearchTerm(word).startsWith(normalizedQuery),
    );
    let best: { value: string; score: number; normalized?: string } | undefined;
    if (!inFull) {
      const consider = (value: string, isTerm: boolean) => {
        let normalized: string | undefined;
        if (isTerm) {
          normalized = normalizeSearchTerm(value);
          if (queryLength < normalized.length * 0.5) return;
        }
        const score = textMatchScoreForLabel("category", value, undefined, pq);
        if (score >= 0.7 && (!best || score > best.score)) {
          best = { value, score, normalized };
        }
      };
      for (const value of names) if (value) consider(value, false);
      for (const value of [...terms, ...startedWords]) consider(value, true);
    }
    const value = inFull ?? best?.value;
    if (!value) continue;
    rows.set(rowId, {
      id: rowId,
      label: translation?.name || category.name || category.label,
      sublabel,
      type: "category",
      iconPath: category.iconPath,
      searchMatch: {
        kind: named ? "explicit_alias" : "name",
        value,
        normalized: inFull ? normalizedQuery : (best?.normalized ?? normalizeSearchTerm(value)),
      },
    });
  }
  return [...rows.values()];
}

describe("matchCategorySuggestions differential parity and mutation safety", () => {
  const integrationCategories = [
    { id: "fuel", label: "Gas Stations", name: "Tankstellen" },
    { id: "ev-charging", label: "EV Charging", name: "Ladestationen" },
    { id: "parking", label: "Parking", name: "Parken", iconPath: "M0" },
  ];

  const chipTranslations: Record<string, ChipTranslation> = {
    restaurants: { name: "Restaurants", terms: ["gaststatte", "essen", "lokal", "bistro"] },
    hotels: { name: "Hotels", terms: ["unterkunft", "pension", "motel", "lodging"] },
    cafes: { name: "Cafés", terms: ["coffee", "espresso", "kaffee", "bistro"] },
    pharmacies: { name: "Apotheken", terms: ["apotheke", "pharmacy", "chemist"] },
    bars: { name: "Bars & Kneipen", terms: ["kneipe", "pub", "cocktail", "drinks"] },
    supermarkets: { name: "Supermärkte", terms: ["supermarkt", "grocery", "lebensmittel"] },
    bakeries: { name: "Bäckereien", terms: ["backerei", "brot", "bakery", "pastry"] },
    hospitals: { name: "Krankenhäuser", terms: ["krankenhaus", "klinik", "notaufnahme"] },
    doctors: { name: "Ärzte & Kliniken", terms: ["arzt", "praxis", "hausarzt", "clinic"] },
    dentists: { name: "Zahnärzte", terms: ["zahnarzt", "dental"] },
    museums: { name: "Museen", terms: ["museum", "galerie", "exhibition"] },
    cinemas: { name: "Kinos", terms: ["kino", "movie", "theater"] },
    parking: { name: "Parken", terms: ["parkplatz", "parkhaus", "car park"] },
    fuel: { name: "Tankstellen", terms: ["tankstelle", "tanke", "gas station", "petrol"] },
    ev_charging: { name: "Ladestationen", terms: ["ladestation", "ladesaule", "ev charger"] },
    beaches: { name: "Strände", terms: ["strand", "beach"] },
  };

  const queries = [
    "",
    " ",
    "a",
    "b",
    "c",
    "d",
    "e",
    "f",
    "g",
    "h",
    "k",
    "m",
    "p",
    "r",
    "s",
    "t",
    "w",
    "z",
    "ca",
    "caf",
    "cafe",
    "café",
    "cafes",
    "coff",
    "coffee",
    "coffee shop",
    "esp",
    "espresso",
    "ap",
    "apo",
    "apoth",
    "apotheke",
    "apotheken",
    "pharm",
    "pharmacy",
    "pharmacie",
    "park",
    "parks",
    "parken",
    "parkplatz",
    "parking",
    "parking lot",
    "tank",
    "tanke",
    "tankstelle",
    "tankstellen",
    "gas",
    "gas station",
    "petrol",
    "petrol stations",
    "lade",
    "ladestation",
    "ev",
    "ev charg",
    "ev charger",
    "charging",
    "bar",
    "bars",
    "pub",
    "pubs",
    "kneip",
    "kneipe",
    "kneipen",
    "bars & kneipen",
    "rest",
    "restaurant",
    "restaurants",
    "gast",
    "gaststätte",
    "essen",
    "places to eat",
    "hot",
    "hotel",
    "hotels",
    "unterkunft",
    "accomm",
    "places to stay",
    "mus",
    "museum",
    "museums",
    "museen",
    "galer",
    "galerie",
    "kino",
    "kinos",
    "cinema",
    "cinemas",
    "movie",
    "theater",
    "theaters",
    "bäck",
    "bäcker",
    "bäckerei",
    "bäckereien",
    "bak",
    "bakery",
    "bakeries",
    "brot",
    "arzt",
    "ärzte",
    "doctor",
    "doctors",
    "clinic",
    "clinics",
    "praxis",
    "hausarzt",
    "zahn",
    "zahnarzt",
    "zahnärzte",
    "dent",
    "dentist",
    "dentists",
    "krank",
    "krankenhaus",
    "krankenhäuser",
    "klinik",
    "hospital",
    "hospitals",
    "notaufnahme",
    "bank",
    "banks",
    "banken",
    "sparkasse",
    "atm",
    "atms",
    "geldautomat",
    "cash",
    "super",
    "supermarkt",
    "supermärkte",
    "supermarket",
    "supermarkets",
    "grocery",
    "supermarché",
    "werk",
    "werkst",
    "werkstatt",
    "auto",
    "car repair",
    "mechanic",
    "kita",
    "kitas",
    "kinder",
    "kindergarten",
    "schule",
    "schulen",
    "school",
    "schwimm",
    "schwimmbad",
    "pool",
    "freibad",
    "hallenbad",
    "fris",
    "friseur",
    "frisör",
    "barber",
    "hair",
    "hairdresser",
    "strand",
    "strände",
    "beach",
    "beaches",
    "buch",
    "buchhandlung",
    "book",
    "bookstore",
    "wc",
    "klo",
    "toilet",
    "toilets",
    "restroom",
    "aed",
    "aeds",
    "defib",
    "defibrillator",
    "caffe",
    "caffè",
    "カフェ",
    "喫茶店",
    "apteka",
    "farmacia",
    "supermercado",
    "bio",
    "tea",
    "steak",
    "stand",
    "hölle",
    "berlin",
    "alexanderplatz",
    "xyzzy",
    "restaurnt",
    "pharmcy",
    "bäckerie",
    "xafe",
  ];

  it("matches reference implementation across 190+ queries with and without chipTranslations", () => {
    for (const query of queries) {
      const baseInput: CategoryMatchInput = {
        query,
        categories: CATEGORY_DEFINITIONS,
        integrationCategories,
        sublabel: "Category",
      };
      expect(matchCategorySuggestions(baseInput), `no-translations: ${query}`).toEqual(
        referenceMatchCategorySuggestions(baseInput),
      );

      const translatedInput: CategoryMatchInput = { ...baseInput, chipTranslations };
      expect(matchCategorySuggestions(translatedInput), `with-translations: ${query}`).toEqual(
        referenceMatchCategorySuggestions(translatedInput),
      );
    }
  });

  it("handles 4-letter first-char fuzzy edge case and in-place mutation of translations", () => {
    const customCategories = [{ id: "c1", label: "Cafe Safe", showInChipBar: false, iconPath: "" }];
    expect(
      matchCategorySuggestions({
        query: "xafe",
        categories: customCategories,
        sublabel: "Category",
      }),
    ).toEqual(
      referenceMatchCategorySuggestions({
        query: "xafe",
        categories: customCategories,
        sublabel: "Category",
      }),
    );

    const mutableTranslation: ChipTranslation = { name: "Kaffee", terms: ["espresso"] };
    const translations = { cafes: mutableTranslation };
    const cats = CATEGORY_DEFINITIONS.filter((c) => c.id === "cafes");

    expect(
      matchCategorySuggestions({
        query: "latte",
        categories: cats,
        chipTranslations: translations,
        sublabel: "Category",
      }),
    ).toEqual([]);

    mutableTranslation.terms.push("latte");
    expect(
      matchCategorySuggestions({
        query: "latte",
        categories: cats,
        chipTranslations: translations,
        sublabel: "Category",
      }),
    ).toEqual(
      referenceMatchCategorySuggestions({
        query: "latte",
        categories: cats,
        chipTranslations: translations,
        sublabel: "Category",
      }),
    );

    mutableTranslation.name = "Kaffeehaus";
    expect(
      matchCategorySuggestions({
        query: "kaffeehaus",
        categories: cats,
        chipTranslations: translations,
        sublabel: "Category",
      }),
    ).toEqual(
      referenceMatchCategorySuggestions({
        query: "kaffeehaus",
        categories: cats,
        chipTranslations: translations,
        sublabel: "Category",
      }),
    );
  });
});
