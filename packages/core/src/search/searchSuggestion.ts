import {
  captureFieldContributors,
  contributorsForRecords,
  type snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { isTransitRawCategory } from "../hooks/transit/transitEligibility";
import {
  type ConflationPoint,
  DEFAULT_CONFLATION_THRESHOLDS,
  scoreConflationPair,
} from "../places/poiConflation";
import type { AutocompleteResult, SearchResult } from "../types/geocoding";
import type { LngLat } from "../types/geometry";
import type { SearchMatchKind } from "../types/searchSuggestion";
import { haversineDistance } from "../utils/coordinates";
import { parsePhones } from "../utils/geo-server";

const AIRPORT_RAW_CATEGORY = "aeroway/aerodrome";

const UNKNOWN_PROXIMITY_METERS = Number.MAX_SAFE_INTEGER;
/**
 * Spatial bound for mixed rows and non-POI destinations. Wide
 * enough that a station record from a rail operator, the OSM station node and
 * a timetable stop (which can sit several hundred metres apart on a large
 * station) collapse. POI pairs instead use the conflation windows.
 */
const SAME_PLACE_MAX_METERS = 1_000;
/**
 * Sources put a city's point kilometres apart: Wikidata has Tokyo in
 * Shinjuku, OpenStreetMap at the Imperial Palace, 7 km east. A famous city's
 * notable-places row joins a geocoder's row of the same name this far off.
 */
const SAME_CITY_MAX_METERS = 15_000;

/**
 * How well the typed text matches, before location is considered. Provider
 * evidence of an official code or alias typed out in full ranks above any
 * name; within names, the whole name beats its start, which beats a later
 * word, which beats a word of the address.
 */
const TEXT_SCORE = {
  exactCode: 1.4,
  exactExplicit: 1.3,
  exact: 1,
  /** A code typed in lower case, like a word ("lax"): meant, but less surely than a name. */
  codeAsWord: 0.9,
  prefix: 0.8,
  /** Every word typed starts a word of the name, one of them with a slip of one letter. */
  fuzzy: 0.75,
  wordPrefix: 0.7,
  acronym: 0.7,
  contextWordPrefix: 0.5,
  contains: 0.3,
  other: 0.15,
} as const;

/**
 * Text-only floor for rows the client adds itself (categories, chains, recent
 * searches): they must share a word start or at least a substring with the
 * query. Geocoder rows are kept below it — the provider may have matched a
 * typo the text check cannot see.
 */
export const MIN_SUGGESTION_TEXT_SCORE = TEXT_SCORE.contains;

/**
 * Text score at which a row may be what was meant without being picked: the
 * typed text is its name, starts its name, or starts it with one slip.
 */
export const CONFIDENT_TEXT_SCORE = TEXT_SCORE.fuzzy;

/** Text score of a row the typed words merely appear in, at word starts. */
export const WORD_MATCH_TEXT_SCORE = TEXT_SCORE.wordPrefix;

/**
 * Weights of the three parts of a row's score: text match + DISTANCE × nearby
 * credit + PROMINENCE × prominence. They add rather than multiply so that
 * fame still counts when everything is near (at country zoom, Frankfurt am
 * Main must beat a village called Frankfurt) and nearness still counts when a
 * name is only partly typed. The gap between an exact name and its start
 * (0.2) is smaller than a city's prominence share (0.8 × 0.9), so "paris"
 * from Berlin keeps Paris ahead of Paris Bar next door; and it is larger than
 * a county's (0.8 × 0.2), so "coffee" keeps nearby cafés ahead of a far
 * Coffee County.
 */
const DISTANCE_WEIGHT = 0.8;
const PROMINENCE_WEIGHT = 0.8;
const DEFAULT_ZOOM = 12;
/** Distance at which a place keeps half its nearby credit, at zoom 14. */
const HALF_CREDIT_KM_AT_Z14 = 5;
const MIN_HALF_CREDIT_KM = 1;
const MAX_HALF_CREDIT_KM = 5_000;
/** Non-area places are destinations for their prominence far less often than areas. */
const PLACE_PROMINENCE_SHARE = 0.35;
const AIRPORT_PROMINENCE_SHARE = 0.8;
/** An administrative area of unknown rank. */
const DEFAULT_AREA_PROMINENCE = 0.3;
/** A named point of a settlement that is not one itself: a square, a house, a postcode. */
const MINOR_PLACE_PROMINENCE = 0.1;
/**
 * A railway station is a destination in its own right, unlike a car park or
 * a taxi rank named after it ("hbf" in Aachen means the station). Kept below
 * the bar for being meant from anywhere, so a far namesake stays obscure.
 */
const STATION_PROMINENCE = 0.25;
const STATION_RAW_CATEGORIES = new Set([
  "railway/station",
  "railway/halt",
  "public/transport/station",
  "building/train/station",
  "train/station",
]);

/** Recognize railway categories from both OSM-style and MapTiler spellings. */
export function isRailwayStationCategory(category: string | undefined): boolean {
  return STATION_RAW_CATEGORIES.has(category?.trim().toLowerCase().replace(/[ _]+/g, "/") ?? "");
}

/** What OpenStreetMap maps with its `highway` key although nobody would call it a street. */
const HIGHWAY_PLACES = new Set(["bus_stop", "platform", "rest_area", "services"]);

/** The result type of an OpenStreetMap object by the tag that says what it is. */
export function osmResultType(key: string, value: string | undefined): SearchResult["type"] {
  if (key === "highway") return HIGHWAY_PLACES.has(value ?? "") ? "poi" : "street";
  // Geocoders file an address that is mapped on its own as a place.
  if (key === "place" && (value === "house" || value === "building")) return "address";
  if (key === "boundary" || key === "place" || key === "natural" || key === "landuse")
    return "region";
  return "poi";
}

/**
 * Weight of a provider's own order. Providers rank by fame we are not told
 * (Photon puts the Eiffel Tower in Paris before a garden and a peak of the
 * same name); among places that are all far away, that order is the only
 * fame signal left. Small enough that nearness still decides nearby.
 */
const PROVIDER_ORDER_WEIGHT = 0.08;
/** Share of a place's fame its name counts with while only partly typed. */
const PARTIAL_NAME_FAME_SHARE = 0.5;
/**
 * An official code or alias typed out in full names one place outright, as a
 * destination from anywhere: its prominence starts here, and the place's own
 * prominence fills the rest.
 */
const EXPLICIT_MATCH_PROMINENCE = 0.8;
/**
 * Nearby credit of rows without a position. A category is a search of the
 * area itself, as near as anything can be, so the word for a kind of place
 * ("coffee", "apotheke") leads even past places named exactly that.
 */
const CATEGORY_LOCALITY = 1;
const RECENT_LOCALITY = 0.6;

/**
 * Prominence of an area by its settlement or admin rank, keyed on the value
 * half of a provider's `class/value` raw category (OSM `place=*` for Photon
 * and Nominatim, MapTiler's place types and settlement designations).
 */
const AREA_PROMINENCE: Record<string, number> = {
  country: 1,
  city: 0.9,
  state: 0.8,
  region: 0.8,
  province: 0.8,
  municipality: 0.7,
  town: 0.6,
  subregion: 0.4,
  borough: 0.4,
  suburb: 0.4,
  village: 0.4,
  municipal_district: 0.3,
  district: 0.3,
  county: 0.2,
  hamlet: 0.2,
  quarter: 0.2,
  neighbourhood: 0.2,
  locality: 0.2,
  isolated_dwelling: 0.1,
};

const BRAND_PRESENCE_LOCALITY: Record<NonNullable<AutocompleteResult["brandPresence"]>, number> = {
  here: 0.5,
  global: 0.5,
  unknown: 0.3,
  elsewhere: 0.1,
};

/** Apostrophes join a word ("King's") rather than split it, so they are dropped before matching. */
const APOSTROPHES = /['’ʼ`]/gu;

/**
 * Words spelt more than one way, mapped to one form, so "Friedrichstr." and
 * "friedrichstraße" are the same street and "aachen hbf" names Aachen
 * Hauptbahnhof. A trailing "str" is the German abbreviation for Straße.
 */
const WORD_FORMS: ReadonlyArray<[RegExp, string]> = [
  [/ß/gu, "ss"],
  [/str(?= |$)/gu, "strasse"],
  [/(^| )hbf(?= |$)/gu, "$1hauptbahnhof"],
  [/(^| )bhf(?= |$)/gu, "$1bahnhof"],
];

/** A provider's own order for a row, set where the rows are gathered (`mergeAutocompleteSuggestions`). */
export type RankedSuggestion = AutocompleteResult & { providerRank?: number };

export interface SuggestionScoreContext {
  query: string;
  proximity?: LngLat;
  /** Map zoom; decides how quickly nearby credit fades with distance. */
  zoom?: number;
}

export function normalizeSearchTerm(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLocaleLowerCase("und")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Whether a name is the phrase, which is normalized already, in singular or plural. */
function isNameOf(phrase: string, name: string): boolean {
  const known = normalizeSearchTerm(name);
  return known !== "" && (known === phrase || `${known}s` === phrase || known === `${phrase}s`);
}

/**
 * The name a phrase is in full; its start is not enough. "Bars & Kneipen" goes
 * by either half. The phrase is written as `normalizeSearchTerm` leaves it.
 */
export function nameInFull(
  phrase: string,
  names: readonly (string | undefined)[],
): string | undefined {
  if (!phrase) return undefined;
  return names.find(
    (name) => name && [name, ...name.split(/[&/()]/u)].some((part) => isNameOf(phrase, part)),
  );
}

/** Specialist sources require two normalized letters or digits. */
export function hasSpecialistSearchPrefix(raw: string): boolean {
  return normalizeSearchTerm(raw).replace(/ /g, "").length >= 2;
}

export function isUppercaseAcronymIntent(raw: string): boolean {
  const compact = raw.trim();
  const characters = Array.from(compact);
  return (
    characters.length >= 2 &&
    characters.length <= 8 &&
    /\p{Lu}/u.test(compact) &&
    /^[\p{Lu}\p{N}]+$/u.test(compact)
  );
}

/**
 * The form names are compared in on the client: search normalization with
 * apostrophes dropped, so "kings cross" matches "King's Cross", and variant
 * spellings folded (see `WORD_FORMS`). Kept apart from `normalizeSearchTerm`,
 * which also keys stored search indexes.
 */
export function matchKey(raw: string): string {
  let key = normalizeSearchTerm(raw.replace(APOSTROPHES, ""));
  for (const [pattern, replacement] of WORD_FORMS) key = key.replace(pattern, replacement);
  return key;
}

function words(normalized: string): string[] {
  return normalized.split(" ").filter(Boolean);
}

function everyTokenStartsAWord(tokens: string[], candidates: string[]): boolean {
  return tokens.every((token) => candidates.some((word) => word.startsWith(token)));
}

/** Whether `a` becomes `b` by one insertion, deletion, substitution or swap of neighbours. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const restA = a.slice(start, endA);
  const restB = b.slice(start, endB);
  if (restA.length <= 1 && restB.length <= 1) return true;
  return restA.length === 2 && restB.length === 2 && restA[0] === restB[1] && restA[1] === restB[0];
}

/**
 * Shortest text a near spelling is looked for at: below it one letter makes
 * a different word too easily.
 */
export const MIN_NEAR_SPELLING_LENGTH = 5;

/**
 * Slips a near spelling of `text` may have: one in a short name, two from
 * 8 letters on ("colloseum" is two from Colosseum).
 */
export function nearSpellingEdits(text: string): number {
  return text.length >= 8 ? 2 : 1;
}

/**
 * Edits that turn `a` into `b` (an insertion, deletion, substitution or swap
 * of neighbours each), counted only up to `limit + 1`.
 */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    // The cells left of and diagonally above the one being filled, carried
    // along the row so each cell reads only the one above it.
    let left = i;
    let diagonal = i - 1;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j] ?? Number.NaN;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(above + 1, left + 1, diagonal + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, (beforePrevious[j - 2] ?? Number.NaN) + 1);
      }
      current.push(value);
      rowMin = Math.min(rowMin, value);
      left = value;
      diagonal = above;
    }
    if (rowMin > limit) return limit + 1;
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[b.length] ?? Number.NaN, limit + 1);
}

