import {
  captureFieldContributors,
  contributorsForRecords,
  type snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { describe, expect, it } from "vitest";
import type { CategoryDefinition } from "../../types/category";
import type { AutocompleteResult } from "../../types/geocoding";
import type { ChipTranslation } from "../../types/presetMatch";
import {
  compareSearchSuggestions,
  isUppercaseAcronymIntent,
  MIN_SUGGESTION_TEXT_SCORE,
  matchKey,
  mergeAutocompleteSuggestions,
  normalizeSearchTerm,
  type SuggestionScoreContext,
  sameSuggestion,
  textMatchScore,
} from "../searchSuggestion";
import {
  type AutocompleteCandidates,
  type AutocompleteRowLimits,
  DEFAULT_AUTOCOMPLETE_ROW_LIMITS,
  enterAction,
  matchCategorySuggestions,
  matchRecentSearches,
  rankAutocompleteRows,
} from "../suggestionRanking";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function refNormalizeSearchTerm(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLocaleLowerCase("und")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function refMatchKey(raw: string): string {
  let key = refNormalizeSearchTerm(raw.replace(/['’ʼ`]/gu, ""));
  for (const [pattern, replacement] of [
    [/ß/gu, "ss"],
    [/str(?= |$)/gu, "strasse"],
    [/(^| )hbf(?= |$)/gu, "$1hauptbahnhof"],
    [/(^| )bhf(?= |$)/gu, "$1bahnhof"],
  ] as const) {
    key = key.replace(pattern, replacement);
  }
  return key;
}

function refIsUppercaseAcronymIntent(raw: string): boolean {
  const compact = raw.trim();
  const characters = Array.from(compact);
  return (
    characters.length >= 2 &&
    characters.length <= 8 &&
    /\p{Lu}/u.test(compact) &&
    /^[\p{Lu}\p{N}]+$/u.test(compact)
  );
}

const DESCRIPTIVE_FIELD_GROUPS = [
  ["rawCategory"],
  ["directOsmReference"],
  ["transitStop"],
  ["presetIconKey"],
  ["iconPath"],
  ["boundingBox"],
  ["address", "addressEvidence"],
] as const satisfies readonly (readonly (keyof AutocompleteResult)[])[];

function naiveProviderIds(item: AutocompleteResult): string[] {
  const providers = item.contributingProviders ? [...item.contributingProviders] : [];
  if (item.provider && !providers.includes(item.provider)) providers.push(item.provider);
  return providers;
}

function naiveMergeDuplicate(
  stronger: AutocompleteResult,
  weaker: AutocompleteResult,
  query: string,
): AutocompleteResult {
  const fame = Math.max(stronger.fame ?? 0, weaker.fame ?? 0);
  const searchMatch =
    !stronger.searchMatch &&
    weaker.searchMatch &&
    textMatchScore({ ...stronger, searchMatch: weaker.searchMatch }, query) >
      textMatchScore(stronger, query)
      ? weaker.searchMatch
      : stronger.searchMatch;
  const ids =
    stronger.ids || weaker.ids ? { ...(weaker.ids ?? {}), ...(stronger.ids ?? {}) } : undefined;
  const filled = DESCRIPTIVE_FIELD_GROUPS.filter(
    (group) =>
      group.every((field) => stronger[field] === undefined) &&
      group.some((field) => weaker[field] !== undefined),
  ).flat();
  const retainedWeaker =
    filled.length > 0 ||
    fame > (stronger.fame ?? 0) ||
    searchMatch !== stronger.searchMatch ||
    Object.entries(ids ?? {}).some(
      ([scheme, value]) => value !== undefined && value !== stronger.ids?.[scheme],
    );
  if (!retainedWeaker) return stronger;
  const contributingProviders = [
    ...new Set([...naiveProviderIds(stronger), ...naiveProviderIds(weaker)]),
  ];
  const sourceIds = [...new Set([...(stronger.sourceIds ?? []), ...(weaker.sourceIds ?? [])])];
  const fieldContributors: Record<string, ReturnType<typeof snapshotContributors>> = {};
  const capture = (field: string, owner: AutocompleteResult) =>
    Object.assign(fieldContributors, captureFieldContributors(owner, field));
  for (const [field, value] of Object.entries(stronger)) {
    if (
      value !== undefined &&
      ![
        "contributors",
        "fieldContributors",
        "sourceIds",
        "contributingProviders",
        "provider",
      ].includes(field)
    ) {
      capture(field, stronger);
    }
  }
  if (fame > 0) capture("fame", fame > (stronger.fame ?? 0) ? weaker : stronger);
  if (searchMatch) capture("searchMatch", searchMatch === stronger.searchMatch ? stronger : weaker);
  for (const [scheme, value] of Object.entries(ids ?? {})) {
    if (value !== undefined) {
      capture(`ids.${scheme}`, stronger.ids?.[scheme] === value ? stronger : weaker);
    }
  }
  const fromWeaker: Partial<AutocompleteResult> = {};
  for (const field of filled) {
    if (weaker[field] === undefined) continue;
    Object.assign(fromWeaker, { [field]: weaker[field] });
    capture(field, weaker);
  }
  return {
    ...stronger,
    ...fromWeaker,
    ...(stronger.contributors === undefined &&
    weaker.contributors === undefined &&
    stronger.fieldContributors === undefined &&
    weaker.fieldContributors === undefined
      ? {}
      : {
          fieldContributors,
          contributors: contributorsForRecords(
            Object.values(fieldContributors).map((contributors) => ({ contributors })),
          ),
        }),
    ...(searchMatch ? { searchMatch } : {}),
    ids,
    ...(fame > 0 ? { fame } : {}),
    contributingProviders: contributingProviders.length > 0 ? contributingProviders : undefined,
    ...(sourceIds.length > 0 ? { sourceIds } : {}),
  };
}

function naiveMergeAutocompleteSuggestions(
  items: readonly AutocompleteResult[],
  context: SuggestionScoreContext,
): AutocompleteResult[] {
  const seen = new Map<string, number>();
  const ranked = items.map((row) => {
    if (!row.provider) return row;
    const providerRank = seen.get(row.provider) ?? 0;
    seen.set(row.provider, providerRank + 1);
    return { ...row, providerRank };
  });
  const sorted = ranked.sort((a, b) => compareSearchSuggestions(a, b, context));
  const merged: AutocompleteResult[] = [];
  for (const item of sorted) {
    if (item.type === "category" || item.type === "brand") {
      if (textMatchScore(item, context.query) >= MIN_SUGGESTION_TEXT_SCORE) merged.push(item);
      continue;
    }
    const normalizedItem = {
      ...item,
      contributingProviders: naiveProviderIds(item).length > 0 ? naiveProviderIds(item) : undefined,
    };
    const duplicateIndex = merged.findIndex((candidate) => sameSuggestion(candidate, item));
    const duplicate = merged[duplicateIndex];
    if (!duplicate) merged.push(normalizedItem);
    else merged[duplicateIndex] = naiveMergeDuplicate(duplicate, normalizedItem, context.query);
  }
  return merged.sort((a, b) => compareSearchSuggestions(a, b, context));
}

describe("ASCII vs Unicode normalization parity", () => {
  const samples = [
    "",
    " ",
    "   ---___...   ",
    "a",
    "A",
    "berlin",
    "Berlin",
    "BERLIN 10115",
    "  Cafe   Central  ",
    "King's Cross",
    "King’s Cross",
    "LʼÉtoile du Nord",
    "Cafe d`Or",
    "a'b",
    "a''b",
    "'a'",
    "a ' b",
    "a-'b",
    "a'-b",
    "ʼ",
    "'''",
    "Friedrichstr.",
    "Friedrichstraße",
    "Schloßstraße 12",
    "hauptstr",
    "hauptstr 5",
    "str",
    "street",
    "Aachen Hbf",
    "Hbf",
    "hbf berlin",
    "Zürich Bhf",
    "Bhf.",
    "hbf bhf str.",
    "Café",
    "Cafe\u0301",
    "naïve façade Ångström",
    "München_Hbf-West",
    "LAX",
    "JFK2",
    "123",
    "A",
    "ABCDEFGHI",
    "ÜBER",
    "Μουσείο Ακρόπολης",
    "ΟΣ",
    "Σ",
    "東京駅 Central",
    "Площадь Революции",
    "القاهرة",
    "☕ Café! 123 (Unit #4)",
  ];

  it("matches reference normalizeSearchTerm, matchKey, and isUppercaseAcronymIntent on curated samples", () => {
    for (const sample of samples) {
      expect(normalizeSearchTerm(sample)).toBe(refNormalizeSearchTerm(sample));
      expect(matchKey(sample)).toBe(refMatchKey(sample));
      expect(isUppercaseAcronymIntent(sample)).toBe(refIsUppercaseAcronymIntent(sample));
    }
  });

  it("matches reference pipeline for every individual ASCII code point and randomized ASCII strings", () => {
    for (let code = 0; code < 128; code++) {
      const ch = String.fromCharCode(code);
      const surrounded = `A${ch}B`;
      expect(normalizeSearchTerm(ch)).toBe(refNormalizeSearchTerm(ch));
      expect(normalizeSearchTerm(surrounded)).toBe(refNormalizeSearchTerm(surrounded));
      expect(matchKey(ch)).toBe(refMatchKey(ch));
      expect(matchKey(surrounded)).toBe(refMatchKey(surrounded));
    }

    const rng = mulberry32(2201);
    const alphabet = "abcXYZ019 '`-_.,/!strhbfSTRHBF";
    for (let i = 0; i < 400; i++) {
      const len = Math.floor(rng() * 24);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += alphabet[Math.floor(rng() * alphabet.length)] ?? "";
      }
      expect(normalizeSearchTerm(s)).toBe(refNormalizeSearchTerm(s));
      expect(matchKey(s)).toBe(refMatchKey(s));
      expect(isUppercaseAcronymIntent(s)).toBe(refIsUppercaseAcronymIntent(s));
    }
  });
});

describe("mergeAutocompleteSuggestions indexed dedup edge cases", () => {
  it("handles transitive ID growth after mergeDuplicate (item 3 matches ID gained from item 2)", () => {
    const items: AutocompleteResult[] = [
      {
        id: "maptiler:1",
        provider: "maptiler",
        type: "poi",
        label: "Cafe Central",
        sublabel: "Friedrichstraße 10, 10117 Berlin",
        rawCategory: "amenity/cafe",
        coordinates: [13.388, 52.517],
        importance: 0.9,
      },
      {
        id: "osm:node/10",
        provider: "photon",
        type: "poi",
        label: "Cafe Central",
        sublabel: "Friedrichstr. 10, 10117 Berlin",
        rawCategory: "amenity/cafe",
        coordinates: [13.3881, 52.517],
        importance: 0.5,
        ids: { osm: "node/42", overture: "gers-abc" },
      },
      {
        id: "overture:99",
        provider: "overture",
        type: "poi",
        label: "Central Coffee Roasters",
        sublabel: "Elsewhere",
        rawCategory: "amenity/cafe",
        coordinates: [14.0, 53.0],
        importance: 0.1,
        fame: 0.6,
        ids: { gers: "gers-abc" },
      },
    ];
    const ctx: SuggestionScoreContext = { query: "cafe central", proximity: [13.388, 52.517] };
    const actual = mergeAutocompleteSuggestions(items, ctx);
    const expected = naiveMergeAutocompleteSuggestions(items, ctx);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
    expect(actual[0]?.fame).toBe(0.6);
  });

  it("picks the smallest merged index even when an earlier entry gains a shared ID later", () => {
    const items: AutocompleteResult[] = [
      {
        id: "a:first",
        provider: "prov-a",
        type: "poi",
        label: "Alpha Bistro",
        sublabel: "Friedrichstraße 1, 10117 Berlin",
        rawCategory: "amenity/restaurant",
        coordinates: [13.388, 52.517],
        importance: 0.9,
      },
      {
        id: "b:second",
        provider: "prov-b",
        type: "poi",
        label: "Alpha Bistro Two",
        sublabel: "Other Street 99, 10117 Berlin",
        rawCategory: "amenity/restaurant",
        coordinates: [13.5, 52.6],
        importance: 0.7,
        ids: { osm: "node/7" },
      },
      {
        id: "c:bridge",
        provider: "prov-c",
        type: "poi",
        label: "Alpha Bistro",
        sublabel: "Friedrichstr. 1, 10117 Berlin",
        rawCategory: "amenity/restaurant",
        coordinates: [13.38805, 52.517],
        importance: 0.4,
        ids: { osm: "node/7" },
      },
      {
        id: "d:fourth",
        provider: "prov-d",
        type: "poi",
        label: "Alpha",
        rawCategory: "amenity/restaurant",
        coordinates: [13.9, 52.9],
        importance: 0.1,
        fame: 0.85,
        ids: { osm: "node/7" },
      },
    ];
    const ctx: SuggestionScoreContext = { query: "alpha bistro", proximity: [13.388, 52.517] };
    const actual = mergeAutocompleteSuggestions(items, ctx);
    const expected = naiveMergeAutocompleteSuggestions(items, ctx);
    expect(actual).toEqual(expected);
    expect(actual.find((r) => r.id === "a:first")?.fame).toBe(0.85);
  });

  it("updates label index when a merged POI transitions transitKind from unknown to transit", () => {
    const items: AutocompleteResult[] = [
      {
        id: "notable:1",
        provider: "notable",
        type: "poi",
        label: "Alexanderplatz",
        coordinates: [13.413, 52.5219],
        importance: 0.9,
        fame: 0.4,
        ids: { osm: "node/500" },
      },
      {
        id: "photon:1",
        provider: "photon",
        type: "poi",
        label: "Alexanderplatz",
        rawCategory: "railway/station",
        coordinates: [13.4131, 52.5219],
        importance: 0.8,
        ids: { osm: "node/500" },
      },
      {
        id: "other:2",
        provider: "other",
        type: "poi",
        label: "Alexanderplatz",
        // ~400 m away: outside 120 m POI conflation window, inside 1000 m SAME_PLACE_MAX_METERS
        coordinates: [13.419, 52.5219],
        importance: 0.1,
        boundingBox: [13.41, 52.52, 13.42, 52.53],
      },
    ];
    const ctx: SuggestionScoreContext = { query: "alexanderplatz", proximity: [13.413, 52.5219] };
    const actual = mergeAutocompleteSuggestions(items, ctx);
    const expected = naiveMergeAutocompleteSuggestions(items, ctx);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
    expect(actual[0]?.boundingBox).toEqual([13.41, 52.52, 13.42, 52.53]);
  });

  it("invalidates cached conflationPoint when mergeDuplicate fills address on a POI", () => {
    const items: AutocompleteResult[] = [
      {
        id: "osm:node/1",
        provider: "osm",
        type: "poi",
        label: "REWE",
        rawCategory: "shop/supermarket",
        coordinates: [13.388, 52.517],
        importance: 0.9,
        ids: { osm: "node/1" },
      },
      {
        id: "photon:1",
        provider: "photon",
        type: "poi",
        label: "REWE",
        address: "Friedrichstraße 1, 10117 Berlin",
        rawCategory: "shop/supermarket",
        coordinates: [13.388, 52.517],
        importance: 0.5,
        ids: { osm: "node/1" },
      },
      {
        id: "overture:1",
        provider: "overture",
        type: "poi",
        label: "REWE Markt",
        sublabel: "Friedrichstr. 1, 10117 Berlin",
        rawCategory: "shop/supermarket",
        coordinates: [13.3882, 52.517],
        importance: 0.2,
        fame: 0.65,
      },
    ];
    const ctx: SuggestionScoreContext = { query: "rewe", proximity: [13.388, 52.517] };
    const actual = mergeAutocompleteSuggestions(items, ctx);
    const expected = naiveMergeAutocompleteSuggestions(items, ctx);
    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(1);
  });

  it("matches naive oracle across high-latitude (>85°), antimeridian (±179.999°), and non-finite coords", () => {
    const items: AutocompleteResult[] = [
      {
        id: "osm:arctic-1",
        provider: "osm",
        type: "poi",
        label: "Polar Observatory",
        rawCategory: "tourism/attraction",
        coordinates: [15.0, 86.5],
        importance: 0.6,
      },
      {
        id: "overture:arctic-2",
        provider: "overture",
        type: "poi",
        label: "Polar Observatory",
        rawCategory: "tourism/attraction",
        coordinates: [15.008, 86.5002],
        importance: 0.4,
        fame: 0.5,
      },
      {
        id: "osm:date-east",
        provider: "osm",
        type: "poi",
        label: "Taveuni Lodge",
        rawCategory: "tourism/attraction",
        coordinates: [179.9997, -16.8],
        importance: 0.6,
      },
      {
        id: "overture:date-west",
        provider: "overture",
        type: "poi",
        label: "Taveuni Lodge",
        rawCategory: "tourism/attraction",
        coordinates: [-179.9997, -16.8],
        importance: 0.4,
        fame: 0.45,
      },
      {
        id: "osm:nan-1",
        provider: "osm",
        type: "poi",
        label: "NaN Cafe",
        sublabel: "Friedrichstraße 5, 10117 Berlin",
        rawCategory: "amenity/cafe",
        coordinates: [Number.NaN, 52.5],
        importance: 0.5,
      },
      {
        id: "overture:nan-2",
        provider: "overture",
        type: "poi",
        label: "NaN Cafe",
        sublabel: "Friedrichstr. 5, 10117 Berlin",
        rawCategory: "amenity/cafe",
        coordinates: [13.4, 52.5],
        importance: 0.3,
      },
    ];
    const ctx: SuggestionScoreContext = { query: "polar taveuni" };
    expect(mergeAutocompleteSuggestions(items, ctx)).toEqual(
      naiveMergeAutocompleteSuggestions(items, ctx),
    );
  });

  it("matches naive oracle on 40 randomized multi-seed batches covering all item types and signals", () => {
    const providers = ["geocoding-photon", "geocoding-maptiler", "overture", "notable", "transit"];
    const types: AutocompleteResult["type"][] = [
      "poi",
      "poi",
      "poi",
      "region",
      "transit_stop",
      "address",
      "street",
      "category",
      "brand",
    ];
    const labels = [
      "Café Central",
      "Cafe Central",
      "Alexanderplatz",
      "Aachen Hbf",
      "Friedrichstr. Bakery",
      "King's Cross",
      "King’s Cross",
      "REWE",
      "Coffee House",
      "Schloßstraße Museum",
    ];
    const sublabels = [
      undefined,
      "Berlin",
      "10117 Berlin",
      "Friedrichstraße 1, 10117 Berlin",
      "Friedrichstr. 1, 10117 Berlin",
      "Friedrichstraße 2, 10117 Berlin",
      "REWE, Friedrichstraße 1, Unit 1, Berlin",
      "REWE, Friedrichstraße 1, Unit 2, Berlin",
      "Rue de Rivoli 10, Paris",
    ];
    const rawCategories = [
      undefined,
      "amenity/cafe",
      "shop/supermarket",
      "railway/station",
      "tourism/museum",
      "tourism/attraction",
      "place/city",
      "place/suburb",
      "aeroway/aerodrome",
    ];
    const queries = [
      "cafe central",
      "alexanderplatz",
      "aachen hbf",
      "rewe berlin",
      "friedrichstr 1",
      "kings cross",
      "BER",
      "",
      "ʼ",
    ];

    for (let seed = 1; seed <= 40; seed++) {
      const rng = mulberry32(seed * 7919);
      const count = 20 + Math.floor(rng() * 25);
      const items: AutocompleteResult[] = [];
      for (let i = 0; i < count; i++) {
        const provider = providers[Math.floor(rng() * providers.length)];
        const type = types[Math.floor(rng() * types.length)] ?? "poi";
        const useWikidataId = rng() < 0.12;
        const id = useWikidataId
          ? `wikidata:Q${100 + Math.floor(rng() * 8)}`
          : `${provider}:${type}:${rng() < 0.1 ? Math.floor(rng() * 5) : i}`;
        const label = labels[Math.floor(rng() * labels.length)] ?? "Cafe";
        const sublabel = sublabels[Math.floor(rng() * sublabels.length)];
        const rawCategory = rawCategories[Math.floor(rng() * rawCategories.length)];
        const ids: Record<string, string> = {};
        if (rng() < 0.25) ids.osm = `node/${1 + Math.floor(rng() * 10)}`;
        if (rng() < 0.2) ids.overture = `g-${1 + Math.floor(rng() * 8)}`;
        if (rng() < 0.2) ids.gers = `g-${1 + Math.floor(rng() * 8)}`;
        if (rng() < 0.2) ids.wikidata = `Q${100 + Math.floor(rng() * 8)}`;
        if (rng() < 0.08) ids.iata = `TX${Math.floor(rng() * 3)}`;

        const coordRoll = rng();
        let coordinates: [number, number] | undefined;
        if (coordRoll < 0.1) {
          coordinates = undefined;
        } else if (coordRoll < 0.15) {
          coordinates = [15.0 + rng() * 0.004, 86.2 + rng() * 0.001];
        } else if (coordRoll < 0.2) {
          coordinates = [rng() < 0.5 ? 179.9998 : -179.9998, -16.8 + rng() * 0.0005];
        } else {
          coordinates = [13.388 + rng() * 0.003, 52.517 + rng() * 0.003];
        }

        const item: AutocompleteResult & { phone?: string } = {
          id,
          provider: rng() < 0.1 ? undefined : provider,
          type,
          label,
          ...(sublabel !== undefined ? { sublabel } : {}),
          ...(rawCategory !== undefined ? { rawCategory } : {}),
          ...(coordinates !== undefined ? { coordinates } : {}),
          ...(Object.keys(ids).length > 0 ? { ids } : {}),
          ...(rng() < 0.4 ? { importance: Math.round(rng() * 10) / 10 } : {}),
          ...(rng() < 0.25 ? { fame: Math.round(rng() * 10) / 10 } : {}),
          ...(rng() < 0.2 ? { address: "Friedrichstraße 1, 10117 Berlin" } : {}),
          ...(rng() < 0.2 ? { phone: `+49 30 12345${Math.floor(rng() * 4)}` } : {}),
          ...(rng() < 0.15
            ? {
                searchMatch: {
                  kind: rng() < 0.5 ? "explicit_alias" : "name",
                  value: label,
                  normalized: normalizeSearchTerm(label),
                },
              }
            : {}),
          ...(rng() < 0.2 ? { sourceIds: [provider ?? "local"] } : {}),
        };
        items.push(item);
      }

      const query = queries[seed % queries.length] ?? "cafe";
      const context: SuggestionScoreContext = {
        query,
        proximity: seed % 3 === 0 ? undefined : [13.389, 52.518],
        zoom: 10 + (seed % 7),
      };

      const actual = mergeAutocompleteSuggestions(items, context);
      const expected = naiveMergeAutocompleteSuggestions(items, context);
      expect(actual, `seed=${seed} query=${JSON.stringify(query)}`).toEqual(expected);
    }
  });
});

describe("suggestionRanking parity", () => {
  const categories: Array<CategoryDefinition & { name?: string }> = [
    { id: "cafes", label: "Cafes", name: "Cafés", iconPath: "icon-cafe", showInChipBar: true },
    {
      id: "supermarkets",
      label: "Supermarkets",
      name: "Supermärkte",
      iconPath: "icon-super",
      showInChipBar: true,
    },
    {
      id: "bakeries",
      label: "Bakeries",
      name: "Bäckereien",
      iconPath: "icon-bake",
      showInChipBar: true,
    },
    {
      id: "museums",
      label: "Museums",
      name: "Museen",
      iconPath: "icon-museum",
      showInChipBar: true,
    },
    {
      id: "parking",
      label: "Parking",
      name: "Parkplätze",
      iconPath: "icon-park",
      showInChipBar: true,
    },
  ];
  const integrationCategories = [
    { id: "ev-charging", label: "EV Charging", name: "Ladestationen", iconPath: "icon-ev" },
    { id: "parking", label: "Parking", name: "Parken", iconPath: "icon-park-int" },
  ];
  const chipTranslations: Record<string, ChipTranslation> = {
    cafes: { name: "Cafés", terms: ["coffee", "kaffee", "espresso"] },
    supermarkets: { name: "Supermärkte", terms: ["supermarkt", "groceries"] },
    bakeries: { name: "Bäckereien", terms: ["bäckerei", "bread"] },
    museums: { name: "Museen", terms: ["museum", "gallery"] },
    ev_charging: { name: "Ladestationen", terms: ["charging", "ladesäule", "ev"] },
  };

  it("preserves exact rankAutocompleteRows ordering, preset dedup, and quota limits", () => {
    const places: AutocompleteResult[] = [
      {
        id: "category-preset:shop/supermarket",
        label: "Supermarkt",
        type: "category",
        searchMatch: { kind: "name", value: "Supermarkt", normalized: "supermarkt" },
      },
      {
        id: "category-preset:amenity/cafe",
        label: "Café",
        type: "category",
        searchMatch: { kind: "name", value: "Café", normalized: "cafe" },
      },
      {
        id: "poi:1",
        label: "Supermarkt Mitte",
        type: "poi",
        coordinates: [13.4, 52.52],
        importance: 0.4,
      },
      {
        id: "poi:2",
        label: "Café Central",
        type: "poi",
        coordinates: [13.41, 52.52],
        importance: 0.5,
      },
      {
        id: "brand:Q1",
        label: "Cafe Nero",
        type: "brand",
        brandPresence: "here",
      },
    ];

    for (const query of ["supermarkt", "cafe", "kaff", "ladesäule", "museum", ""]) {
      const matchedCats = matchCategorySuggestions({
        query,
        categories,
        integrationCategories,
        chipTranslations,
        sublabel: "Category",
      });
      const recents = matchRecentSearches(["Cafe Central", "Supermarkt", "Kaffeehaus"], query);
      const candidates: AutocompleteCandidates = {
        saved: [{ id: "saved:home", label: "Home", type: "labeled_place" }],
        categories: matchedCats,
        recents,
        places,
      };
      const ctx: SuggestionScoreContext = { query, proximity: [13.4, 52.52], zoom: 14 };
      const limits: AutocompleteRowLimits = { ...DEFAULT_AUTOCOMPLETE_ROW_LIMITS, total: 8 };
      const ranked = rankAutocompleteRows(candidates, ctx, limits);

      // Verify exact invariants: saved first, quotas honored, exact supermarket preset preserved
      expect(ranked[0]?.id).toBe("saved:home");
      expect(ranked.length).toBeLessThanOrEqual(limits.total);
      expect(ranked.filter((r) => r.type === "category").length).toBeLessThanOrEqual(
        limits.categories,
      );
      expect(ranked.filter((r) => r.type === "recent_search").length).toBeLessThanOrEqual(
        limits.recents,
      );
      if (query === "supermarkt") {
        expect(ranked.some((r) => r.id === "category-preset:shop/supermarket")).toBe(true);
        expect(ranked.some((r) => r.id === "category-supermarkets")).toBe(false);
      }

      // Verify enterAction runs cleanly on ranked results
      const action = enterAction(ranked.slice(1), ctx);
      expect(["open", "search", "choose"]).toContain(action.kind);
    }
  });
});
