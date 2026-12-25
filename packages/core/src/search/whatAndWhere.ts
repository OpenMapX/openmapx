import { isTransitRawCategory } from "../hooks/transit/transitEligibility";
import type { AutocompleteResult } from "../types/geocoding";
import { exactCategoryAlias } from "./categoryAliases";
import { CATEGORY_WORDS } from "./categoryWords";
import {
  CONFIDENT_TEXT_SCORE,
  isPlaceRow,
  isRailwayStationCategory,
  matchKey,
  normalizeSearchTerm,
  prominence,
  type SuggestionScoreContext,
  textMatchScore,
  tripReach,
} from "./searchSuggestion";
import { isPlausibleDestination } from "./suggestionRanking";

/** A category as the search box knows it: `name` is its label in the app's language. */
export interface NamedCategory {
  id: string;
  label: string;
  name?: string;
}

/** A search for a kind of place somewhere: "Apotheke in der Nähe von Köln". */
export interface WhatAndWhere {
  categoryId: string;
  /** The place as typed, or null for the area on the map ("Apotheke in der Nähe"). */
  where: string | null;
  /**
   * An article typed before the place. Search engines find nothing for "the
   * Louvre", so it is left out of `where`, but it may belong to the name: The Hague.
   */
  article?: string;
  /** Whether a preposition says that a place follows, rather than the order of the words alone. */
  explicit: boolean;
}

/** The longest names a category goes by, in words: "public toilet", "EV Charging Station". */
const MAX_CATEGORY_WORDS = 3;
/** Fewer letters start too many places to look one up. */
const MIN_PLACE_LENGTH = 3;

/** Said instead of a place, before or after the category. Written as `normalizeSearchTerm` leaves them. */
const HERE = [
  "in der nahe",
  "in der naehe",
  "in meiner nahe",
  "in meiner naehe",
  "in meiner umgebung",
  "hier",
  "nearby",
  "near me",
  "near here",
  "around me",
  "around here",
  "close by",
];

/** Prepositions that only a place follows. */
const PLACE_PREPOSITIONS = [
  ...["in der nahe", "in der naehe", "in der umgebung", "nahe"].flatMap((near) =>
    ["", " von", " vom", " des", " der"].map((of) => near + of),
  ),
  "rund um",
  "um",
  "bei",
  "in",
  "near",
  "near to",
  "close to",
  "next to",
  "around",
  "at",
];
/** Prepositions that names of businesses are full of too: "Hotel am Markt", "Café im Park". */
const NAME_PREPOSITIONS = ["am", "an der", "im", "beim", "auf", "auf der"];
const ARTICLES = new Set(["the", "der", "die", "das", "den", "dem"]);

const phrases = (list: readonly string[]) =>
  list.map((phrase) => phrase.split(" ")).sort((a, b) => b.length - a.length);
const HERE_PHRASES = phrases(HERE);
const PREPOSITION_PHRASES = [
  ...phrases(PLACE_PREPOSITIONS).map((words) => ({ words, explicit: true })),
  ...phrases(NAME_PREPOSITIONS).map((words) => ({ words, explicit: false })),
];

/** Words no place's name ends in. */
const LINKING_WORDS = new Set([
  ...ARTICLES,
  ...[...PLACE_PREPOSITIONS, ...NAME_PREPOSITIONS].map((p) => p.slice(p.lastIndexOf(" ") + 1)),
]);

/** "Tankstelle an der Route" asks for stops on the way, not for a place called Route. */
const ON_THE_WAY = /(^| )(route|strecke|way|itineraire)$/u;

const startsWith = (words: readonly string[], phrase: readonly string[]) =>
  phrase.length <= words.length && phrase.every((word, i) => words[i] === word);

/**
 * The category a phrase names in full, singular or plural; its start or a loose
 * tag is not enough. The phrase is written as `normalizeSearchTerm` leaves it.
 */
export function categoryNamed(
  phrase: string,
  categories: readonly NamedCategory[],
): string | undefined {
  if (!phrase) return undefined;
  const names = (name: string) => {
    const known = normalizeSearchTerm(name);
    return known !== "" && [known, `${known}s`].includes(phrase) ? true : known === `${phrase}s`;
  };
  return categories.find(({ id, label, name }) => {
    // Integration ids are kebab-case ("ev-charging"); the words are keyed in snake_case.
    const words = CATEGORY_WORDS[id.replaceAll("-", "_")] ?? [];
    // "Bars & Kneipen" goes by either half.
    const shown = [name, label].flatMap((text) => (text ? [text, ...text.split(/[&/()]/u)] : []));
    return [...shown, ...words].some(names) || exactCategoryAlias(id, phrase) !== undefined;
  })?.id;
}