/**
 * Whether `token` starts `word`, allowing one slip. Short words are left
 * exact: one letter changes "bank" into "band" or "bark".
 */
function startsWordLoosely(token: string, word: string, alone: boolean): boolean {
  if (word.startsWith(token)) return true;
  // One digit off is another house, not a slip.
  if (token.length < (alone ? 5 : 4) || /\d/u.test(token)) return false;
  return [token.length - 1, token.length, token.length + 1].some(
    (length) => length <= word.length && withinOneEdit(token, word.slice(0, length)),
  );
}

/** Every token starts a word of `candidates`, at least one only with a slip of one letter. */
function everyTokenStartsAWordLoosely(tokens: string[], candidates: string[]): boolean {
  const alone = tokens.length === 1;
  return tokens.every((token) => candidates.some((word) => startsWordLoosely(token, word, alone)));
}

/**
 * The name as said in its own town, when it starts with the town the address
 * gives: "Aachen Hauptbahnhof" in Aachen is "hauptbahnhof", which "hbf" there
 * means. Undefined for a name that does not start with its town.
 */
function nameWithoutItsTown(item: AutocompleteResult): string | undefined {
  const labelWords = words(matchKey(item.label));
  if (labelWords.length < 2 || !item.sublabel) return undefined;
  // The address often repeats the name first; the town is in what follows.
  const rawAddress = item.sublabel.startsWith(item.label)
    ? item.sublabel.slice(item.label.length)
    : item.sublabel;
  const [firstWord] = labelWords;
  return firstWord !== undefined && words(matchKey(rawAddress)).includes(firstWord)
    ? labelWords.slice(1).join(" ")
    : undefined;
}

