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
import type { SearchMatchKind, SearchSuggestionMatch } from "../types/searchSuggestion";
import { haversineDistance } from "../utils/coordinates";
import { haversineMeters, parsePhones } from "../utils/geo-server";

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

const RAILWAY_SEP_RE = /[ _]+/g;

/** Recognize railway categories from both OSM-style and MapTiler spellings. */
export function isRailwayStationCategory(category: string | undefined): boolean {
  if (!category) return false;
  const trimmed = category.trim().toLowerCase();
  const normalized =
    trimmed.includes(" ") || trimmed.includes("_") ? trimmed.replace(RAILWAY_SEP_RE, "/") : trimmed;
  return STATION_RAW_CATEGORIES.has(normalized);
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

const UNICODE_MARKS_RE = /\p{M}+/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const UPPERCASE_LETTER_RE = /\p{Lu}/u;
const UPPERCASE_OR_DIGIT_RE = /^[\p{Lu}\p{N}]+$/u;
const ASCII_DIGIT_RE = /\d/u;
const SPACE_RUN_RE = / +/g;
const LANDMARK_PREFIX_RE = /^(historic|natural|place|boundary)\//u;
const LANDMARK_EXACT_RE =
  /^(aeroway\/aerodrome|man_made\/tower|tourism\/(museum|attraction|artwork))$/u;
const HOUSE_NUMBER_TOKEN_RE = /^\d{1,4}\p{L}?$/u;
const STREET_SUFFIX_RE =
  /(?:strasse|street|road|avenue|lane|drive|boulevard|allee|platz|gasse|weg)$/u;
const STREET_PREFIX_RE = /^(?:rue|route|via|calle)$/u;

/** Apostrophes join a word ("King's") rather than split it, so they are dropped before matching. */
const APOSTROPHES = /['’ʼ`]/gu;

/**
 * Words spelt more than one way, mapped to one form, so "Friedrichstr." and
 * "friedrichstraße" are the same street and "aachen hbf" names Aachen
 * Hauptbahnhof. A trailing "str" is the German abbreviation for Straße.
 */
const WORD_FORM_SS = /ß/gu;
const WORD_FORM_STR = /str(?= |$)/gu;
const WORD_FORM_HBF = /(^| )hbf(?= |$)/gu;
const WORD_FORM_BHF = /(^| )bhf(?= |$)/gu;

function applyWordForms(key: string, checkEszett: boolean): string {
  let result = key;
  if (checkEszett && result.includes("ß")) result = result.replace(WORD_FORM_SS, "ss");
  if (result.includes("str")) result = result.replace(WORD_FORM_STR, "strasse");
  if (result.includes("hbf")) result = result.replace(WORD_FORM_HBF, "$1hauptbahnhof");
  if (result.includes("bhf")) result = result.replace(WORD_FORM_BHF, "$1bahnhof");
  return result;
}

/** A provider's own order for a row, set where the rows are gathered (`mergeAutocompleteSuggestions`). */
export type RankedSuggestion = AutocompleteResult & { providerRank?: number };

export interface SuggestionScoreContext {
  query: string;
  proximity?: LngLat;
  /** Map zoom; decides how quickly nearby credit fades with distance. */
  zoom?: number;
}

/** Precomputed query normalization and tokens shared across rows of one batch. */
export interface PreparedQuery {
  readonly raw: string;
  readonly normalized: string;
  normalizedPlusS?: string;
  uppercaseAcronym?: boolean;
  key?: string;
  keyPlusS?: string;
  tokens?: string[];
  tokenHasDigit?: boolean[];
  nearEdits?: number;
}

/** Precomputed query and zoom constants shared across one ranking/merge pass. */
export interface PreparedScoreContext {
  readonly query: PreparedQuery;
  readonly proximity?: LngLat;
  readonly halfCreditKm: number;
}

interface LabelKeyCache {
  labelKey?: string;
  sublabelKey?: string;
}

export function normalizeSearchTerm(raw: string): string {
  const len = raw.length;
  if (len === 0) return "";
  let out = "";
  let segStart = -1;
  let needsSpace = false;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128) {
      return raw
        .normalize("NFKD")
        .replace(UNICODE_MARKS_RE, "")
        .toLocaleLowerCase("und")
        .replace(NON_ALNUM_RE, " ")
        .trim();
    }
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (segStart === -1) {
        if (needsSpace) {
          out += " ";
          needsSpace = false;
        }
        segStart = i;
      }
    } else if (code >= 65 && code <= 90) {
      if (segStart !== -1) {
        out += raw.slice(segStart, i);
        segStart = -1;
      } else if (needsSpace) {
        out += " ";
        needsSpace = false;
      }
      out += String.fromCharCode(code + 32);
    } else if (segStart !== -1) {
      out += raw.slice(segStart, i);
      segStart = -1;
      needsSpace = true;
    } else if (out.length > 0) {
      needsSpace = true;
    }
  }
  if (segStart !== -1) {
    if (segStart === 0 && out.length === 0) return raw;
    out += raw.slice(segStart);
  }
  return out;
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
  const len = compact.length;
  if (len < 2) return false;
  let hasUpper = false;
  for (let i = 0; i < len; i++) {
    const code = compact.charCodeAt(i);
    if (code >= 128) {
      const characters = Array.from(compact);
      return (
        characters.length >= 2 &&
        characters.length <= 8 &&
        UPPERCASE_LETTER_RE.test(compact) &&
        UPPERCASE_OR_DIGIT_RE.test(compact)
      );
    }
    if (code >= 65 && code <= 90) {
      hasUpper = true;
    } else if (code < 48 || code > 57) {
      return false;
    }
  }
  return len <= 8 && hasUpper;
}

/**
 * The form names are compared in on the client: search normalization with
 * apostrophes dropped, so "kings cross" matches "King's Cross", and variant
 * spellings folded (see `WORD_FORMS`). Kept apart from `normalizeSearchTerm`,
 * which also keys stored search indexes.
 */