/** What is left of the words around the category once the preposition is taken off. */
function placeAfterPreposition(words: readonly string[], normalized: readonly string[]) {
  const preposition = PREPOSITION_PHRASES.find((phrase) => startsWith(normalized, phrase.words));
  const from = preposition?.words.length ?? 0;
  const article = preposition && ARTICLES.has(normalized[from] ?? "") ? words[from] : undefined;
  const start = article ? from + 1 : from;
  return {
    where: words.slice(start).join(" "),
    ...(article ? { article } : {}),
    key: normalized.slice(start).join(" "),
    explicit: preposition?.explicit ?? false,
  };
}

/**
 * Reads a category and a place out of the typed text, in either order, or
 * null when it is not plainly that. The category is only taken whole and from
 * the edge of the text, and every other word has to belong to the place, so
 * nothing typed is dropped. Whether the place exists is for `findWhere`.
 * `named` finds the category a phrase names, as `categoryNamed` does.
 */
export function splitWhatAndWhere(
  query: string,
  named: (phrase: string) => string | undefined,
): WhatAndWhere | null {
  const words = query.split(/[\s,;]+/u).filter((word) => normalizeSearchTerm(word));
  const normalized = words.map(normalizeSearchTerm);
  if (words.length < 2) return null;

  for (const here of HERE_PHRASES) {
    const last = normalized.length - here.length;
    const what = startsWith(normalized, here)
      ? normalized.slice(here.length)
      : last >= 0 && startsWith(normalized.slice(last), here)
        ? normalized.slice(0, last)
        : undefined;
    if (!what) continue;
    const categoryId = named(what.join(" "));
    return categoryId ? { categoryId, where: null, explicit: true } : null;
  }

  for (let size = Math.min(MAX_CATEGORY_WORDS, words.length - 1); size > 0; size--) {
    const splits = [
      { what: [0, size], rest: [size, words.length] },
      { what: [words.length - size, words.length], rest: [0, words.length - size] },
    ] as const;
    for (const { what, rest } of splits) {
      const categoryId = named(normalized.slice(...what).join(" "));
      if (!categoryId) continue;
      const { key, ...place } = placeAfterPreposition(
        words.slice(...rest),
        normalized.slice(...rest),
      );
      if (key.length < MIN_PLACE_LENGTH || named(key)) continue;
      // "Hotel am Park" is a name, not parks around "Hotel am".
      if (LINKING_WORDS.has(key.slice(key.lastIndexOf(" ") + 1)) || ON_THE_WAY.test(key)) continue;
      return { categoryId, ...place };
    }
  }
  return null;
}

/**
 * How far around its centre a settlement is searched, by the rank its
 * `class/value` category ends in. Larger areas are left out, since no view of
 * the map covers a state, and so are administrative boundaries and islands,
 * whose size the category does not tell.
 */
const AREA_RADIUS_METRES: Readonly<Record<string, number>> = {
  city: 4_000,
  municipality: 3_000,
  town: 2_500,
  borough: 1_500,
  suburb: 1_500,
  village: 1_500,
  district: 1_500,
  municipal_district: 1_500,
  quarter: 1_000,
  neighbourhood: 1_000,
  hamlet: 1_000,
  locality: 1_000,
};
const PLACE_RADIUS_METRES = 1_000;
const SQUARE = "place/square";
/** What providers file as an area although it is a spot to search near: a square, a lake, a park. */
const SPOT_CATEGORY = /^(place\/square|(natural|landuse|leisure)\/.+)$/u;

/** Rank of a town, which people mean from anywhere; below it a place has to be near the map. */
const TOWN_PROMINENCE = 0.6;
/** Within about twice the distance of a day trip from the map (see `tripReach`). */
const WITHIN_REACH = 0.3;
/** Fame at which a landmark is known beyond its town. */
const LANDMARK_FAME = 0.3;

/** The place a category is searched around. */
export interface FoundWhere {
  row: AutocompleteResult;
  /** Whether the place is a settlement to search in, rather than a spot to search near. */
  area: boolean;
  radiusMetres: number;
}

/** How far around its centre a settlement reaches, or undefined for other rows. */
export function areaRadius(
  row: Pick<AutocompleteResult, "type" | "rawCategory">,
): number | undefined {
  if (row.type !== "region" || row.rawCategory?.startsWith("boundary/")) return undefined;
  return AREA_RADIUS_METRES[row.rawCategory?.split("/").pop() ?? ""];
}

/** Whether a category can be searched at the row: it has a position, and no unknown extent. */
function isSearchable(row: AutocompleteResult): boolean {
  if (!isPlaceRow(row) || !row.coordinates) return false;
  if (row.type !== "region" || areaRadius(row) !== undefined) return true;
  return SPOT_CATEGORY.test(row.rawCategory ?? "");
}