/**
 * Whether the query is the row's whole name followed by words of its address:
 * "10115 berlin" for the postcode 10115 in Berlin, "paris france".
 * Only complete address words corroborate exact location intent. Prefixes
 * remain autocomplete evidence, scored separately below, rather than turning
 * "Alexa" in a street called "Alexander" into an explicit remote destination.
 */
function isNameWithItsPlace(key: string, label: string, address: string): boolean {
  if (!label || !key.startsWith(`${label} `)) return false;
  // Provider sublabels often repeat the primary name before the address; that
  // repetition supplies no independent evidence of where the place is.
  const place =
    address === label
      ? ""
      : address.startsWith(`${label} `)
        ? address.slice(label.length + 1)
        : address;
  const placeWords = words(place);
  return words(key.slice(label.length + 1)).every((token) => placeWords.includes(token));
}

/**
 * `isNameWithItsPlace` for a name typed with a slip: "schwedtre strasse 26
 * berlin". The whole name has to be there, each longer word with one slip at
 * most, and everything else has to be complete words of the address.
 */
function isMisspeltNameWithItsPlace(
  tokens: string[],
  labelWords: string[],
  addressWords: string[],
): boolean {
  // As in `startsWordLoosely`: a short name of one word has to be exact.
  const minLength = labelWords.length === 1 ? 5 : 4;
  const means = (token: string, word: string) =>
    token === word ||
    (token.length >= minLength && !/\d/u.test(token) && withinOneEdit(token, word));
  const [firstToken, firstWord] = [tokens[0], labelWords[0]];
  if (firstToken === undefined || firstWord === undefined || !means(firstToken, firstWord))
    return false;
  return (
    labelWords.every((word) => tokens.some((token) => means(token, word))) &&
    tokens.every(
      (token) => addressWords.includes(token) || labelWords.some((word) => means(token, word)),
    )
  );
}