export function matchKey(raw: string): string {
  const len = raw.length;
  if (len === 0) return "";
  let out = "";
  let segStart = -1;
  let needsSpace = false;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128) {
      return applyWordForms(normalizeSearchTerm(raw.replace(APOSTROPHES, "")), true);
    }
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (segStart === -1) {
        if (needsSpace) {
          out += " ";
          needsSpace = false;
        }
        segStart = i;
      }
    } else if (code >= 65 && code <= 90) {
      if (segStart !== -1) {
        out += raw.slice(segStart, i);
        segStart = -1;
      } else if (needsSpace) {
        out += " ";
        needsSpace = false;
      }
      out += String.fromCharCode(code + 32);
    } else if (code === 39 || code === 96) {
      if (segStart !== -1) {
        out += raw.slice(segStart, i);
        segStart = -1;
      }
    } else if (segStart !== -1) {
      out += raw.slice(segStart, i);
      segStart = -1;
      needsSpace = true;
    } else if (out.length > 0) {
      needsSpace = true;
    }
  }
  let key: string;
  if (segStart !== -1) {
    key = segStart === 0 && out.length === 0 ? raw : out + raw.slice(segStart);
  } else {
    key = out;
  }
  return applyWordForms(key, false);
}

export function prepareQuery(query: string): PreparedQuery {
  return { raw: query, normalized: normalizeSearchTerm(query) };
}

function queryNormalizedPlusS(pq: PreparedQuery): string {
  if (pq.normalizedPlusS === undefined) pq.normalizedPlusS = `${pq.normalized}s`;
  return pq.normalizedPlusS;
}

function queryUppercaseAcronym(pq: PreparedQuery): boolean {
  if (pq.uppercaseAcronym === undefined) pq.uppercaseAcronym = isUppercaseAcronymIntent(pq.raw);
  return pq.uppercaseAcronym;
}

function queryKey(pq: PreparedQuery): string {
  if (pq.key === undefined) pq.key = matchKey(pq.raw);
  return pq.key;
}

function queryKeyPlusS(pq: PreparedQuery): string {
  if (pq.keyPlusS === undefined) pq.keyPlusS = `${queryKey(pq)}s`;
  return pq.keyPlusS;
}

function queryTokens(pq: PreparedQuery): string[] {
  if (pq.tokens === undefined) pq.tokens = words(queryKey(pq));
  return pq.tokens;
}

function queryTokenHasDigit(pq: PreparedQuery): boolean[] {
  if (pq.tokenHasDigit === undefined) {
    const tokens = queryTokens(pq);
    const flags = new Array<boolean>(tokens.length);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      flags[i] = token !== undefined && ASCII_DIGIT_RE.test(token);
    }
    pq.tokenHasDigit = flags;
  }
  return pq.tokenHasDigit;
}

function queryNearEdits(pq: PreparedQuery): number {
  if (pq.nearEdits === undefined) pq.nearEdits = nearSpellingEdits(pq.normalized);
  return pq.nearEdits;
}

function halfCreditKmForZoom(zoom?: number): number {
  return Math.min(
    MAX_HALF_CREDIT_KM,
    Math.max(MIN_HALF_CREDIT_KM, HALF_CREDIT_KM_AT_Z14 * 2 ** (14 - (zoom ?? DEFAULT_ZOOM))),
  );
}

export function prepareScoreContext(context: SuggestionScoreContext): PreparedScoreContext {
  return {
    query: prepareQuery(context.query),
    proximity: context.proximity,
    halfCreditKm: halfCreditKmForZoom(context.zoom),
  };
}

function words(normalized: string): string[] {
  return normalized.length === 0 ? [] : normalized.split(" ");
}