/** Whether the text is the row's full name, with or without words of its address, in any order. */
function isNamedInFull(row: AutocompleteResult, where: string): boolean {
  if (textMatchScore(row, where) >= 1) return true;
  if (row.type !== "region") return false;
  const typed = matchKey(where).split(" ");
  const label = matchKey(row.label).split(" ");
  const context = new Set([...label, ...matchKey(row.sublabel ?? "").split(" ")]);
  return label.every((word) => typed.includes(word)) && typed.every((word) => context.has(word));
}

/**
 * Whether a place is one people name to say where, without a preposition:
 * towns, stations and landmarks. "Café Einstein" does not look for cafés near
 * a school of that name, nor "Hotel Adler" for hotels in a district of Sochi.
 */
function saysWhere(row: AutocompleteResult, context: SuggestionScoreContext): boolean {
  const near = tripReach(row, context) >= WITHIN_REACH;
  if (row.rawCategory === SQUARE) return near;
  if (row.type === "region") {
    // "köln ehrenfeld" says itself where Ehrenfeld is.
    const located =
      matchKey(context.query).split(" ").length > matchKey(row.label).split(" ").length;
    const meant = near || located || prominence(row) >= TOWN_PROMINENCE;
    return meant && areaRadius(row) !== undefined;
  }
  if (isRailwayStationCategory(row.rawCategory) || (row.fame ?? 0) >= LANDMARK_FAME) return true;
  return (
    near &&
    (row.type === "transit_stop" ||
      row.rawCategory === "tourism/attraction" ||
      Boolean(row.rawCategory && isTransitRawCategory(row.rawCategory)))
  );
}

/** Whether the text starts the place's name; a slip is only allowed for a settlement. */
function startsName(row: AutocompleteResult, where: string): boolean {
  const score = textMatchScore(row, where);
  return row.type === "region" ? score >= CONFIDENT_TEXT_SCORE : score > CONFIDENT_TEXT_SCORE;
}

/**
 * The place meant by the words beside the category, out of the suggestions for
 * them, best first. Without a preposition only a place named in full counts;
 * after one, any place does, and the start of its name is enough.
 */
export function findWhere(
  rows: readonly AutocompleteResult[],
  { where, article, explicit }: { where: string; article?: string; explicit: boolean },
  map: Omit<SuggestionScoreContext, "query">,
): FoundWhere | undefined {
  const places = rows.filter(isSearchable);
  // With its article first: "in Den Haag" means Den Haag, not Haag.
  const names = article ? [`${article} ${where}`, where] : [where];
  const first = (means: (row: AutocompleteResult, name: string) => boolean) =>
    names.flatMap((name) => places.find((row) => means(row, name)) ?? [])[0];
  const row =
    first(
      (place, name) =>
        isNamedInFull(place, name) && (explicit || saysWhere(place, { ...map, query: name })),
    ) ??
    (explicit
      ? first(
          (place, name) =>
            startsName(place, name) && isPlausibleDestination(place, { ...map, query: name }),
        )
      : undefined);
  if (!row) return undefined;
  const radiusMetres = areaRadius(row);
  return {
    row,
    area: radiusMetres !== undefined,
    radiusMetres: radiusMetres ?? PLACE_RADIUS_METRES,
  };
}

/** Whether the text is the row's name, apart from a town it repeats: "Hotel Berlin, Berlin". */
function isCalled(row: AutocompleteResult, query: string): boolean {
  if (textMatchScore(row, query) >= 1) return true;
  const typed = matchKey(query);
  const label = matchKey(row.label);
  const typedWords = typed.split(" ");
  return label.startsWith(`${typed} `) && label.split(" ").every((w) => typedWords.includes(w));
}

/**
 * The ranked rows with the row that searches the category at the place: first,
 * but behind saved places and behind a place the text names outright, such as
 * the Hotel Berlin in Berlin.
 */
export function placeCategoryAnswer(
  rows: readonly AutocompleteResult[],
  answer: AutocompleteResult,
  context: SuggestionScoreContext,
  categories: readonly NamedCategory[],
): AutocompleteResult[] {
  const named = rows.findIndex(
    (row) =>
      isPlaceRow(row) &&
      isCalled(row, context.query) &&
      isPlausibleDestination(row, context) &&
      categoryNamed(normalizeSearchTerm(row.label), categories) === undefined,
  );
  // Saved places lead the list, so counting them finds the last one.
  const saved = rows.filter((row) => row.type === "labeled_place").length;
  const at = Math.max(named + 1, saved);
  const others = (part: readonly AutocompleteResult[]) => part.filter(({ id }) => id !== answer.id);
  return [...others(rows.slice(0, at)), answer, ...others(rows.slice(at))];
}