function exactMatchScore(kind: SearchMatchKind): number {
  if (kind === "authoritative_code") return TEXT_SCORE.exactCode;
  if (kind === "explicit_alias" || kind === "explicit_reference") return TEXT_SCORE.exactExplicit;
  if (kind === "generated_acronym") return TEXT_SCORE.acronym;
  return TEXT_SCORE.exact;
}

/**
 * How well `item` matches the typed `query`, from 0.15 (the provider returned
 * it but no query word appears in it) up to 1.4 (an exact official code).
 * Provider match evidence counts first, compared the way the provider
 * normalized it; the label, then label plus sublabel, are the fallbacks.
 */
export function textMatchScore(item: AutocompleteResult, query: string): number {
  const normalizedQuery = normalizeSearchTerm(query);
  if (!normalizedQuery) return 0;
  const match = item.searchMatch;
  if (match?.kind === "keyword") {
    // A tag is evidence of relevance, not the name: worth what a word of the
    // name would be, and no more than the name itself earns.
    const tagged =
      match.normalized === normalizedQuery
        ? TEXT_SCORE.wordPrefix
        : match.normalized.startsWith(normalizedQuery)
          ? TEXT_SCORE.contextWordPrefix
          : item.type === "category" && match.normalized.includes(normalizedQuery)
            ? TEXT_SCORE.contains
            : 0;
    return Math.max(tagged, textMatchScore({ ...item, searchMatch: undefined }, query));
  }
  if (match?.kind === "near_name") {
    // A typo of the name, as the provider found it; checked again here, so
    // only the slips a typo may have count.
    const edits = nearSpellingEdits(normalizedQuery);
    const near = editDistance(normalizedQuery, match.normalized, edits) <= edits;
    return Math.max(
      near ? TEXT_SCORE.fuzzy : 0,
      textMatchScore({ ...item, searchMatch: undefined }, query),
    );
  }
  if (match?.normalized === normalizedQuery) {
    // "bar", "art" and "spa" are words before they are airport codes; a code
    // counts as one when typed like one, "BAR".
    if (match.kind === "authoritative_code" && !isUppercaseAcronymIntent(query)) {
      return TEXT_SCORE.codeAsWord;
    }
    return exactMatchScore(match.kind);
  }
  // A category's name in the singular names it as fully: "museum" for Museums.
  if (item.type === "category" && match?.normalized === `${normalizedQuery}s`) {
    return exactMatchScore(match.kind);
  }
  if (match?.normalized.startsWith(normalizedQuery) && match.kind !== "generated_acronym") {
    return TEXT_SCORE.prefix;
  }

  if (
    (item.type === "brand" || item.type === "category") &&
    (match?.kind === "name" || match?.kind === "explicit_alias")
  ) {
    return Math.max(
      textMatchScore(
        { ...item, label: match.value, sublabel: undefined, searchMatch: undefined },
        query,
      ),
      textMatchScore({ ...item, searchMatch: undefined }, query),
    );
  }

  const key = matchKey(query);
  const label = matchKey(item.label);
  const context = matchKey(`${item.label} ${item.sublabel ?? ""}`);
  if (label === key || isNameWithItsPlace(key, label, matchKey(item.sublabel ?? "")))
    return TEXT_SCORE.exact;
  // A category's name in the singular names it as fully: "museum" for Museums.
  if (item.type === "category" && label === `${key}s`) return TEXT_SCORE.exact;
  if (label.startsWith(key)) return TEXT_SCORE.prefix;
  const local = nameWithoutItsTown(item);
  if (local === key) return TEXT_SCORE.exact;
  if (local?.startsWith(key)) return TEXT_SCORE.prefix;
  const tokens = words(key);
  const labelWords = words(label);
  // A slip of one letter in a name typed from its start ("potsdamer plaz").
  const [firstLabelWord] = labelWords;
  if (
    firstLabelWord !== undefined &&
    startsWordLoosely(tokens[0] ?? "", firstLabelWord, tokens.length === 1) &&
    everyTokenStartsAWordLoosely(tokens, labelWords)
  ) {
    return TEXT_SCORE.fuzzy;
  }
  if (isMisspeltNameWithItsPlace(tokens, labelWords, words(matchKey(item.sublabel ?? ""))))
    return TEXT_SCORE.fuzzy;
  if (everyTokenStartsAWord(tokens, labelWords)) return TEXT_SCORE.wordPrefix;
  if (everyTokenStartsAWord(tokens, words(context))) return TEXT_SCORE.contextWordPrefix;
  if (tokens.every((token) => context.includes(token))) return TEXT_SCORE.contains;
  return TEXT_SCORE.other;
}