function everyTokenStartsAWord(tokens: readonly string[], candidates: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    let matched = false;
    for (let j = 0; j < candidates.length; j++) {
      const word = candidates[j];
      if (word?.startsWith(token)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function everyTokenStartsAWordAcross(
  tokens: readonly string[],
  first: readonly string[],
  second: readonly string[],
): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    let matched = false;
    for (let j = 0; j < first.length; j++) {
      const word = first[j];
      if (word?.startsWith(token)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (let j = 0; j < second.length; j++) {
        const word = second[j];
        if (word?.startsWith(token)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) return false;
  }
  return true;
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
function startsWordLoosely(
  token: string,
  hasDigit: boolean,
  word: string,
  alone: boolean,
): boolean {
  if (word.startsWith(token)) return true;
  // One digit off is another house, not a slip.
  const tokenLen = token.length;
  if (tokenLen < (alone ? 5 : 4) || hasDigit) return false;
  const wordLen = word.length;
  if (tokenLen - 1 <= wordLen && withinOneEdit(token, word.slice(0, tokenLen - 1))) return true;
  if (tokenLen <= wordLen && withinOneEdit(token, word.slice(0, tokenLen))) return true;
  if (tokenLen + 1 <= wordLen && withinOneEdit(token, word.slice(0, tokenLen + 1))) return true;
  return false;
}

/** Every token starts a word of `candidates`, at least one only with a slip of one letter. */
function everyTokenStartsAWordLoosely(
  tokens: readonly string[],
  tokenHasDigit: readonly boolean[],
  candidates: readonly string[],
): boolean {
  const alone = tokens.length === 1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    const hasDigit = tokenHasDigit[i] ?? false;
    let matched = false;
    for (let j = 0; j < candidates.length; j++) {
      const word = candidates[j];
      if (word !== undefined && startsWordLoosely(token, hasDigit, word, alone)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * The name as said in its own town, when it starts with the town the address
 * gives: "Aachen Hauptbahnhof" in Aachen is "hauptbahnhof", which "hbf" there
 * means. Undefined for a name that does not start with its town.
 */
function nameWithoutItsTown(
  itemLabel: string,
  itemSublabel: string | undefined,
  labelWords: readonly string[],
  getSublabelKey: () => string,
): string | undefined {
  if (labelWords.length < 2 || !itemSublabel) return undefined;
  const [firstWord] = labelWords;
  if (firstWord === undefined) return undefined;
  // The address often repeats the name first; the town is in what follows.
  const rawAddressKey = itemSublabel.startsWith(itemLabel)
    ? matchKey(itemSublabel.slice(itemLabel.length))
    : getSublabelKey();
  return words(rawAddressKey).includes(firstWord) ? labelWords.slice(1).join(" ") : undefined;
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
  tokens: readonly string[],
  tokenHasDigit: readonly boolean[],
  labelWords: readonly string[],
  getAddressWords: () => string[],
): boolean {
  // As in `startsWordLoosely`: a short name of one word has to be exact.
  const minLength = labelWords.length === 1 ? 5 : 4;
  const means = (token: string, hasDigit: boolean, word: string) =>
    token === word || (token.length >= minLength && !hasDigit && withinOneEdit(token, word));
  const firstToken = tokens[0];
  const firstWord = labelWords[0];
  if (
    firstToken === undefined ||
    firstWord === undefined ||
    !means(firstToken, tokenHasDigit[0] ?? false, firstWord)
  ) {
    return false;
  }
  for (let w = 0; w < labelWords.length; w++) {
    const word = labelWords[w];
    if (word === undefined) continue;
    let found = false;
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      if (token !== undefined && means(token, tokenHasDigit[t] ?? false, word)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  const addressWords = getAddressWords();
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    if (token === undefined) continue;
    if (addressWords.includes(token)) continue;
    const hasDigit = tokenHasDigit[t] ?? false;
    let matchedLabel = false;
    for (let w = 0; w < labelWords.length; w++) {
      const word = labelWords[w];
      if (word !== undefined && means(token, hasDigit, word)) {
        matchedLabel = true;
        break;
      }
    }
    if (!matchedLabel) return false;
  }
  return true;
}

function exactMatchScore(kind: SearchMatchKind): number {
  if (kind === "authoritative_code") return TEXT_SCORE.exactCode;
  if (kind === "explicit_alias" || kind === "explicit_reference") return TEXT_SCORE.exactExplicit;
  if (kind === "generated_acronym") return TEXT_SCORE.acronym;
  return TEXT_SCORE.exact;
}

export function textMatchScoreForLabel(
  type: AutocompleteResult["type"],
  itemLabel: string,
  itemSublabel: string | undefined,
  pq: PreparedQuery,
  cache?: LabelKeyCache,
): number {
  if (!pq.normalized) return 0;
  const key = queryKey(pq);
  let label: string;
  if (cache) {
    if (cache.labelKey === undefined) cache.labelKey = matchKey(itemLabel);
    label = cache.labelKey;
  } else {
    label = matchKey(itemLabel);
  }
  let sublabelKeyCached = cache?.sublabelKey;
  let sublabelWordsCached: string[] | undefined;
  const getSublabelKey = (): string => {
    if (sublabelKeyCached === undefined) {
      sublabelKeyCached = itemSublabel ? matchKey(itemSublabel) : "";
      if (cache) cache.sublabelKey = sublabelKeyCached;
    }
    return sublabelKeyCached;
  };
  const getSublabelWords = (): string[] => {
    if (sublabelWordsCached === undefined) sublabelWordsCached = words(getSublabelKey());
    return sublabelWordsCached;
  };

  if (
    label === key ||
    (label.length > 0 &&
      key.startsWith(`${label} `) &&
      isNameWithItsPlace(key, label, getSublabelKey()))
  ) {
    return TEXT_SCORE.exact;
  }
  // A category's name in the singular names it as fully: "museum" for Museums.
  if (type === "category" && label === queryKeyPlusS(pq)) return TEXT_SCORE.exact;
  if (label.startsWith(key)) return TEXT_SCORE.prefix;
  const labelWords = words(label);
  const local = nameWithoutItsTown(itemLabel, itemSublabel, labelWords, getSublabelKey);
  if (local === key) return TEXT_SCORE.exact;
  if (local?.startsWith(key)) return TEXT_SCORE.prefix;
  const tokens = queryTokens(pq);
  const tokenHasDigit = queryTokenHasDigit(pq);
  // A slip of one letter in a name typed from its start ("potsdamer plaz").
  const [firstLabelWord] = labelWords;
  if (
    firstLabelWord !== undefined &&
    startsWordLoosely(
      tokens[0] ?? "",
      tokenHasDigit[0] ?? false,
      firstLabelWord,
      tokens.length === 1,
    ) &&
    everyTokenStartsAWordLoosely(tokens, tokenHasDigit, labelWords)
  ) {
    return TEXT_SCORE.fuzzy;
  }
  if (isMisspeltNameWithItsPlace(tokens, tokenHasDigit, labelWords, getSublabelWords))
    return TEXT_SCORE.fuzzy;
  if (everyTokenStartsAWord(tokens, labelWords)) return TEXT_SCORE.wordPrefix;
  if (everyTokenStartsAWordAcross(tokens, labelWords, getSublabelWords())) {
    return TEXT_SCORE.contextWordPrefix;
  }
  const sublabelKey = getSublabelKey();
  let allContained = true;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token !== undefined && !label.includes(token) && !sublabelKey.includes(token)) {
      allContained = false;
      break;
    }
  }
  if (allContained) return TEXT_SCORE.contains;
  return TEXT_SCORE.other;
}

export function textMatchScorePrepared(
  item: AutocompleteResult,
  pq: PreparedQuery,
  searchMatchOverride?: SearchSuggestionMatch | null,
  cache?: LabelKeyCache,
): number {
  const normalizedQuery = pq.normalized;
  if (!normalizedQuery) return 0;
  const match =
    searchMatchOverride === undefined ? item.searchMatch : (searchMatchOverride ?? undefined);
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
    return Math.max(
      tagged,
      textMatchScoreForLabel(item.type, item.label, item.sublabel, pq, cache),
    );
  }
  if (match?.kind === "near_name") {
    // A typo of the name, as the provider found it; checked again here, so
    // only the slips a typo may have count.
    const edits = queryNearEdits(pq);
    const near = editDistance(normalizedQuery, match.normalized, edits) <= edits;
    return Math.max(
      near ? TEXT_SCORE.fuzzy : 0,
      textMatchScoreForLabel(item.type, item.label, item.sublabel, pq, cache),
    );
  }
  if (match?.normalized === normalizedQuery) {
    // "bar", "art" and "spa" are words before they are airport codes; a code
    // counts as one when typed like one, "BAR".
    if (match.kind === "authoritative_code" && !queryUppercaseAcronym(pq)) {
      return TEXT_SCORE.codeAsWord;
    }
    return exactMatchScore(match.kind);
  }
  // A category's name in the singular names it as fully: "museum" for Museums.
  if (item.type === "category" && match?.normalized === queryNormalizedPlusS(pq)) {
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
      textMatchScoreForLabel(item.type, match.value, undefined, pq),
      textMatchScoreForLabel(item.type, item.label, item.sublabel, pq, cache),
    );
  }

  return textMatchScoreForLabel(item.type, item.label, item.sublabel, pq, cache);
}

/**
 * How well `item` matches the typed `query`, from 0.15 (the provider returned
 * it but no query word appears in it) up to 1.4 (an exact official code).
 * Provider match evidence counts first, compared the way the provider
 * normalized it; the label, then label plus sublabel, are the fallbacks.
 */
export function textMatchScore(item: AutocompleteResult, query: string): number {
  return textMatchScorePrepared(item, prepareQuery(query));
}

export function proximityDistancePrepared(item: AutocompleteResult, proximity?: LngLat): number {
  if (!proximity || !item.coordinates) return UNKNOWN_PROXIMITY_METERS;
  return haversineDistance(item.coordinates, proximity);
}

function distanceFactorFromMetres(metres: number, halfCreditKm: number, reach = 1): number {
  if (metres === UNKNOWN_PROXIMITY_METERS) return 0;
  return 1 / (1 + metres / 1000 / (halfCreditKm * reach));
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
  const metres = proximityDistancePrepared(item, proximity);
  if (metres === UNKNOWN_PROXIMITY_METERS) return 0;
  return distanceFactorFromMetres(metres, halfCreditKmForZoom(zoom), reach);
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

export function tripReachPrepared(
  item: AutocompleteResult,
  ctx: PreparedScoreContext,
  precomputedProximity?: number,
): number {
  const metres = precomputedProximity ?? proximityDistancePrepared(item, ctx.proximity);
  return distanceFactorFromMetres(metres, ctx.halfCreditKm, TRIP_REACH);
}

/**
 * A square and its station, the Louvre museum and palace, a gate and the stop
 * named after it can count as one destination within a short walk.
 */
export function isSameDestination(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (!a.coordinates || !b.coordinates) return false;
  const nearby = haversineDistance(a.coordinates, b.coordinates) < SAME_PLACE_MAX_METERS;
  // Two branches of a business can share a name even across the street.
  // Only count them as one if the suggestions would also merge.
  if (
    nearby &&
    a.type === "poi" &&
    b.type === "poi" &&
    transitKind(a) !== "transit" &&
    transitKind(b) !== "transit" &&
    matchKey(a.label) === matchKey(b.label) &&
    compatibleCategories(a, b) &&
    needsEntityEvidence(a, b)
  ) {
    // A notable-place row and a geocoder can name the same destination.
    // Two shops sharing a brand's secondary Wikidata reference still compete.
    if (a.id.startsWith("wikidata:") || b.id.startsWith("wikidata:"))
      return !hasConflictingWikidata(a, b);
    return sameSuggestion(a, b);
  }
  return nearby;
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

function localityScorePrepared(
  item: AutocompleteResult,
  ctx: PreparedScoreContext,
  precomputedProximity?: number,
): number {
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
    default: {
      const metres = precomputedProximity ?? proximityDistancePrepared(item, ctx.proximity);
      return distanceFactorFromMetres(metres, ctx.halfCreditKm);
    }
  }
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

export function suggestionScorePrepared(
  item: RankedSuggestion,
  ctx: PreparedScoreContext,
  precomputedTextScore?: number,
  precomputedProximity?: number,
): number {
  const text = precomputedTextScore ?? textMatchScorePrepared(item, ctx.query);
  const locality = localityScorePrepared(item, ctx, precomputedProximity);
  if (!isPlaceRow(item)) return text + DISTANCE_WEIGHT * locality;
  const order =
    item.providerRank === undefined ? 0 : PROVIDER_ORDER_WEIGHT / (1 + item.providerRank);
  return text + DISTANCE_WEIGHT * locality + PROMINENCE_WEIGHT * fame(item, text) + order;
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

export function comparePreparedScores(
  aScore: number,
  aProximity: number,
  a: RankedSuggestion,
  bScore: number,
  bProximity: number,
  b: RankedSuggestion,
  query: PreparedQuery,
): number {
  const scoreDifference = bScore - aScore;
  if (scoreDifference !== 0) return scoreDifference;

  const proximityDifference = aProximity - bProximity;
  if (proximityDifference !== 0) return proximityDifference;

  const kindDifference = kindOrder(a, query) - kindOrder(b, query);
  if (kindDifference !== 0) return kindDifference;

  return a.id.localeCompare(b.id);
}

export function compareSearchSuggestions(
  a: AutocompleteResult,
  b: AutocompleteResult,
  context: SuggestionScoreContext,
): number {
  const ctx = prepareScoreContext(context);
  const aProx = proximityDistancePrepared(a, ctx.proximity);
  const bProx = proximityDistancePrepared(b, ctx.proximity);
  const aScore = suggestionScorePrepared(a, ctx, undefined, aProx);
  const bScore = suggestionScorePrepared(b, ctx, undefined, bProx);
  return comparePreparedScores(aScore, aProx, a, bScore, bProx, b, ctx.query);
}

/**
 * Order of kinds of place that fit the text equally well: the one it is the
 * name of ("theater" is also a term of cinemas), then the app's own
 * categories, then those of the tagging schema as its search ranked them.
 */
function kindOrder(item: RankedSuggestion, query: PreparedQuery): number {
  if (item.type !== "category" || isNameOf(query.normalized, item.label)) return 0;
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
function transitKind(
  item: AutocompleteResult,
  transitRawCache?: Map<string, boolean>,
): "transit" | "other" | "unknown" {
  if (item.type === "transit_stop") return "transit";
  if (item.rawCategory) {
    if (item.rawCategory === AIRPORT_RAW_CATEGORY) return "other";
    if (transitRawCache) {
      let cached = transitRawCache.get(item.rawCategory);
      if (cached === undefined) {
        cached = isTransitRawCategory(item.rawCategory);
        transitRawCache.set(item.rawCategory, cached);
      }
      return cached ? "transit" : "other";
    }
    return isTransitRawCategory(item.rawCategory) ? "transit" : "other";
  }
  return item.type === "poi" ? "unknown" : "other";
}

function categoryKeyFromRaw(rawCategory: string | undefined): string {
  if (!rawCategory) return "";
  const trimmed = rawCategory.trim().toLowerCase();
  return trimmed.includes(" ") ? trimmed.replace(SPACE_RUN_RE, "/") : trimmed;
}

function categoryKey(item: AutocompleteResult): string {
  return categoryKeyFromRaw(item.rawCategory);
}

/** Named geographic features and landmark catalogs retain their spatial reconciliation. */
function isLandmarkCategory(category: string): boolean {
  return LANDMARK_PREFIX_RE.test(category) || LANDMARK_EXACT_RE.test(category);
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
  precomputedLabelKey?: string,
  precomputedTextKey?: string,
): string | undefined {
  if (!text) return undefined;
  let address = precomputedTextKey ?? matchKey(text);
  const label = precomputedLabelKey ?? matchKey(item.label);
  if (label && address.startsWith(`${label} `)) address = address.slice(label.length + 1);
  const tokens = words(address);
  if (tokens.length < 3) return undefined;
  const firstComma = text.indexOf(",");
  const firstPart = matchKey(firstComma === -1 ? text : text.slice(0, firstComma));
  let street: string;
  if (firstPart === label) {
    if (firstComma === -1) {
      street = "";
    } else {
      const secondComma = text.indexOf(",", firstComma + 1);
      street = matchKey(
        secondComma === -1 ? text.slice(firstComma + 1) : text.slice(firstComma + 1, secondComma),
      );
    }
  } else {
    street = firstPart;
  }
  if (label && street.startsWith(`${label} `)) street = street.slice(label.length + 1);
  const streetTokens = words(street);
  // A postcode in a later locality component is not a house number.
  let hasHouseNumber = false;
  let hasStreetTerm = false;
  for (let i = 0; i < streetTokens.length; i++) {
    const token = streetTokens[i];
    if (token === undefined) continue;
    if (!hasHouseNumber && HOUSE_NUMBER_TOKEN_RE.test(token)) hasHouseNumber = true;
    if (!hasStreetTerm && (STREET_SUFFIX_RE.test(token) || STREET_PREFIX_RE.test(token))) {
      hasStreetTerm = true;
    }
    if (hasHouseNumber && hasStreetTerm) return address;
  }
  // A short postcode also looks like a house number. Require a recognized
  // street term rather than interpreting arbitrary locality text as a street.
  // This deliberately leaves unsupported address formats to shared identity.
  return undefined;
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
  return compatibleCategories(a, b);
}

// A car park can share the mall's name without being another branch.
function compatibleCategories(a: AutocompleteResult, b: AutocompleteResult): boolean {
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

function mergeDuplicatePrepared(
  stronger: RankedSuggestion,
  weaker: RankedSuggestion,
  pq: PreparedQuery,
  strongerTextScore: number,
  strongerCache?: LabelKeyCache,
): RankedSuggestion {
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
    textMatchScorePrepared(stronger, pq, weaker.searchMatch, strongerCache) > strongerTextScore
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

/**
 * Spatial grid constants for non-transit POI duplicate lookup.
 * `scoreConflationPair` always rejects pairs beyond `DEFAULT_CONFLATION_THRESHOLDS.softWindowM`
 * (120 m, at most ~0.00108° in latitude). Cells are sized conservatively above 120 m, with
 * latitude-scaled longitude neighborhood span and an overflow list for high-latitude,
 * antimeridian, or non-finite coordinates.
 */
const POI_GRID_MAX_LAT = 85;
const POI_GRID_MAX_LNG = 179.5;
const POI_CELL_LAT_DEG = 0.0015;
const POI_CELL_LNG_DEG = 0.002;
const POI_MAX_LAT_PAD_DEG = 0.0012;
const POI_CELL_LAT_OFFSET = 60_000;
const POI_CELL_LNG_OFFSET = 100_000;
const POI_CELL_STRIDE = 262_144;

function isPoiGridSafe(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= POI_GRID_MAX_LAT &&
    Math.abs(lng) <= POI_GRID_MAX_LNG
  );
}

function poiGridCellKey(lng: number, lat: number): number {
  const cx = Math.floor(lng / POI_CELL_LNG_DEG) + POI_CELL_LNG_OFFSET;
  const cy = Math.floor(lat / POI_CELL_LAT_DEG) + POI_CELL_LAT_OFFSET;
  return cx * POI_CELL_STRIDE + cy;
}

function poiGridLngNeighborRange(lat: number): number {
  const worstLat = Math.min(89, Math.abs(lat) + POI_CELL_LAT_DEG);
  const maxLngDeg = POI_MAX_LAT_PAD_DEG / Math.cos((worstLat * Math.PI) / 180);
  return Math.ceil(maxLngDeg / POI_CELL_LNG_DEG);
}

interface PreparedEntry extends LabelKeyCache {
  item: RankedSuggestion;
  textScore: number;
  score: number;
  proximity: number;
  normalizedLabel: string;
  transitKind: "transit" | "other" | "unknown";
  categoryKey: string;
  isLandmark: boolean;
  sourceDomain: string | undefined;
  wikidata: string | undefined;
  hasIcaoOrIata: boolean;
  isWikidataId: boolean;
  hasWikidataIdField: boolean;
  hasFame: boolean;
  idEntries: ReadonlyArray<readonly [string, string | undefined]> | undefined;
  sublabelAddressKeyComputed: boolean;
  sublabelAddressKey: string | undefined;
  phonesComputed: boolean;
  phones: string[] | undefined;
  conflationPoint: ConflationPoint | undefined;
}

function createPreparedEntry(
  item: RankedSuggestion,
  ctx: PreparedScoreContext,
  transitRawCache: Map<string, boolean>,
): PreparedEntry {
  const proximity = proximityDistancePrepared(item, ctx.proximity);
  const isWikidataId = item.id.startsWith("wikidata:");
  const catKey = categoryKeyFromRaw(item.rawCategory);
  const entry: PreparedEntry = {
    item,
    textScore: 0,
    score: 0,
    proximity,
    normalizedLabel: normalizeSearchTerm(item.label),
    transitKind: transitKind(item, transitRawCache),
    categoryKey: catKey,
    isLandmark: catKey !== "" && isLandmarkCategory(catKey),
    sourceDomain: sourceDomain(item),
    wikidata: item.ids?.wikidata ?? (isWikidataId ? item.id.slice(9) : undefined),
    hasIcaoOrIata: Boolean(item.ids?.icao || item.ids?.iata),
    isWikidataId,
    hasWikidataIdField: Boolean(item.ids?.wikidata),
    hasFame: (item.fame ?? 0) > 0,
    idEntries: item.ids ? Object.entries(item.ids) : undefined,
    labelKey: undefined,
    sublabelKey: undefined,
    sublabelAddressKeyComputed: false,
    sublabelAddressKey: undefined,
    phonesComputed: false,
    phones: undefined,
    conflationPoint: undefined,
  };
  entry.textScore = textMatchScorePrepared(item, ctx.query, undefined, entry);
  entry.score = suggestionScorePrepared(item, ctx, entry.textScore, proximity);
  return entry;
}

function getEntryLabelKey(entry: PreparedEntry): string {
  if (entry.labelKey === undefined) entry.labelKey = matchKey(entry.item.label);
  return entry.labelKey;
}

function getEntryConcreteAddressKey(entry: PreparedEntry): string | undefined {
  if (!entry.sublabelAddressKeyComputed) {
    entry.sublabelAddressKeyComputed = true;
    const text = entry.item.sublabel ?? "";
    if (!text) {
      entry.sublabelAddressKey = undefined;
    } else {
      if (entry.sublabelKey === undefined) entry.sublabelKey = matchKey(text);
      entry.sublabelAddressKey = concreteAddressKey(
        entry.item,
        text,
        getEntryLabelKey(entry),
        entry.sublabelKey,
      );
    }
  }
  return entry.sublabelAddressKey;
}

function getEntryConflationPoint(entry: PreparedEntry, [lng, lat]: LngLat): ConflationPoint {
  if (entry.conflationPoint === undefined) {
    const item = entry.item;
    if (!entry.phonesComputed) {
      entry.phonesComputed = true;
      entry.phones =
        "phone" in item && typeof item.phone === "string" ? parsePhones(item.phone) : undefined;
    }
    const sublabelKey = getEntryConcreteAddressKey(entry);
    const addressKey =
      sublabelKey ??
      (item.address ? concreteAddressKey(item, item.address, getEntryLabelKey(entry)) : undefined);
    entry.conflationPoint = {
      id: item.id,
      name: item.label,
      lat,
      lng,
      category: entry.categoryKey || undefined,
      addressKey,
      phones: entry.phones,
    };
  }
  return entry.conflationPoint;
}

function hasSharedNonPoiIdentityPrepared(a: PreparedEntry, b: PreparedEntry): boolean {
  const aEntries = a.idEntries;
  if (!aEntries) return false;
  const bIds = b.item.ids;
  for (let i = 0; i < aEntries.length; i++) {
    const pair = aEntries[i];
    if (pair !== undefined && pair[1] !== "" && bIds?.[pair[0]] === pair[1]) return true;
  }
  return false;
}

function needsEntityEvidencePrepared(a: PreparedEntry, b: PreparedEntry): boolean {
  const aHasCat = a.categoryKey !== "";
  const bHasCat = b.categoryKey !== "";
  if ((aHasCat && !a.isLandmark) || (bHasCat && !b.isLandmark)) return true;
  if (aHasCat || bHasCat) return false;
  if (a.hasIcaoOrIata || b.hasIcaoOrIata) return false;
  const poiPair = a.item.type === "poi" && b.item.type === "poi";
  const aCatalogued = (poiPair ? a.isWikidataId : a.hasWikidataIdField) && a.hasFame;
  const bCatalogued = (poiPair ? b.isWikidataId : b.hasWikidataIdField) && b.hasFame;
  return !aCatalogued && !bCatalogued;
}

function compatibleBusinessSourcesPrepared(a: PreparedEntry, b: PreparedEntry): boolean {
  if (!a.sourceDomain || !b.sourceDomain || a.sourceDomain === b.sourceDomain) return false;
  return !a.categoryKey || !b.categoryKey || a.categoryKey === b.categoryKey;
}

function sameSuggestionPrepared(a: PreparedEntry, b: PreparedEntry): boolean {
  const ai = a.item;
  const bi = b.item;
  if (ai.id === bi.id) return true;
  const aTransit = a.transitKind;
  const bTransit = b.transitKind;
  const hasTransit = aTransit === "transit" || bTransit === "transit";
  const poiPair = ai.type === "poi" && bi.type === "poi" && !hasTransit;
  const shared = poiPair ? hasSharedPoiIdentity(ai, bi) : hasSharedNonPoiIdentityPrepared(a, b);
  if (shared) return true;
  const aCoords = ai.coordinates;
  const bCoords = bi.coordinates;
  if (!aCoords || !bCoords) return false;
  if (!poiPair && a.normalizedLabel !== b.normalizedLabel) return false;
  if (hasTransit && (aTransit === "other" || bTransit === "other")) return false;
  if (!hasTransit && (ai.type === "poi" || bi.type === "poi")) {
    if (a.wikidata && b.wikidata && a.wikidata !== b.wikidata) return false;
    const business = needsEntityEvidencePrepared(a, b);
    if (business && !compatibleBusinessSourcesPrepared(a, b)) return false;
    if (poiPair) {
      if (
        haversineMeters(aCoords[1], aCoords[0], bCoords[1], bCoords[0]) >
        DEFAULT_CONFLATION_THRESHOLDS.softWindowM
      ) {
        return false;
      }
      const aPoint = getEntryConflationPoint(a, aCoords);
      const bPoint = getEntryConflationPoint(b, bCoords);
      // Mirror scoreConflationPair's exact phone/address gates before paying for nameSimilarity.
      const aPhones = aPoint.phones;
      const bPhones = bPoint.phones;
      const phonesBoth =
        aPhones !== undefined && aPhones.length > 0 && bPhones !== undefined && bPhones.length > 0;
      let phonesShare = false;
      if (phonesBoth) {
        for (let i = 0; i < aPhones.length; i++) {
          const phone = aPhones[i];
          if (phone !== undefined && bPhones.includes(phone)) {
            phonesShare = true;
            break;
          }
        }
        if (!phonesShare) return false;
      }
      const categoriesMatch =
        aPoint.category === undefined ||
        bPoint.category === undefined ||
        aPoint.category === bPoint.category;
      if (phonesShare && categoriesMatch) return true;
      if (aPoint.addressKey && bPoint.addressKey) {
        if (aPoint.addressKey !== bPoint.addressKey) return false;
      } else if (business) {
        // Conflation points built from suggestions never carry wikidata or website;
        // without shared phones or matching concrete addresses, business pairs can only
        // reach spatial-name (which is rejected for business pairs) or null.
        return false;
      }
      const match = scoreConflationPair(aPoint, bPoint, DEFAULT_CONFLATION_THRESHOLDS);
      return match !== null && (!business || match.method !== "spatial-name");
    }
    const left = getEntryConcreteAddressKey(a);
    const right = getEntryConcreteAddressKey(b);
    if (left && right && left !== right) return false;
    if (business && (!left || left !== right)) return false;
  }
  const maxMeters = isCityFromTwoSources(ai, bi) ? SAME_CITY_MAX_METERS : SAME_PLACE_MAX_METERS;
  return haversineDistance(aCoords, bCoords) < maxMeters;
}

function pushBucket<K>(map: Map<K, number[]>, key: K, value: number): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(value);
  else map.set(key, [value]);
}

export function mergeAutocompleteSuggestions(
  items: readonly AutocompleteResult[],
  context: SuggestionScoreContext,
): AutocompleteResult[] {
  const count = items.length;
  if (count === 0) return [];

  const preparedContext = prepareScoreContext(context);
  const transitRawCache = new Map<string, boolean>();
  const seenProviderRank = new Map<string, number>();
  const prepared = new Array<PreparedEntry>(count);

  for (let i = 0; i < count; i++) {
    const rawItem = items[i];
    if (!rawItem) continue;
    let ranked: RankedSuggestion;
    if (rawItem.provider) {
      const providerRank = seenProviderRank.get(rawItem.provider) ?? 0;
      seenProviderRank.set(rawItem.provider, providerRank + 1);
      ranked = { ...rawItem, providerRank };
    } else {
      ranked = rawItem;
    }
    prepared[i] = createPreparedEntry(ranked, preparedContext, transitRawCache);
  }

  prepared.sort((a, b) =>
    comparePreparedScores(
      a.score,
      a.proximity,
      a.item,
      b.score,
      b.proximity,
      b.item,
      preparedContext.query,
    ),
  );

  const mergedEntries: PreparedEntry[] = [];
  const byId = new Map<string, number[]>();
  const bySchemeId = new Map<string, number[]>();
  const byOvertureOrGers = new Map<string, number[]>();
  const undefinedIdOverflow: number[] = [];
  const byNonPoiLabel = new Map<string, number[]>();
  const byPoiLabel = new Map<string, number[]>();
  const poiGrid = new Map<number, number[]>();
  const poiOverflow: number[] = [];
  const allPoiIndices: number[] = [];
  const seenStamp = new Int32Array(count);
  let stamp = 0;

  const indexIds = (
    idx: number,
    idEntries: ReadonlyArray<readonly [string, string | undefined]> | undefined,
    prevIds?: Record<string, string | undefined>,
  ): void => {
    if (!idEntries) return;
    for (let i = 0; i < idEntries.length; i++) {
      const pair = idEntries[i];
      if (!pair) continue;
      const [scheme, value] = pair;
      if (prevIds && Object.hasOwn(prevIds, scheme) && prevIds[scheme] === value) continue;
      if (value === undefined) {
        if (!undefinedIdOverflow.includes(idx)) undefinedIdOverflow.push(idx);
      } else if (value !== "") {
        pushBucket(bySchemeId, `${scheme}\0${value}`, idx);
        if (scheme === "overture" || scheme === "gers") {
          pushBucket(byOvertureOrGers, value, idx);
        }
      }
    }
  };

  const indexNewEntry = (idx: number, entry: PreparedEntry): void => {
    pushBucket(byId, entry.item.id, idx);
    indexIds(idx, entry.idEntries);
    const coords = entry.item.coordinates;
    if (!coords) return;
    if (entry.item.type === "poi" && entry.transitKind !== "transit") {
      pushBucket(byPoiLabel, entry.normalizedLabel, idx);
      allPoiIndices.push(idx);
      const [lng, lat] = coords;
      if (isPoiGridSafe(lat, lng)) {
        pushBucket(poiGrid, poiGridCellKey(lng, lat), idx);
      } else {
        poiOverflow.push(idx);
      }
    } else {
      pushBucket(byNonPoiLabel, entry.normalizedLabel, idx);
    }
  };

  const updateEntryAfterMerge = (
    idx: number,
    entry: PreparedEntry,
    updated: RankedSuggestion,
  ): void => {
    const prev = entry.item;
    const prevTransit = entry.transitKind;
    entry.item = updated;
    if (updated.searchMatch !== prev.searchMatch) {
      entry.textScore = textMatchScorePrepared(updated, preparedContext.query, undefined, entry);
    }
    entry.score = suggestionScorePrepared(
      updated,
      preparedContext,
      entry.textScore,
      entry.proximity,
    );
    if (updated.rawCategory !== prev.rawCategory) {
      entry.transitKind = transitKind(updated, transitRawCache);
      entry.categoryKey = categoryKeyFromRaw(updated.rawCategory);
      entry.isLandmark = entry.categoryKey !== "" && isLandmarkCategory(entry.categoryKey);
      entry.conflationPoint = undefined;
      if (
        prevTransit !== "transit" &&
        entry.transitKind === "transit" &&
        updated.type === "poi" &&
        updated.coordinates
      ) {
        pushBucket(byNonPoiLabel, entry.normalizedLabel, idx);
      }
    }
    if (updated.address !== prev.address) {
      entry.conflationPoint = undefined;
    }
    entry.hasFame = (updated.fame ?? 0) > 0;
    if (updated.ids !== prev.ids) {
      entry.wikidata =
        updated.ids?.wikidata ?? (entry.isWikidataId ? updated.id.slice(9) : undefined);
      entry.hasIcaoOrIata = Boolean(updated.ids?.icao || updated.ids?.iata);
      entry.hasWikidataIdField = Boolean(updated.ids?.wikidata);
      entry.idEntries = updated.ids ? Object.entries(updated.ids) : undefined;
      indexIds(idx, entry.idEntries, prev.ids);
    }
  };

  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i];
    if (!entry) continue;
    const item = entry.item;
    if (item.type === "category" || item.type === "brand") {
      if (entry.textScore >= MIN_SUGGESTION_TEXT_SCORE) {
        const newIdx = mergedEntries.length;
        mergedEntries.push(entry);
        indexNewEntry(newIdx, entry);
      }
      continue;
    }

    stamp += 1;
    let bestIndex = Number.MAX_SAFE_INTEGER;
    const considerOrdered = (list: readonly number[] | undefined): void => {
      if (!list) return;
      for (let j = 0; j < list.length; j++) {
        const idx = list[j];
        if (idx === undefined) continue;
        if (idx >= bestIndex) break;
        if (seenStamp[idx] === stamp) continue;
        seenStamp[idx] = stamp;
        const candidate = mergedEntries[idx];
        if (candidate && sameSuggestionPrepared(candidate, entry)) {
          bestIndex = idx;
          break;
        }
      }
    };
    const considerUnordered = (list: readonly number[] | undefined): void => {
      if (!list) return;
      for (let j = 0; j < list.length; j++) {
        const idx = list[j];
        if (idx === undefined || idx >= bestIndex || seenStamp[idx] === stamp) continue;
        seenStamp[idx] = stamp;
        const candidate = mergedEntries[idx];
        if (candidate && sameSuggestionPrepared(candidate, entry)) {
          bestIndex = idx;
        }
      }
    };

    considerOrdered(byId.get(item.id));

    if (bestIndex > 0) {
      const idEntries = entry.idEntries;
      if (idEntries) {
        for (let j = 0; j < idEntries.length; j++) {
          const pair = idEntries[j];
          if (!pair) continue;
          const [scheme, value] = pair;
          if (value !== undefined && value !== "") {
            considerUnordered(bySchemeId.get(`${scheme}\0${value}`));
            if (scheme === "overture" || scheme === "gers") {
              considerUnordered(byOvertureOrGers.get(value));
            }
          }
        }
      }
      if (undefinedIdOverflow.length > 0) {
        considerUnordered(undefinedIdOverflow);
      }
    }

    const coords = item.coordinates;
    if (bestIndex > 0 && coords) {
      const isNonTransitPoi = item.type === "poi" && entry.transitKind !== "transit";
      considerUnordered(byNonPoiLabel.get(entry.normalizedLabel));
      if (!isNonTransitPoi) {
        considerOrdered(byPoiLabel.get(entry.normalizedLabel));
      } else {
        const [lng, lat] = coords;
        if (!isPoiGridSafe(lat, lng)) {
          considerOrdered(allPoiIndices);
        } else {
          const cx = Math.floor(lng / POI_CELL_LNG_DEG) + POI_CELL_LNG_OFFSET;
          const cy = Math.floor(lat / POI_CELL_LAT_DEG) + POI_CELL_LAT_OFFSET;
          const dxRange = poiGridLngNeighborRange(lat);
          for (let dx = -dxRange; dx <= dxRange; dx++) {
            const rowBase = (cx + dx) * POI_CELL_STRIDE;
            for (let dy = -1; dy <= 1; dy++) {
              considerOrdered(poiGrid.get(rowBase + (cy + dy)));
            }
          }
          if (poiOverflow.length > 0) {
            considerOrdered(poiOverflow);
          }
        }
      }
    }

    const providers = providerIds(item);
    const normalizedItem: RankedSuggestion = {
      ...item,
      contributingProviders: providers.length > 0 ? providers : undefined,
    };
    const duplicateEntry = bestIndex < mergedEntries.length ? mergedEntries[bestIndex] : undefined;
    if (!duplicateEntry) {
      entry.item = normalizedItem;
      const newIdx = mergedEntries.length;
      mergedEntries.push(entry);
      indexNewEntry(newIdx, entry);
    } else {
      const updated = mergeDuplicatePrepared(
        duplicateEntry.item,
        normalizedItem,
        preparedContext.query,
        duplicateEntry.textScore,
        duplicateEntry,
      );
      if (updated !== duplicateEntry.item) {
        updateEntryAfterMerge(bestIndex, duplicateEntry, updated);
      }
    }
  }

  // A lower-ranked duplicate can supply fame or a better name match.
  mergedEntries.sort((a, b) =>
    comparePreparedScores(
      a.score,
      a.proximity,
      a.item,
      b.score,
      b.proximity,
      b.item,
      preparedContext.query,
    ),
  );
  return mergedEntries.map((entry) => entry.item);
}
