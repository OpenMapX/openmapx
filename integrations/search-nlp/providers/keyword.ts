import {
  CATEGORY_DEFINITIONS,
  categoriesToFilter,
  categoryNamed,
  type FilterSelector,
  facetsForCategory,
  type NamedCategory,
  normalizeSearchTerm,
  splitWhatAndWhere,
  type TagPredicate,
  validateOverpassFilter,
} from "@openmapx/core";
import { cuisineNamed, getPresetById, presetNamed } from "@openmapx/presets";
import type { NlpProvider, SearchIntent } from "../types";
import {
  ATTRIBUTES,
  BEST,
  HOURS,
  NEAREST,
  OPEN_NOW,
  REQUEST,
  UNCHECKED_EXTRA,
  UNCHECKED_QUALITY,
  UNCHECKED_TIME,
  WANTED,
} from "./keyword-phrases";

/** Categories that integrations add to search, by the preset their places are tagged as. */
const INTEGRATION_CATEGORIES: Readonly<Record<string, string>> = {
  fuel: "amenity/fuel",
  ev_charging: "amenity/charging_station",
};
const CATEGORIES: readonly NamedCategory[] = [
  ...CATEGORY_DEFINITIONS,
  { id: "fuel", label: "Gas Stations" },
  { id: "ev_charging", label: "EV Charging" },
];
const FOOD_PRESET =
  /^amenity\/(?:bar|biergarten|cafe|fast_food|food_court|pub|restaurant)(?:\/|$)/u;
/** Longer texts are no searches, and trying every way to read them takes time. */
const MAX_WORDS = 20;
/** In "Berlin with a pool" the place ends before it. */
const WITH = / (?:with|mit) /iu;
const ALTERNATIVES = new Set(["or", "and", "oder", "und"]);

/** The category or else the preset a phrase names. */
function kindNamed(phrase: string): string | undefined {
  return WANTED[phrase] ?? categoryNamed(phrase, CATEGORIES) ?? presetNamed(phrase);
}

function selectorsOf(kind: string): FilterSelector[] {
  const category = categoriesToFilter([kind], {});
  if (category) return category.selectors;
  const tags = getPresetById(INTEGRATION_CATEGORIES[kind] ?? kind)?.tags ?? {};
  return [{ tags: Object.entries(tags).map(([key, value]) => ({ key, op: "=", value })) }];
}

const servesFood = (kind: string) =>
  FOOD_PRESET.test(kind) || facetsForCategory(kind).some(({ id }) => id === "cuisine");

interface KindsAndPlace {
  kinds: string[];
  /** The place to search around, null for "nearby", undefined when nothing says where. */
  where?: string | null;
}

/** Reads "cafés", "cafés or bakeries" and "cafés near the Louvre"; nothing else may be left. */
function kindsAndPlace(words: readonly string[]): KindsAndPlace | undefined {
  const text = words.join(" ");
  const kind = kindNamed(normalizeSearchTerm(text));
  if (kind) return { kinds: [kind] };
  const split = splitWhatAndWhere(text, kindNamed);
  // Without a preposition the rest may as well be a name: "Café Einstein".
  if (split && (split.where === null || (split.explicit && !WITH.test(split.where))))
    return { kinds: [split.categoryId], where: split.where };
  const or = words.findIndex((word) => ALTERNATIVES.has(normalizeSearchTerm(word)));
  const first = or > 0 && kindNamed(normalizeSearchTerm(words.slice(0, or).join(" ")));
  const rest = first ? kindsAndPlace(words.slice(or + 1)) : undefined;
  return first && rest ? { ...rest, kinds: [first, ...rest.kinds] } : undefined;
}

/** The place that the words after a preposition name: "Burger King" in "cheap cafés near Burger King". */
function placeAtTheEnd(words: readonly string[]): string | undefined {
  // Stands in for the kind of place, which may still have other words around it.
  const kind = "x";
  for (const i of words.keys()) {
    const split = splitWhatAndWhere([kind, ...words.slice(i + 1)].join(" "), (phrase) =>
      phrase === kind ? kind : undefined,
    );
    if (split?.explicit && split.where) return split.where;
  }
  return undefined;
}

/** The words of a search, from which each condition takes the ones that say it. */
class Words {
  constructor(public left: string[]) {}

  /**
   * Takes the words a pattern matches, and returns those of its group `what`.
   * They have to be whole words as typed: the "free" in "alcohol-free" is none.
   */
  take(pattern: RegExp): string | undefined {
    const keys = this.left.map(normalizeSearchTerm);
    const match = pattern.exec(keys.join(" "));
    const what = match?.indices?.groups?.what;
    if (!match || !what) return undefined;
    const starts = keys.map((_, i) => keys.slice(0, i).join(" ").length + (i > 0 ? 1 : 0));
    const from = starts.indexOf(match.index + (match[0].startsWith(" ") ? 1 : 0));
    const end = match.index + match[0].length;
    const to = keys.findIndex((key, i) => (starts[i] ?? 0) + key.length === end);
    if (from < 0 || to < 0) return undefined;
    const wordAt = (offset: number) => starts.findLastIndex((start) => start <= offset);
    const taken = this.left.slice(wordAt(what[0]), wordAt(what[1] - 1) + 1).join(" ");
    this.left = this.left.filter((_, i) => i < from || i > to);
    return taken;
  }