function proximityDistance(item: AutocompleteResult, proximity?: LngLat): number {
  if (!proximity || !item.coordinates) return UNKNOWN_PROXIMITY_METERS;
  return haversineDistance(item.coordinates, proximity);
}

/**
 * 1 at the reference point, ½ at the half-credit distance. That distance
 * doubles with each zoom level out, so "near" means a few streets on a city
 * map and a few hundred kilometres on a continent.
 */
function distanceFactor(
  item: AutocompleteResult,
  proximity?: LngLat,
  zoom?: number,
  reach = 1,
): number {
  const metres = proximityDistance(item, proximity);
  if (metres === UNKNOWN_PROXIMITY_METERS) return 0;
  const halfCreditKm = Math.min(
    MAX_HALF_CREDIT_KM,
    Math.max(MIN_HALF_CREDIT_KM, HALF_CREDIT_KM_AT_Z14 * 2 ** (14 - (zoom ?? DEFAULT_ZOOM))),
  );
  return 1 / (1 + metres / 1000 / (halfCreditKm * reach));
}

/**
 * How far a trip from the map reaches, in units of the nearby radius: from a
 * city map (5 km nearby at z14) Potsdam, 28 km out, is well within reach;
 * Oslo, 1,400 km out, is not.
 */
const TRIP_REACH = 10;

/**
 * Whether a place is plausibly where someone typing its name wants to go,
 * 0–1, leaving the name aside: famous enough to be meant from anywhere, or
 * within a trip of the map. An obscure namesake far away scores near 0.
 */
export function destinationPlausibility(
  item: AutocompleteResult,
  context: SuggestionScoreContext,
): number {
  return Math.max(fame(item, textMatchScore(item, context.query)), tripReach(item, context));
}

/** 1 on the map's centre, ½ at a trip's reach (see `TRIP_REACH`), 0 without a position. */
export function tripReach(item: AutocompleteResult, context: SuggestionScoreContext): number {
  return distanceFactor(item, context.proximity, context.zoom, TRIP_REACH);
}

/**
 * Whether two rows are one destination to go to, whatever each is called: a
 * square and its station, the Louvre museum and palace, a gate and the stop
 * named after it all lie within a short walk of each other.
 */
export function isSameDestination(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (!a.coordinates || !b.coordinates) return false;
  return haversineDistance(a.coordinates, b.coordinates) < SAME_PLACE_MAX_METERS;
}

/**
 * Whether the query names where the row is, beyond its name: a house number
 * or postcode that is part of its name ("hauptstraße 5", "10115"), or complete words
 * of its address typed after the name ("10115 berlin", "paris france").
 */
export function queryNamesLocation(item: AutocompleteResult, query: string): boolean {
  const key = matchKey(query);
  const label = matchKey(item.label);
  const labelWords = words(label);
  if (words(key).some((token) => /\d/u.test(token) && labelWords.includes(token))) return true;
  return isNameWithItsPlace(key, label, matchKey(item.sublabel ?? ""));
}

/**
 * Fame of an area whose rank is not in `AREA_PROMINENCE`. Providers file
 * meadows, peaks and parks as areas too; those are no more a destination from
 * afar than any other place, so "mauerpark" finds the park, not the meadow in it.
 */
function unrankedAreaProminence(rawCategory?: string): number {
  const slash = rawCategory?.indexOf("/") ?? -1;
  const kind = rawCategory && slash !== -1 ? rawCategory.slice(0, slash) : rawCategory;
  if (kind === undefined || kind === "boundary") return DEFAULT_AREA_PROMINENCE;
  if (kind === "place") return MINOR_PLACE_PROMINENCE;
  return 0;
}

function rawCategoryValue(rawCategory?: string): string | undefined {
  if (!rawCategory) return undefined;
  const slash = rawCategory.lastIndexOf("/");
  return slash === -1 ? rawCategory : rawCategory.slice(slash + 1);
}

/**
 * How much of a destination a place is on its own, 0–1, wherever the map is:
 * its `fame` where known, else areas by settlement or admin rank, airports by
 * size, other places by a provider's importance, discounted.
 */
export function prominence(item: AutocompleteResult): number {
  return Math.max(rankedProminence(item), item.fame ?? 0);
}

function rankedProminence(item: AutocompleteResult): number {
  if (item.type === "region") {
    const byRank = AREA_PROMINENCE[rawCategoryValue(item.rawCategory) ?? ""];
    return item.importance ?? byRank ?? unrankedAreaProminence(item.rawCategory);
  }
  const importance = item.importance ?? 0;
  if (item.rawCategory === AIRPORT_RAW_CATEGORY) return importance * AIRPORT_PROMINENCE_SHARE;
  const own = importance * PLACE_PROMINENCE_SHARE;
  return isRailwayStationCategory(item.rawCategory) ? Math.max(own, STATION_PROMINENCE) : own;
}

