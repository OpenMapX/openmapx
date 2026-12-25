import type { LabeledPlace, LngLat, SavedPlace } from "@openmapx/core";
import { makeId, normalizeSearchTerm } from "@openmapx/core";
import { haversineDistance } from "@openmapx/core/coordinates";
import { savedMatchKeys } from "@openmapx/core/place-ids";
import { type SavedRow, toSavedRow } from "./localSuggestions";

const NON_ASCII_ALNUM = /[^a-z0-9]+/g;
const APOSTROPHES = /['’ʼ`]/u;
const APOSTROPHES_GLOBAL = /['’ʼ`]/gu;
const WORD_FORM_ESZETT = /ß/gu;
const WORD_FORM_STR = /str(?= |$)/gu;
const WORD_FORM_HBF = /(^| )hbf(?= |$)/gu;
const WORD_FORM_BHF = /(^| )bhf(?= |$)/gu;
const DIGIT_PATTERN = /\d/u;

const TIER_EXACT = 0;
const TIER_PREFIX = 1;
const TIER_FUZZY = 2;
const TIER_WORD_PREFIX = 3;
const TIER_CONTEXT_WORD_PREFIX = 4;
const TIER_CONTAINS = 5;
const TIER_OTHER = 6;
const TIER_COUNT = 7;

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/** ASCII fast path that matches `normalizeSearchTerm` identically for every input. */
export function fastNormalizeSearchTerm(raw: string): string {
  if (!raw) return "";
  if (isAscii(raw)) {
    return raw.toLowerCase().replace(NON_ASCII_ALNUM, " ").trim();
  }
  return normalizeSearchTerm(raw);
}

function applyWordForms(normalized: string): string {
  let key = normalized;
  if (key.includes("ß")) key = key.replace(WORD_FORM_ESZETT, "ss");
  if (key.includes("str")) key = key.replace(WORD_FORM_STR, "strasse");
  if (key.includes("hbf")) key = key.replace(WORD_FORM_HBF, "$1hauptbahnhof");
  if (key.includes("bhf")) key = key.replace(WORD_FORM_BHF, "$1bahnhof");
  return key;
}

function matchKeyFromNormalized(raw: string, normalized: string): string {
  const base = APOSTROPHES.test(raw)
    ? fastNormalizeSearchTerm(raw.replace(APOSTROPHES_GLOBAL, ""))
    : normalized;
  return applyWordForms(base);
}

function splitWords(normalized: string): string[] {
  return normalized ? normalized.split(" ") : [];
}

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

function startsWordLoosely(
  token: string,
  hasDigit: boolean,
  word: string,
  alone: boolean,
): boolean {
  if (word.startsWith(token)) return true;
  if (token.length < (alone ? 5 : 4) || hasDigit) return false;
  for (let delta = -1; delta <= 1; delta++) {
    const length = token.length + delta;
    if (length <= word.length && withinOneEdit(token, word.slice(0, length))) return true;
  }
  return false;
}

function everyTokenStartsAWordLoosely(
  tokens: readonly string[],
  tokenHasDigit: readonly boolean[],
  candidates: readonly string[],
): boolean {
  const alone = tokens.length === 1;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    if (token === undefined) continue;
    const hasDigit = tokenHasDigit[t] ?? false;
    let matched = false;
    for (const candidate of candidates) {
      if (startsWordLoosely(token, hasDigit, candidate, alone)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function everyTokenStartsAWord(tokens: readonly string[], candidates: readonly string[]): boolean {
  for (const token of tokens) {
    let matched = false;
    for (const candidate of candidates) {
      if (candidate.startsWith(token)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function everyTokenStartsAWordInPair(
  tokens: readonly string[],
  first: readonly string[],
  second: readonly string[],
): boolean {
  for (const token of tokens) {
    let matched = false;
    for (const candidate of first) {
      if (candidate.startsWith(token)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (const candidate of second) {
        if (candidate.startsWith(token)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) return false;
  }
  return true;
}

function isNameWithItsPlace(
  key: string,
  label: string,
  address: string,
  addressWords: readonly string[],
): boolean {
  if (
    !label ||
    key.length <= label.length ||
    key.charCodeAt(label.length) !== 32 ||
    !key.startsWith(label)
  ) {
    return false;
  }
  let placeWords: readonly string[];
  if (address === label) {
    placeWords = [];
  } else if (
    address.length > label.length &&
    address.charCodeAt(label.length) === 32 &&
    address.startsWith(label)
  ) {
    placeWords = splitWords(address.slice(label.length + 1));
  } else {
    placeWords = addressWords;
  }
  for (const token of splitWords(key.slice(label.length + 1))) {
    if (!placeWords.includes(token)) return false;
  }
  return true;
}

function isMisspeltNameWithItsPlace(
  tokens: readonly string[],
  tokenHasDigit: readonly boolean[],
  labelWords: readonly string[],
  addressWords: readonly string[],
): boolean {
  const minLength = labelWords.length === 1 ? 5 : 4;
  const means = (tokenIndex: number, word: string) => {
    const token = tokens[tokenIndex];
    if (token === undefined) return false;
    return (
      token === word ||
      (token.length >= minLength && !tokenHasDigit[tokenIndex] && withinOneEdit(token, word))
    );
  };
  const firstWord = labelWords[0];
  if (tokens.length === 0 || firstWord === undefined || !means(0, firstWord)) return false;
  for (const word of labelWords) {
    let matched = false;
    for (let t = 0; t < tokens.length; t++) {
      if (means(t, word)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    if (token === undefined || addressWords.includes(token)) continue;
    let matched = false;
    for (const word of labelWords) {
      if (means(t, word)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function computeNameWithoutItsTown(
  label: string,
  sublabel: string | undefined,
  labelWords: readonly string[],
  sublabelWords: readonly string[],
): string | undefined {
  if (labelWords.length < 2 || !sublabel) return undefined;
  const [firstWord] = labelWords;
  if (firstWord === undefined) return undefined;
  const addressWords = sublabel.startsWith(label)
    ? splitWords(
        applyWordForms(
          fastNormalizeSearchTerm(sublabel.slice(label.length).replace(APOSTROPHES_GLOBAL, "")),
        ),
      )
    : sublabelWords;
  return addressWords.includes(firstWord) ? labelWords.slice(1).join(" ") : undefined;
}

interface IndexedSavedEntry {
  place: SavedPlace | LabeledPlace;
  id: string;
  placeId: string;
  label: string;
  sublabel: string | undefined;
  coordinates: LngLat;
  normLabel: string;
  normName: string;
  normAddress: string;
  keyLabel: string;
  keySublabel: string;
  labelWords: readonly string[];
  sublabelWords: readonly string[];
  localName: string | undefined;
  matchKeys: readonly string[];
  hasSharedKey: boolean;
}

export interface SavedPlaceIndex {
  readonly entries: readonly IndexedSavedEntry[];
  readonly keyToIndices: ReadonlyMap<string, number | number[]>;
}

interface CompiledQuery {
  term: string;
  key: string;
  tokens: readonly string[];
  tokenHasDigit: readonly boolean[];
}

function buildIndex(
  places: readonly (SavedPlace | LabeledPlace)[],
  labelFor: (place: SavedPlace | LabeledPlace) => string,
): SavedPlaceIndex {
  const entries: IndexedSavedEntry[] = new Array(places.length);
  const keyToIndices = new Map<string, number | number[]>();

  for (let i = 0; i < places.length; i++) {
    const place = places[i];
    if (!place) continue;
    const labeled = "label" in place;
    const label = labelFor(place);
    const id = labeled ? `labeled-${place.id}` : `saved-${place.id}`;
    const placeId =
      place.placeId ??
      makeId(labeled ? "label" : "saved", labeled ? { label: place.id } : { saved: place.id });
    const sublabel = labeled
      ? place.name + (place.address ? ` — ${place.address}` : "")
      : (place.address ?? undefined);

    const normLabel = label ? fastNormalizeSearchTerm(label) : "";
    const normName =
      place.name === label ? normLabel : place.name ? fastNormalizeSearchTerm(place.name) : "";
    const normAddress =
      place.address === label
        ? normLabel
        : place.address === place.name
          ? normName
          : place.address
            ? fastNormalizeSearchTerm(place.address)
            : "";

    const keyLabel = matchKeyFromNormalized(label, normLabel);
    const normSublabel = !sublabel
      ? ""
      : sublabel === place.address
        ? normAddress
        : sublabel === place.name
          ? normName
          : fastNormalizeSearchTerm(sublabel);
    const keySublabel = sublabel ? matchKeyFromNormalized(sublabel, normSublabel) : "";
    const labelWords = splitWords(keyLabel);
    const sublabelWords = splitWords(keySublabel);
    const localName = computeNameWithoutItsTown(label, sublabel, labelWords, sublabelWords);
    const matchKeys = savedMatchKeys(placeId, place.ids);

    const entry: IndexedSavedEntry = {
      place,
      id,
      placeId,
      label,
      sublabel,
      coordinates: [place.lng, place.lat],
      normLabel,
      normName,
      normAddress,
      keyLabel,
      keySublabel,
      labelWords,
      sublabelWords,
      localName,
      matchKeys,
      hasSharedKey: false,
    };
    entries[i] = entry;

    for (const key of matchKeys) {
      const existing = keyToIndices.get(key);
      if (existing === undefined) {
        keyToIndices.set(key, i);
      } else if (typeof existing === "number") {
        const prevEntry = entries[existing];
        if (prevEntry) prevEntry.hasSharedKey = true;
        entry.hasSharedKey = true;
        keyToIndices.set(key, [existing, i]);
      } else {
        entry.hasSharedKey = true;
        existing.push(i);
      }
    }
  }

  return { entries, keyToIndices };
}

export function buildSavedPlaceIndex(places: readonly SavedPlace[]): SavedPlaceIndex {
  return buildIndex(places, (place) => place.name || place.address || "");
}

export function buildLabeledPlaceIndex(
  places: readonly LabeledPlace[],
  homeLabel: string,
  workLabel: string,
): SavedPlaceIndex {
  return buildIndex(places, (place) => {
    const labeled = place as LabeledPlace;
    if (labeled.label === "home") return homeLabel;
    if (labeled.label === "work") return workLabel;
    return labeled.label;
  });
}

function entryMatchesTerm(entry: IndexedSavedEntry, term: string): boolean {
  return (
    (entry.normLabel.length > 0 && entry.normLabel.includes(term)) ||
    (entry.normName.length > 0 &&
      entry.normName !== entry.normLabel &&
      entry.normName.includes(term)) ||
    (entry.normAddress.length > 0 &&
      entry.normAddress !== entry.normLabel &&
      entry.normAddress !== entry.normName &&
      entry.normAddress.includes(term))
  );
}

/**
 * Exact `textMatchScore` tier for a `labeled_place` row (no `searchMatch`),
 * returning `-1` early when the entry cannot reach `maxTier`.
 */
function scoreTierForEntry(
  entry: IndexedSavedEntry,
  query: CompiledQuery,
  maxTier: number,
): number {
  const { key, tokens, tokenHasDigit } = query;
  const { keyLabel, keySublabel, labelWords, sublabelWords, localName } = entry;

  if (keyLabel === key || isNameWithItsPlace(key, keyLabel, keySublabel, sublabelWords)) {
    return TIER_EXACT;
  }
  if (keyLabel.startsWith(key)) {
    return TIER_PREFIX <= maxTier ? TIER_PREFIX : -1;
  }
  if (localName !== undefined) {
    if (localName === key) return TIER_EXACT;
    if (localName.startsWith(key)) return TIER_PREFIX <= maxTier ? TIER_PREFIX : -1;
  }
  if (maxTier < TIER_FUZZY) return -1;

  const firstLabelWord = labelWords[0];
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
    return TIER_FUZZY;
  }
  if (isMisspeltNameWithItsPlace(tokens, tokenHasDigit, labelWords, sublabelWords)) {
    return TIER_FUZZY;
  }
  if (maxTier < TIER_WORD_PREFIX) return -1;

  if (everyTokenStartsAWord(tokens, labelWords)) return TIER_WORD_PREFIX;
  if (maxTier < TIER_CONTEXT_WORD_PREFIX) return -1;

  if (everyTokenStartsAWordInPair(tokens, labelWords, sublabelWords)) {
    return TIER_CONTEXT_WORD_PREFIX;
  }
  if (maxTier < TIER_CONTAINS) return -1;

  for (const token of tokens) {
    if (!keyLabel.includes(token) && !keySublabel.includes(token)) {
      return maxTier >= TIER_OTHER ? TIER_OTHER : -1;
    }
  }
  return TIER_CONTAINS;
}

export interface MatchedSavedPlaces {
  readonly tiers: readonly (readonly IndexedSavedEntry[])[];
  readonly hasMatchKey: (key: string) => boolean;
}

const EMPTY_MATCHED: MatchedSavedPlaces = {
  tiers: [],
  hasMatchKey: () => false,
};

/**
 * Match and deduplicate labeled + saved places for `query` without touching
 * `mapCenter` or `mapZoom`. Because a `labeled_place`'s primary score depends
 * only on `query`, only the highest score tiers needed to fill `limit` rows
 * can ever appear in the top `limit` for any viewport position.
 */
export function matchIndexedSavedPlaces(
  labeledIndex: SavedPlaceIndex,
  savedIndex: SavedPlaceIndex,
  query: string,
  limit: number,
): MatchedSavedPlaces {
  const term = fastNormalizeSearchTerm(query);
  if (!term || limit <= 0) return EMPTY_MATCHED;

  const queryKey = matchKeyFromNormalized(query, term);
  const tokens = splitWords(queryKey);
  const compiled: CompiledQuery = {
    term,
    key: queryKey,
    tokens,
    tokenHasDigit: tokens.map((token) => DIGIT_PATTERN.test(token)),
  };

  const buckets: IndexedSavedEntry[][] = Array.from({ length: TIER_COUNT }, () => []);
  let cutoffTier = TIER_OTHER;

  const recordTier = (entry: IndexedSavedEntry, tier: number) => {
    buckets[tier]?.push(entry);
    let accumulated = 0;
    for (let t = 0; t < TIER_COUNT; t++) {
      accumulated += buckets[t]?.length ?? 0;
      if (accumulated >= limit) {
        cutoffTier = t;
        break;
      }
    }
  };

  const labeledMatchedKeys = new Set<string>();
  for (const entry of labeledIndex.entries) {
    if (!entryMatchesTerm(entry, term)) continue;
    let duplicate = false;
    for (const key of entry.matchKeys) {
      if (labeledMatchedKeys.has(key)) duplicate = true;
    }
    for (const key of entry.matchKeys) {
      labeledMatchedKeys.add(key);
    }
    if (duplicate) continue;
    const tier = scoreTierForEntry(entry, compiled, cutoffTier);
    if (tier >= 0) recordTier(entry, tier);
  }

  const hasLabeledKeys = labeledMatchedKeys.size > 0;
  let seenSharedKeys: Set<string> | undefined;
  const savedEntries = savedIndex.entries;

  for (const entry of savedEntries) {
    if (!entryMatchesTerm(entry, term)) continue;

    let duplicate = false;
    if (hasLabeledKeys && entry.matchKeys.length > 0) {
      for (const key of entry.matchKeys) {
        if (labeledMatchedKeys.has(key)) {
          duplicate = true;
          break;
        }
      }
    }
    if (entry.hasSharedKey) {
      seenSharedKeys ??= new Set<string>();
      if (!duplicate) {
        for (const key of entry.matchKeys) {
          if (seenSharedKeys.has(key)) {
            duplicate = true;
            break;
          }
        }
      }
      for (const key of entry.matchKeys) {
        seenSharedKeys.add(key);
      }
    }
    if (duplicate) continue;

    const tier = scoreTierForEntry(entry, compiled, cutoffTier);
    if (tier >= 0) recordTier(entry, tier);
  }

  const tiers: IndexedSavedEntry[][] = [];
  let count = 0;
  for (let t = 0; t <= cutoffTier; t++) {
    const bucket = buckets[t];
    if (!bucket || bucket.length === 0) continue;
    tiers.push(bucket);
    count += bucket.length;
    if (count >= limit) break;
  }

  const hasMatchKey = (key: string): boolean => {
    if (labeledMatchedKeys.has(key)) return true;
    const ref = savedIndex.keyToIndices.get(key);
    if (ref === undefined) return false;
    if (typeof ref === "number") {
      const entry = savedEntries[ref];
      return entry !== undefined && entryMatchesTerm(entry, term);
    }
    for (const index of ref) {
      const entry = savedEntries[index];
      if (entry !== undefined && entryMatchesTerm(entry, term)) return true;
    }
    return false;
  };

  return { tiers, hasMatchKey };
}

function selectTopFromTier(
  tier: readonly IndexedSavedEntry[],
  proximity: LngLat | undefined,
  needed: number,
): IndexedSavedEntry[] {
  const top: Array<{ entry: IndexedSavedEntry; dist: number }> = [];

  for (const entry of tier) {
    const dist = proximity
      ? haversineDistance(entry.coordinates, proximity)
      : Number.MAX_SAFE_INTEGER;

    const worst = top.length === needed ? top[needed - 1] : undefined;
    if (
      worst &&
      (dist > worst.dist || (dist === worst.dist && entry.id.localeCompare(worst.entry.id) >= 0))
    ) {
      continue;
    }

    let pos = top.length;
    while (pos > 0) {
      const prev = top[pos - 1];
      if (
        prev &&
        (dist > prev.dist || (dist === prev.dist && entry.id.localeCompare(prev.entry.id) >= 0))
      ) {
        break;
      }
      pos--;
    }
    top.splice(pos, 0, { entry, dist });
    if (top.length > needed) top.pop();
  }

  return top.map((item) => item.entry);
}

/**
 * Select the exact top-`limit` saved rows for `proximity` (matching
 * `compareSearchSuggestions`) and materialize full `SavedRow` contributor
 * metadata only for those winning rows.
 */
export function selectTopSavedRows(
  matched: MatchedSavedPlaces,
  proximity: LngLat | undefined,
  limit: number,
): SavedRow[] {
  if (matched.tiers.length === 0 || limit <= 0) return [];
  const rows: SavedRow[] = [];

  for (const tier of matched.tiers) {
    if (rows.length >= limit) break;
    const winners = selectTopFromTier(tier, proximity, limit - rows.length);
    for (const entry of winners) {
      rows.push(
        toSavedRow(
          entry.place,
          entry.label,
          entry.id,
          entry.placeId,
          entry.sublabel,
          entry.coordinates,
        ),
      );
    }
  }

  return rows;
}