  /**
   * Takes the first word that names a cuisine: "italienische", "pizza". The name
   * of the place keeps its words: "near Burger King" does not ask for burgers.
   */
  takeCuisine(place?: string | null): string | undefined {
    const size = place ? place.split(" ").length : 0;
    const from = this.left.findIndex((_, i) => this.left.slice(i, i + size).join(" ") === place);
    for (const [i, word] of this.left.entries()) {
      if (from >= 0 && i >= from && i < from + size) continue;
      const cuisine = cuisineNamed(normalizeSearchTerm(word));
      if (!cuisine) continue;
      this.left = this.left.filter((_, at) => at !== i);
      return cuisine;
    }
    return undefined;
  }
}

/**
 * Understands a search only when every word of it does something: it names a
 * kind of place, a condition or a place to search around. A word left over is
 * probably part of a name, which the search by name finds: "Café Central".
 */
function understand(query: string): Omit<SearchIntent, "confidence" | "explanation"> | undefined {
  const words = new Words(query.split(/[\s,;]+/u).filter((word) => normalizeSearchTerm(word)));
  if (words.left.length > MAX_WORDS) return undefined;
  for (const pattern of REQUEST) words.take(pattern);

  const hours = HOURS.find(([pattern]) => words.take(pattern) !== undefined)?.[1];
  const unchecked: string[] = [];
  const time = words.take(UNCHECKED_TIME);
  if (time) unchecked.push(time);
  const openNow = !hours && !time && words.take(OPEN_NOW) !== undefined;

  const require: TagPredicate[] = ATTRIBUTES.filter(
    ([pattern]) => words.take(pattern) !== undefined,
  ).map(([, predicate]) => predicate);
  const nearest = words.take(NEAREST) !== undefined;
  const best = words.take(BEST) !== undefined;
  // "Pizza or burgers" names two kinds, "pizza near me" any place with that cuisine.
  let found = kindsAndPlace(words.left);
  const place = found ? found.where : placeAtTheEnd(words.left);
  const cuisine = found && found.kinds.length > 1 ? undefined : words.takeCuisine(place);
  if (cuisine) require.push({ key: "cuisine", op: "~", value: cuisine });

  // "Pizza in Köln" means the restaurants there, "emergency room" a hospital.
  const emergency = require.some(({ key }) => key === "emergency");
  const implied = cuisine ? "restaurant" : emergency ? "hospital" : undefined;
  const read = () =>
    kindsAndPlace(words.left) ?? (implied ? kindsAndPlace([implied, ...words.left]) : undefined);
  if (cuisine || !found) found = read();
  // One at a time: the cheap in "cheap hotels near Big Ben", but not the Big.
  for (const pattern of [UNCHECKED_QUALITY, UNCHECKED_QUALITY, UNCHECKED_EXTRA]) {
    const quality = found ? undefined : words.take(pattern);
    if (!quality) continue;
    unchecked.push(quality);
    found = read();
  }
  if (!found || (cuisine && !found.kinds.every(servesFood))) return undefined;

  const { kinds, where } = found;
  const selectors = new Map(
    kinds.flatMap(selectorsOf).map((selector) => [JSON.stringify(selector), selector]),
  );
  const filter = {
    selectors: [...selectors.values()],
    ...(require.length > 0 ? { require } : {}),
  };
  // A long list of kinds is more than the search takes.
  if (!validateOverpassFilter(filter).ok) return undefined;
  return {
    filter,
    spatial_constraint: where
      ? { type: "near_place", place_name: where }
      : { type: "current_view" },
    time_constraint: hours ?? (openNow ? { type: "open_now" } : null),
    sort_by: nearest ? "distance" : best ? "rating" : where === null ? "distance" : "relevance",
    unmapped_attributes: unchecked,
  };
}

export const keywordProvider: NlpProvider = {
  id: "keyword",
  label: "Keyword parser",
  cacheKey: "keyword:v3",
  isAi: false,
  requiresNetwork: false,
  cloudProcessors: [],
  async parseQuery(query: string): Promise<SearchIntent> {
    const understood = understand(query);
    // The search in its own words, so that it reads the same in every language.
    const explanation = query.trim();
    if (understood) return { ...understood, confidence: 0.6, explanation };
    return {
      filter: { selectors: [] },
      spatial_constraint: { type: "current_view" },
      time_constraint: null,
      sort_by: "relevance",
      unmapped_attributes: [],
      confidence: 0.2,
      explanation,
    };
  },
};