export function isPlaceRow(item: AutocompleteResult): boolean {
  return (
    item.type === "address" ||
    item.type === "poi" ||
    item.type === "street" ||
    item.type === "region" ||
    item.type === "transit_stop"
  );
}

/**
 * How much the row belongs to the area being searched, 0–1. A place earns it
 * by being close (fading faster the further the map is zoomed in); categories
 * and recent searches always apply to the area; chains depend on whether they
 * operate in the map's country.
 */
export function localityScore(item: AutocompleteResult, context: SuggestionScoreContext): number {
  switch (item.type) {
    case "category":
      return CATEGORY_LOCALITY;
    case "recent_search":
      return RECENT_LOCALITY;
    case "brand":
      return BRAND_PRESENCE_LOCALITY[item.brandPresence ?? "unknown"];
    case "labeled_place":
    case "nlp_search":
    case "text_search":
      return 1;
    default:
      return distanceFactor(item, context.proximity, context.zoom);
  }
}

/** One comparable score for any dropdown row: text match, plus nearness, plus fame. */
export function suggestionScore(item: RankedSuggestion, context: SuggestionScoreContext): number {
  const text = textMatchScore(item, context.query);
  if (!isPlaceRow(item)) return text + DISTANCE_WEIGHT * localityScore(item, context);
  const order =
    item.providerRank === undefined ? 0 : PROVIDER_ORDER_WEIGHT / (1 + item.providerRank);
  return (
    text +
    DISTANCE_WEIGHT * localityScore(item, context) +
    PROMINENCE_WEIGHT * fame(item, text) +
    order
  );
}

/** Prominence, raised for an official code or alias typed out in full. */
function fame(item: AutocompleteResult, text: number): number {
  // Fame earned by a name only partly typed counts half: "paris" means Paris
  // before it means Pariser Platz, however well known the square.
  const own =
    text >= TEXT_SCORE.exact
      ? prominence(item)
      : Math.max(rankedProminence(item), (item.fame ?? 0) * PARTIAL_NAME_FAME_SHARE);
  return text >= TEXT_SCORE.exactExplicit
    ? EXPLICIT_MATCH_PROMINENCE + (1 - EXPLICIT_MATCH_PROMINENCE) * own
    : own;
}

export function compareSearchSuggestions(
  a: AutocompleteResult,
  b: AutocompleteResult,
  context: SuggestionScoreContext,
): number {
  const scoreDifference = suggestionScore(b, context) - suggestionScore(a, context);
  if (scoreDifference !== 0) return scoreDifference;

  const proximityDifference =
    proximityDistance(a, context.proximity) - proximityDistance(b, context.proximity);
  if (proximityDifference !== 0) return proximityDifference;

  const kindDifference = kindOrder(a, context.query) - kindOrder(b, context.query);
  if (kindDifference !== 0) return kindDifference;

  return a.id.localeCompare(b.id);
}

/**
 * Order of kinds of place that fit the text equally well: the one it is the
 * name of ("theater" is also a term of cinemas), then the app's own
 * categories, then those of the tagging schema as its search ranked them.
 */
function kindOrder(item: RankedSuggestion, query: string): number {
  if (item.type !== "category" || isNameOf(normalizeSearchTerm(query), item.label)) return 0;
  return item.id.startsWith("category-preset:") ? 2 + (item.providerRank ?? 0) : 1;
}

// A POI's external references can describe a whole brand or social account.
// Only element, feature and airport identifiers can bypass spatial evidence.
function hasSharedPoiIdentity(a: AutocompleteResult, b: AutocompleteResult): boolean {
  const gers = a.ids?.overture ?? a.ids?.gers;
  if (gers && (gers === b.ids?.overture || gers === b.ids?.gers)) return true;
  return ["osm", "icao", "iata"].some((scheme) =>
    Boolean(a.ids?.[scheme] && a.ids[scheme] === b.ids?.[scheme]),
  );
}

/**
 * Whether a row is a station or stop, something else, or unknown (a provider
 * that reports no category). Airports count as something else: they are
 * conflated with the catalog's airport records by name and position.
 */
function transitKind(item: AutocompleteResult): "transit" | "other" | "unknown" {
  if (item.type === "transit_stop") return "transit";
  if (item.rawCategory) {
    return item.rawCategory !== AIRPORT_RAW_CATEGORY && isTransitRawCategory(item.rawCategory)
      ? "transit"
      : "other";
  }
  return item.type === "poi" ? "unknown" : "other";
}

function categoryKey(item: AutocompleteResult): string {
  return item.rawCategory?.trim().toLowerCase().replace(/ +/g, "/") ?? "";
}

/** Named geographic features and landmark catalogs retain their spatial reconciliation. */
function isLandmarkCategory(category: string): boolean {
  return (
    /^(historic|natural|place|boundary)\//u.test(category) ||
    /^(aeroway\/aerodrome|man_made\/tower|tourism\/(museum|attraction|artwork))$/u.test(category)
  );
}

function needsEntityEvidence(a: AutocompleteResult, b: AutocompleteResult): boolean {
  // Unknown POIs may be businesses. A known shop/hotel/etc. never inherits
  // the catalog exemption from the other row's fame or Wikidata item.
  const categories = [categoryKey(a), categoryKey(b)].filter(Boolean);
  if (categories.some((category) => !isLandmarkCategory(category))) return true;
  // A secondary Wikidata reference can be a chain. For two POIs only
  // a catalog record's own Wikidata ID establishes landmark context.
  const poiPair = a.type === "poi" && b.type === "poi";
  const catalogued = [a, b].some(
    (item) =>
      Boolean(item.ids?.icao || item.ids?.iata) ||
      ((poiPair ? item.id.startsWith("wikidata:") : Boolean(item.ids?.wikidata)) &&
        (item.fame ?? 0) > 0),
  );
  return categories.length === 0 && !catalogued;
}

/** ID namespaces describe source records; manifest sourceIds only describe attribution. */
function sourceDomain(item: AutocompleteResult): string | undefined {
  const separator = item.id.indexOf(":");
  return separator > 0 ? item.id.slice(0, separator) : item.provider;
}

/**
 * Conservative address agreement, without guessing international address structure.
 * Drop a repeated business name; retain unit/floor, street, number and locality.
 * City/postcode-only context is insufficient. Missing or differently formatted
 * addresses need an explicit shared identity rather than a spatial guess.
 */
function concreteAddressKey(
  item: AutocompleteResult,
  text = item.sublabel ?? "",
): string | undefined {
  if (!text) return undefined;
  let address = matchKey(text);
  const label = matchKey(item.label);
  if (label && address.startsWith(`${label} `)) address = address.slice(label.length + 1);
  const tokens = words(address);
  const parts = text.split(",").map(matchKey);
  if (parts[0] === label) parts.shift();
  let street = parts[0] ?? "";
  if (label && street.startsWith(`${label} `)) street = street.slice(label.length + 1);
  const streetTokens = words(street);
  // A postcode in a later locality component is not a house number.
  if (tokens.length < 3 || !streetTokens.some((token) => /^\d{1,4}\p{L}?$/u.test(token)))
    return undefined;
  // A short postcode also looks like a house number. Require a recognized
  // street term rather than interpreting arbitrary locality text as a street.
  // This deliberately leaves unsupported address formats to shared identity.
  if (
    !streetTokens.some((token) =>
      /(?:strasse|street|road|avenue|lane|drive|boulevard|allee|platz|gasse|weg)$/u.test(token),
    ) &&
    !streetTokens.some((token) => /^(rue|route|via|calle)$/u.test(token))
  )
    return undefined;
  return address;
}

function hasConflictingWikidata(a: AutocompleteResult, b: AutocompleteResult): boolean {
  // Primary Wikidata row IDs are entity identities even without an ids payload.
  const wikidata = (item: AutocompleteResult) =>
    item.ids?.wikidata ?? (item.id.startsWith("wikidata:") ? item.id.slice(9) : undefined);
  const aEntity = wikidata(a);
  const bEntity = wikidata(b);
  return Boolean(aEntity && bEntity && aEntity !== bEntity);
}

function compatibleBusinessSources(a: AutocompleteResult, b: AutocompleteResult): boolean {
  // Two records in one source can be distinct tenants at exactly the same
  // address. Different record IDs do not prove distinct entities, but also
  // do not independently corroborate a heuristic merge. Shared IDs win above.
  const aSource = sourceDomain(a);
  const bSource = sourceDomain(b);
  if (!aSource || !bSource || aSource === bSource) return false;
  // Different OSM nodes/ways can represent one entity, so inequality is not a veto.
  const aCategory = categoryKey(a);
  const bCategory = categoryKey(b);
  return !aCategory || !bCategory || aCategory === bCategory;
}

function suggestionPoint(item: AutocompleteResult, [lng, lat]: LngLat): ConflationPoint {
  // A richer POI may carry a phone. Autocomplete does not require one.
  return {
    id: item.id,
    name: item.label,
    lat,
    lng,
    category: categoryKey(item) || undefined,
    addressKey:
      concreteAddressKey(item) ??
      (item.address ? concreteAddressKey(item, item.address) : undefined),
    phones: "phone" in item && typeof item.phone === "string" ? parsePhones(item.phone) : undefined,
  };
}

/** Whether two rows are one place, so only the better one is listed. */
export function sameSuggestion(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (a.id === b.id) return true;
  const kinds = new Set([transitKind(a), transitKind(b)]);
  const poiPair = a.type === "poi" && b.type === "poi" && !kinds.has("transit");
  const shared = poiPair
    ? hasSharedPoiIdentity(a, b)
    : Object.entries(a.ids ?? {}).some(
        ([scheme, value]) => value !== "" && b.ids?.[scheme] === value,
      );
  if (shared) return true;
  if (!a.coordinates || !b.coordinates) return false;
  if (!poiPair && normalizeSearchTerm(a.label) !== normalizeSearchTerm(b.label)) return false;
  // A station named after the square it serves is a different destination
  // from the square; merging them hid the station for "alexanderplatz".
  if (kinds.has("transit") && kinds.has("other")) return false;
  if (!kinds.has("transit") && (a.type === "poi" || b.type === "poi")) {
    if (hasConflictingWikidata(a, b)) return false;
    const business = needsEntityEvidence(a, b);
    if (business && !compatibleBusinessSources(a, b)) return false;
    if (poiPair) {
      const match = scoreConflationPair(
        suggestionPoint(a, a.coordinates),
        suggestionPoint(b, b.coordinates),
        DEFAULT_CONFLATION_THRESHOLDS,
      );
      // Name and proximity alone can also describe two branches in the soft window.
      return match !== null && (!business || match.method !== "spatial-name");
    }
    // A mixed POI and area/address pair still needs the old location evidence.
    const left = concreteAddressKey(a);
    const right = concreteAddressKey(b);
    if (left && right && left !== right) return false;
    if (business && (!left || left !== right)) return false;
  }
  const maxMeters = isCityFromTwoSources(a, b) ? SAME_CITY_MAX_METERS : SAME_PLACE_MAX_METERS;
  return haversineDistance(a.coordinates, b.coordinates) < maxMeters;
}

/**
 * Two areas of one name, only one of them tied to a Wikidata item: a city
 * as the notable-places index knows it, and a geocoder's record of it. Two
 * geocoder rows keep the short distance, so namesake villages stay apart.
 */
function isCityFromTwoSources(a: AutocompleteResult, b: AutocompleteResult): boolean {
  return (
    a.type === "region" &&
    b.type === "region" &&
    Boolean(a.ids?.wikidata) !== Boolean(b.ids?.wikidata)
  );
}

function providerIds(item: AutocompleteResult): string[] {
  const providers = item.contributingProviders ? [...item.contributingProviders] : [];
  if (item.provider && !providers.includes(item.provider)) providers.push(item.provider);
  return providers;
}

/**
 * Fields describing what a place is that a stronger duplicate may lack: a
 * notable-places row for Hamburg Hauptbahnhof has no category, while the
 * geocoder's row for it says "railway station" and names its OSM object.
 * Address fields travel together so a label and its evidence stay paired.
 */
const DESCRIPTIVE_FIELD_GROUPS = [
  ["rawCategory"],
  ["directOsmReference"],
  ["transitStop"],
  ["presetIconKey"],
  ["iconPath"],
  ["boundingBox"],
  ["address", "addressEvidence"],
] as const satisfies readonly (readonly (keyof AutocompleteResult)[])[];

function mergeDuplicate(
  stronger: AutocompleteResult,
  weaker: AutocompleteResult,
  query: string,
): AutocompleteResult {
  // A geocoder's row for the Louvre and the notable-places row are one place;
  // it keeps the fame either of them knew.
  const fame = Math.max(stronger.fame ?? 0, weaker.fame ?? 0);
  // The name it was found by, for a row that says nothing of it and only
  // matches by its label less well: a geocoder's Rome only starts with
  // "rom", which is Rome's German name. A row's own match stays: an airport
  // matched by its code is not matched by the same code as a name.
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
  const contributingProviders = [...new Set([...providerIds(stronger), ...providerIds(weaker)])];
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
    )
      capture(field, stronger);
  }
  if (fame > 0) capture("fame", fame > (stronger.fame ?? 0) ? weaker : stronger);
  if (searchMatch) capture("searchMatch", searchMatch === stronger.searchMatch ? stronger : weaker);
  for (const [scheme, value] of Object.entries(ids ?? {})) {
    if (value !== undefined)
      capture(`ids.${scheme}`, stronger.ids?.[scheme] === value ? stronger : weaker);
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

/** Each row's position among the rows its provider returned, in the order given. */
function withProviderRanks(rows: readonly AutocompleteResult[]): RankedSuggestion[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    if (!row.provider) return row;
    const providerRank = seen.get(row.provider) ?? 0;
    seen.set(row.provider, providerRank + 1);
    return { ...row, providerRank };
  });
}

export function mergeAutocompleteSuggestions(
  items: readonly AutocompleteResult[],
  context: SuggestionScoreContext,
): AutocompleteResult[] {
  const sorted = withProviderRanks(items).sort((a, b) => compareSearchSuggestions(a, b, context));
  const merged: AutocompleteResult[] = [];

  for (const item of sorted) {
    if (item.type === "category" || item.type === "brand") {
      if (textMatchScore(item, context.query) >= MIN_SUGGESTION_TEXT_SCORE) merged.push(item);
      continue;
    }
    const normalizedItem = {
      ...item,
      contributingProviders: providerIds(item).length > 0 ? providerIds(item) : undefined,
    };
    const duplicateIndex = merged.findIndex((candidate) => sameSuggestion(candidate, item));
    const duplicate = merged[duplicateIndex];
    if (!duplicate) merged.push(normalizedItem);
    else merged[duplicateIndex] = mergeDuplicate(duplicate, normalizedItem, context.query);
  }

  // A lower-ranked duplicate can supply fame or a better name match.
  return merged.sort((a, b) => compareSearchSuggestions(a, b, context));
}
