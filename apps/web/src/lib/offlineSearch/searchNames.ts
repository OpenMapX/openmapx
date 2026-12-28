import {
  type AutocompleteResult,
  haversineDistance,
  type LngLat,
  matchKey,
  normalizeSearchTerm,
  type SuggestionScoreContext,
  sameSuggestion,
  suggestionScore,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { LOCAL_SCRIPT_NAME_KEY, resolveLabelName } from "../labelNames";
import {
  decodeName,
  type IndexBlock,
  type IndexedName,
  type OfflineNameIndex,
  tileAt,
} from "./nameIndex";
import { findTileHouse, houseKey, type TileName } from "./tileNames";

export interface NameQuery {
  query: string;
  locale: string;
  proximity: LngLat | null;
  zoom: number | undefined;
  signal?: AbortSignal;
}

export interface FoundNames {
  rows: AutocompleteResult[];
  /** Whether every part of the areas it needed could be read. */
  complete: boolean;
}

/** A typed word, in the forms names are searched by. */
interface Word {
  /** What a word of a name has to start with. "str" stays, since it starts "Street" and "Straße". */
  start: string;
  /** With abbreviations written out, as in the index. */
  full: string;
  /** The word as a house number: "12a" for "12 A", and "12/3" in one piece. */
  number?: string;
  /** Whether only spaces and commas part the number from other words: not in "3/", "3," and "/ 3". */
  isComplete?: boolean;
}

/** A name, with the area it was read from. */
interface Reading {
  name: IndexedName;
  block: IndexBlock;
}

/** How the typed words answer to a name. */
interface NameMatch {
  /** Positions of the typed words that belong to the name itself. */
  own: ReadonlySet<number>;
  /** Settlements typed beside it: Berlin in "torstraße berlin". */
  named: Reading[];
  score: number;
}

interface Match extends NameMatch, Reading {
  /** The same name in overlapping areas. */
  alternatives: Reading[];
}

interface SettlementCandidate {
  reading: Reading;
  lat: number;
  reach2: number;
  maxLatDeg: number;
  canFastLat: boolean;
}

interface PreparedWord {
  word: Word;
  spaceStart: string;
  spaceFullSpace: string;
  spaceFullBar: string;
  isFirstNumberOccurrence: boolean;
  isNonOnlyNumber: boolean;
  settlements: SettlementCandidate[];
}

interface PhraseCacheEntry {
  own: ReadonlySet<number>;
  fullExact: string;
  fullPhrase: string;
  startPhrase: string;
  sameStartAndFull: boolean;
}

interface QueryPlan {
  words: readonly Word[];
  prepared: readonly PreparedWord[];
  numbersOnly: boolean;
  hasAnyNumber: boolean;
  useBitmask: boolean;
  phraseByMask: Map<number, PhraseCacheEntry>;
  singleWord: PhraseCacheEntry | undefined;
  singleWordPrepared: PreparedWord | undefined;
}

interface PlaceGrid {
  cellDeg: number;
  maxReachM: number;
  isDistrict: boolean;
  count: number;
  /** Place indices into `PlacesIndex` arrays, grouped by grid cell. */
  cells: Map<number, number[]>;
  /** Place indices outside grid bounds (high latitude, antimeridian or non-finite). */
  overflow: number[];
}

interface PlaceGrids {
  districts: PlaceGrid;
  settlements: PlaceGrid;
  lats: Float64Array;
  maxLatDegs: Float64Array;
}

interface PlacesIndex {
  blocks: readonly IndexBlock[];
  placeArrays: readonly (readonly IndexedName[])[];
  placeCounts: readonly number[];
  names: IndexedName[];
  ownerBlocks: IndexBlock[];
  reaches: Float64Array;
  prefixCache: Map<string, Int32Array>;
  grids: PlaceGrids | undefined;
}

interface PostingMeta {
  types: Uint8Array;
  lngs: Float64Array;
  lats: Float64Array;
  fames: Float64Array;
  sizes: Float64Array | undefined;
}

interface PrefixPosting {
  count: number;
  starts: Int32Array;
  tabs: Int32Array;
  ends: Int32Array;
  hasAliases: boolean;
  minSingleLen: number;
  maxSingleLen: number;
  meta: PostingMeta | undefined;
  parsedCount: number;
  summaryReady: boolean;
  hasUnknown: boolean;
  hasRegion: boolean;
  bboxValid: boolean;
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
  maxFame: number;
}

interface LineMetaScratch {
  type: number;
  lng: number;
  lat: number;
  fame: number;
  size: number;
}

const MAX_ROWS = 20;
/** Parts of the map searched, closest first: about 18,000 km² at 52° north. */
const MAX_BLOCKS = 32;
/** Matches scored in full, after a cheap first ranking. */
const MAX_MATCHES = 100;
/** Settlements named in the query whose surroundings are searched too. */
const MAX_NAMED_PLACES = 8;
const MAX_HOUSE_TILES = 12;

/** Matches `RECENT_BLOCKS` in `nameIndex.ts` so warm keystrokes stay indexed without growing unboundedly. */
const MAX_CACHED_BLOCKS = 48;
const MAX_CACHED_PREFIXES_PER_BLOCK = 64;

const EARTH_RADIUS_M = 6_371_000;
/** Strictly below 1° of latitude (~111,195 m) so latitude pre-filters never discard a valid match. */
const CONSERVATIVE_M_PER_DEG_LAT = 111_000;
/** Strictly below `0.95 * R * (π / 180)` (~105,635 m) for small-angle longitude pre-filtering. */
const CONSERVATIVE_M_PER_DEG_LNG_EQ = 105_000;
const DISTRICT_CELL_DEG = 0.05;
const SETTLEMENT_CELL_DEG = 0.15;
const MAX_DISTRICT_REACH_M = 5_000;
const MAX_SETTLEMENT_REACH_M = 15_000;
const GRID_MAX_ABS_LAT = 80;
const GRID_MAX_ABS_LNG = 179;

const META_UNKNOWN = 0;
const META_POI = 1;
const META_STREET = 2;
const META_REGION = 3;
const META_UNPARSED = 255;

const POW10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

const EMPTY_READINGS: Reading[] = [];
const EMPTY_INT32 = new Int32Array(0);
const EMPTY_POSTING: PrefixPosting = {
  count: 0,
  starts: EMPTY_INT32,
  tabs: EMPTY_INT32,
  ends: EMPTY_INT32,
  hasAliases: false,
  minSingleLen: Number.POSITIVE_INFINITY,
  maxSingleLen: 0,
  meta: undefined,
  parsedCount: 0,
  summaryReady: true,
  hasUnknown: false,
  hasRegion: false,
  bboxValid: false,
  minLng: Number.POSITIVE_INFINITY,
  maxLng: Number.NEGATIVE_INFINITY,
  minLat: Number.POSITIVE_INFINITY,
  maxLat: Number.NEGATIVE_INFINITY,
  maxFame: Number.NEGATIVE_INFINITY,
};

/** Bounded LRU of lazy 2-character prefix posting lists per immutable block `lines` string. */
const blockLinesCache = new Map<string, Map<string, PrefixPosting>>();
let lastPlacesIndex: PlacesIndex | undefined;

/** How far from its label a settlement or district plausibly reaches, by its OSM `place` value. */
const REACH_M: Readonly<Record<string, number>> = {
  city: 15_000,
  town: 5_000,
  village: 2_500,
  hamlet: 1_000,
  borough: 5_000,
  suburb: 3_000,
  quarter: 1_500,
  neighbourhood: 1_000,
};
const REACH_BY_CATEGORY: Readonly<Record<string, number>> = {
  "place/city": 15_000,
  "place/town": 5_000,
  "place/village": 2_500,
  "place/hamlet": 1_000,
  "place/borough": 5_000,
  "place/suburb": 3_000,
  "place/quarter": 1_500,
  "place/neighbourhood": 1_000,
};
const DISTRICTS: ReadonlySet<string> = new Set(["borough", "suburb", "quarter", "neighbourhood"]);
const DISTRICT_CATEGORIES: ReadonlySet<string> = new Set([
  "place/borough",
  "place/suburb",
  "place/quarter",
  "place/neighbourhood",
]);

/** The pieces of a street have no identity in common. With one name this close together they are one street. */
const SAME_STREET_M = 3_000;

/** A number as people type it for a house: 12, 12a, 12 A, 12/3, 12-14, 12a-c. */
const HOUSE_NUMBER =
  /(?<![\p{L}\p{N}])(\d+(?:\s?\p{L})?(?:\s*[/–-]\s*(?:\d+(?:\s?\p{L})?|\p{L}))*)(?![\p{L}\p{N}])/u;
/** Three digits in a row: a postcode or its first part, when it is not the house number. */
const POSTCODE = /\d{3}/;

/**
 * Street names in English and French, whose countries mostly write the house
 * number first. Tiles do not say which country they show, so the language of
 * the name stands in for it.
 */
const NUMBER_FIRST =
  /^(?:allée|avenue|boulevard|chemin|cours|impasse|place|quai|route|rue|square) |(?:^| )(?:avenue|boulevard|broadway|close|court|crescent|drive|gardens|grove|highway|lane|mews|parkway|place|road|row|square|street|terrace|walk|way)(?: (?:[ns][ew]?|[ew]|north|south|east|west))?$/iu;

const placeKind = ({ rawCategory }: TileName) => rawCategory.slice("place/".length);
const reachOfCategory = (rawCategory: string) =>
  REACH_BY_CATEGORY[rawCategory] ??
  (rawCategory.startsWith("place/") ? 0 : (REACH_M[rawCategory.slice("place/".length)] ?? 0));
const reachOf = (place: TileName) => reachOfCategory(place.rawCategory);
const isDistrictPlace = (place: TileName) =>
  DISTRICT_CATEGORIES.has(place.rawCategory) ||
  (!place.rawCategory.startsWith("place/") && DISTRICTS.has(placeKind(place)));
/** Whether a word of the name starts with `start`. */
const startsWord = (key: string, start: string) => key.includes(` ${start}`);

function cellKey(latCell: number, lngCell: number): number {
  return (latCell + 4096) * 16384 + (lngCell + 8192);
}

function toInt32Array(values: readonly number[]): Int32Array {
  const out = new Int32Array(values.length);
  out.set(values);
  return out;
}

function getPlacesIndex(blocks: readonly IndexBlock[]): PlacesIndex {
  const cached = lastPlacesIndex;
  if (cached && cached.blocks.length === blocks.length) {
    let same = true;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (
        block !== cached.blocks[i] ||
        block?.places !== cached.placeArrays[i] ||
        block?.places.length !== cached.placeCounts[i]
      ) {
        same = false;
        break;
      }
    }
    if (same) return cached;
  }

  let total = 0;
  const placeArrays: (readonly IndexedName[])[] = new Array(blocks.length);
  const placeCounts: number[] = new Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block) continue;
    placeArrays[i] = block.places;
    placeCounts[i] = block.places.length;
    total += block.places.length;
  }

  const names: IndexedName[] = new Array(total);
  const ownerBlocks: IndexBlock[] = new Array(total);
  const reaches = new Float64Array(total);
  let cursor = 0;
  for (const block of blocks) {
    for (const name of block.places) {
      names[cursor] = name;
      ownerBlocks[cursor] = block;
      reaches[cursor] = reachOf(name);
      cursor++;
    }
  }

  const next: PlacesIndex = {
    blocks: blocks.slice(),
    placeArrays,
    placeCounts,
    names,
    ownerBlocks,
    reaches,
    prefixCache: new Map(),
    grids: undefined,
  };
  lastPlacesIndex = next;
  return next;
}

function getPlacePrefixIndices(index: PlacesIndex, prefix: string): Int32Array {
  const cached = index.prefixCache.get(prefix);
  if (cached) return cached;
  const needle = ` ${prefix}`;
  const { names } = index;
  const matched: number[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name?.key.includes(needle)) matched.push(i);
  }
  const result = matched.length === 0 ? EMPTY_INT32 : toInt32Array(matched);
  index.prefixCache.set(prefix, result);
  if (index.prefixCache.size > MAX_CACHED_PREFIXES_PER_BLOCK) {
    const oldest = index.prefixCache.keys().next().value;
    if (oldest !== undefined) index.prefixCache.delete(oldest);
  }
  return result;
}

function ensurePlaceGrids(index: PlacesIndex): PlaceGrids {
  if (index.grids) return index.grids;
  const districts: PlaceGrid = {
    cellDeg: DISTRICT_CELL_DEG,
    maxReachM: MAX_DISTRICT_REACH_M,
    isDistrict: true,
    count: 0,
    cells: new Map(),
    overflow: [],
  };
  const settlements: PlaceGrid = {
    cellDeg: SETTLEMENT_CELL_DEG,
    maxReachM: MAX_SETTLEMENT_REACH_M,
    isDistrict: false,
    count: 0,
    cells: new Map(),
    overflow: [],
  };

  const { names, reaches } = index;
  const count = names.length;
  const lats = new Float64Array(count);
  const maxLatDegs = new Float64Array(count);

  for (let i = 0; i < count; i++) {
    const reach = reaches[i] ?? 0;
    if (reach <= 0) continue;
    const name = names[i];
    if (!name) continue;
    const [lng, lat] = name.coordinates;
    lats[i] = lat;
    maxLatDegs[i] = reach / CONSERVATIVE_M_PER_DEG_LAT;
    const grid = isDistrictPlace(name) ? districts : settlements;
    grid.count++;
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > GRID_MAX_ABS_LAT ||
      Math.abs(lng) > GRID_MAX_ABS_LNG
    ) {
      grid.overflow.push(i);
      continue;
    }
    const key = cellKey(Math.floor(lat / grid.cellDeg), Math.floor(lng / grid.cellDeg));
    const bucket = grid.cells.get(key);
    if (bucket) bucket.push(i);
    else grid.cells.set(key, [i]);
  }

  const grids: PlaceGrids = { districts, settlements, lats, maxLatDegs };
  index.grids = grids;
  return grids;
}

function readingAt(index: PlacesIndex, idx: number): Reading | undefined {
  const name = index.names[idx];
  const block = index.ownerBlocks[idx];
  return name && block ? { name, block } : undefined;
}

function closestInGrid(
  point: LngLat,
  index: PlacesIndex,
  grid: PlaceGrid,
  lats: Float64Array,
  maxLatDegs: Float64Array,
): Reading | undefined {
  if (grid.count === 0) return undefined;
  const { names, reaches } = index;
  const [pLng, pLat] = point;
  if (
    !Number.isFinite(pLat) ||
    !Number.isFinite(pLng) ||
    Math.abs(pLat) > GRID_MAX_ABS_LAT ||
    Math.abs(pLng) > GRID_MAX_ABS_LNG
  ) {
    let bestIdx = -1;
    let share = 1;
    const wantDistrict = grid.isDistrict;
    for (let idx = 0; idx < names.length; idx++) {
      const reach = reaches[idx] ?? 0;
      if (reach <= 0) continue;
      const name = names[idx];
      if (!name || isDistrictPlace(name) !== wantDistrict) continue;
      if (Math.abs((lats[idx] ?? 0) - pLat) > 0.2) continue;
      const next = haversineDistance(name.coordinates, point) / reach;
      if (next < share) {
        bestIdx = idx;
        share = next;
      }
    }
    return bestIdx === -1 ? undefined : readingAt(index, bestIdx);
  }

  const maxLatDelta = Math.min(0.2, grid.maxReachM / CONSERVATIVE_M_PER_DEG_LAT);
  const maxAbsLatRad = Math.min(89, Math.abs(pLat) + maxLatDelta) * (Math.PI / 180);
  const sinRatio = Math.sin(grid.maxReachM / (2 * EARTH_RADIUS_M)) / Math.cos(maxAbsLatRad);
  const maxLngDelta =
    sinRatio >= 1 ? 180 : ((2 * 180) / Math.PI) * Math.asin(sinRatio) * 1.01 + 1e-6;

  const minLatCell = Math.floor((pLat - maxLatDelta) / grid.cellDeg);
  const maxLatCell = Math.floor((pLat + maxLatDelta) / grid.cellDeg);
  const minLngCell = Math.floor((pLng - maxLngDelta) / grid.cellDeg);
  const maxLngCell = Math.floor((pLng + maxLngDelta) / grid.cellDeg);

  let bestIdx = -1;
  let share = 1;

  for (let latCell = minLatCell; latCell <= maxLatCell; latCell++) {
    for (let lngCell = minLngCell; lngCell <= maxLngCell; lngCell++) {
      const bucket = grid.cells.get(cellKey(latCell, lngCell));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i] ?? 0;
        const latDiff = Math.abs((lats[idx] ?? 0) - pLat);
        if (latDiff > 0.2 || latDiff > share * (maxLatDegs[idx] ?? 0)) continue;
        const name = names[idx];
        if (!name) continue;
        const next = haversineDistance(name.coordinates, point) / (reaches[idx] ?? 0);
        if (next < share || (bestIdx !== -1 && next === share && idx < bestIdx)) {
          bestIdx = idx;
          share = next;
        }
      }
    }
  }

  const { overflow } = grid;
  for (let i = 0; i < overflow.length; i++) {
    const idx = overflow[i] ?? 0;
    if (Math.abs((lats[idx] ?? 0) - pLat) > 0.2) continue;
    const name = names[idx];
    if (!name) continue;
    const next = haversineDistance(name.coordinates, point) / (reaches[idx] ?? 0);
    if (next < share || (bestIdx !== -1 && next === share && idx < bestIdx)) {
      bestIdx = idx;
      share = next;
    }
  }

  return bestIdx === -1 ? undefined : readingAt(index, bestIdx);
}

/** The district and settlement around a point, preferring those the query named. */
function surroundings(
  point: LngLat,
  placesIndex: PlacesIndex,
  named: readonly Reading[],
): Reading[] {
  let district: Reading | undefined;
  let settlement: Reading | undefined;
  for (const candidate of named) {
    if (isDistrictPlace(candidate.name)) {
      if (!district) district = candidate;
    } else if (!settlement) {
      settlement = candidate;
    }
  }

  if (!district || !settlement) {
    const { districts, settlements, lats, maxLatDegs } = ensurePlaceGrids(placesIndex);
    if (!district) district = closestInGrid(point, placesIndex, districts, lats, maxLatDegs);
    if (!settlement) settlement = closestInGrid(point, placesIndex, settlements, lats, maxLatDegs);
  }

  if (district && settlement) return [district, settlement];
  if (district) return [district];
  if (settlement) return [settlement];
  return [];
}

/** Checks whether `needle` occurs within `lines[start .. tab)` without slicing or scanning past `tab`. */
function keyIncludes(lines: string, start: number, tab: number, needle: string): boolean {
  const nLen = needle.length;
  const limit = tab - nLen;
  if (limit < start) return false;
  if (nLen === 0) return true;
  const c0 = needle.charCodeAt(0);
  // Most names match right after the leading `|` (`" word"` at `start + 1`) or at `start` (`"| word"`).
  if (c0 === 32 && start + 1 <= limit && lines.startsWith(needle, start + 1)) return true;
  if (c0 === 124 && lines.startsWith(needle, start)) return true;
  if (nLen === 1) {
    for (let i = start; i <= limit; i++) if (lines.charCodeAt(i) === c0) return true;
    return false;
  }
  const lastOffset = nLen - 1;
  const cLast = needle.charCodeAt(lastOffset);
  const c1 = needle.charCodeAt(1);
  for (let i = start; i <= limit; i++) {
    if (
      lines.charCodeAt(i) !== c0 ||
      lines.charCodeAt(i + lastOffset) !== cLast ||
      lines.charCodeAt(i + 1) !== c1
    ) {
      continue;
    }
    let j = 2;
    while (j < lastOffset && lines.charCodeAt(i + j) === needle.charCodeAt(j)) j++;
    if (j >= lastOffset) return true;
  }
  return false;
}

/**
 * Parses an ASCII decimal number in `lines[from .. to)` without slicing.
 * For `<= 15` digits both the integer significand and `10^frac` are exact IEEE 754 doubles,
 * so one division yields the exact same double as `Number()`. Falls back to `Number(slice)`
 * for scientific notation or longer decimals.
 */
function parseDecimal(lines: string, from: number, to: number): number {
  if (from >= to) return Number.NaN;
  let pos = from;
  let neg = false;
  if (lines.charCodeAt(pos) === 45) {
    neg = true;
    pos++;
    if (pos >= to) return Number.NaN;
  }
  let intVal = 0;
  let digits = 0;
  let fracDigits = 0;
  let seenDot = false;
  while (pos < to) {
    const code = lines.charCodeAt(pos++);
    if (code >= 48 && code <= 57) {
      digits++;
      if (digits > 15) return Number(lines.slice(from, to));
      intVal = intVal * 10 + (code - 48);
      if (seenDot) fracDigits++;
    } else if (code === 46 && !seenDot) {
      seenDot = true;
    } else {
      return Number(lines.slice(from, to));
    }
  }
  if (digits === 0) return Number.NaN;
  const scale = POW10[fracDigits] ?? 10 ** fracDigits;
  const value = fracDigits === 0 ? intVal : intVal / scale;
  return neg ? -value : value;
}

function skipJsonString(lines: string, pos: number, end: number): number {
  if (pos >= end || lines.charCodeAt(pos) !== 34) return -1;
  let quote = lines.indexOf('"', pos + 1);
  while (quote !== -1 && quote < end) {
    if (lines.charCodeAt(quote - 1) !== 92) return quote + 1;
    // Count consecutive backslashes to distinguish escaped quote `\"` from escaped backslash `\\"`.
    let slashes = 0;
    let p = quote - 1;
    while (p > pos && lines.charCodeAt(p) === 92) {
      slashes++;
      p--;
    }
    if ((slashes & 1) === 0) return quote + 1;
    quote = lines.indexOf('"', quote + 1);
  }
  return -1;
}

/**
 * Extracts type, coordinates, fame and region size from a compact `encodeName` JSON tuple
 * without running `JSON.parse`. Returns false for non-compact formatting so callers fall back
 * to `decodeName`.
 */
function peekLineMeta(
  lines: string,
  jsonStart: number,
  lineEnd: number,
  out: LineMetaScratch,
): boolean {
  if (jsonStart + 10 >= lineEnd) return false;
  if (lines.charCodeAt(jsonStart) !== 91 || lines.charCodeAt(lineEnd - 1) !== 93) return false;

  // Element 0: id string
  let pos = skipJsonString(lines, jsonStart + 1, lineEnd);
  if (pos === -1 || lines.charCodeAt(pos) !== 44) return false;
  pos++;

  // Element 1: type ("poi" | "street" | "region")
  let type = META_UNKNOWN;
  if (
    pos + 5 < lineEnd &&
    lines.charCodeAt(pos) === 34 &&
    lines.charCodeAt(pos + 1) === 112 &&
    lines.charCodeAt(pos + 2) === 111 &&
    lines.charCodeAt(pos + 3) === 105 &&
    lines.charCodeAt(pos + 4) === 34 &&
    lines.charCodeAt(pos + 5) === 44
  ) {
    type = META_POI;
    pos += 6;
  } else if (
    pos + 8 < lineEnd &&
    lines.charCodeAt(pos) === 34 &&
    lines.charCodeAt(pos + 1) === 115 &&
    lines.charCodeAt(pos + 2) === 116 &&
    lines.charCodeAt(pos + 3) === 114 &&
    lines.charCodeAt(pos + 4) === 101 &&
    lines.charCodeAt(pos + 5) === 101 &&
    lines.charCodeAt(pos + 6) === 116 &&
    lines.charCodeAt(pos + 7) === 34 &&
    lines.charCodeAt(pos + 8) === 44
  ) {
    type = META_STREET;
    pos += 9;
  } else if (
    pos + 8 < lineEnd &&
    lines.charCodeAt(pos) === 34 &&
    lines.charCodeAt(pos + 1) === 114 &&
    lines.charCodeAt(pos + 2) === 101 &&
    lines.charCodeAt(pos + 3) === 103 &&
    lines.charCodeAt(pos + 4) === 105 &&
    lines.charCodeAt(pos + 5) === 111 &&
    lines.charCodeAt(pos + 6) === 110 &&
    lines.charCodeAt(pos + 7) === 34 &&
    lines.charCodeAt(pos + 8) === 44
  ) {
    type = META_REGION;
    pos += 9;
  } else {
    return false;
  }

  // Element 2: rawCategory string
  const catStart = pos;
  const catEnd = skipJsonString(lines, pos, lineEnd);
  if (catEnd === -1 || lines.charCodeAt(catEnd) !== 44) return false;
  let size = 0;
  if (type === META_REGION) {
    const rawCat = lines.slice(catStart + 1, catEnd - 1);
    if (rawCat.includes("\\")) return false;
    size = reachOfCategory(rawCat) / 15_000;
  }
  pos = catEnd + 1;

  // Element 3: [lng,lat]
  if (lines.charCodeAt(pos) !== 91) return false;
  const coordComma = lines.indexOf(",", pos + 1);
  if (coordComma === -1 || coordComma >= lineEnd) return false;
  const coordClose = lines.indexOf("]", coordComma + 1);
  if (coordClose === -1 || coordClose >= lineEnd - 2) return false;
  const lng = parseDecimal(lines, pos + 1, coordComma);
  const lat = parseDecimal(lines, coordComma + 1, coordClose);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
  if (lines.charCodeAt(coordClose + 1) !== 44 || lines.charCodeAt(coordClose + 2) !== 123) {
    return false;
  }

  // Element 5 (last): fame before closing ']'
  let fameComma = lineEnd - 2;
  while (fameComma > coordClose + 2 && lines.charCodeAt(fameComma) !== 44) fameComma--;
  if (fameComma <= coordClose + 2 || lines.charCodeAt(fameComma - 1) !== 125) return false;
  const fame = parseDecimal(lines, fameComma + 1, lineEnd - 1);
  if (!Number.isFinite(fame)) return false;

  out.type = type;
  out.lng = lng;
  out.lat = lat;
  out.fame = fame;
  out.size = size;
  return true;
}

function getPrefixPosting(lines: string, prefix: string): PrefixPosting {
  let perBlock = blockLinesCache.get(lines);
  if (perBlock) {
    // Refresh LRU order.
    blockLinesCache.delete(lines);
    blockLinesCache.set(lines, perBlock);
    const existing = perBlock.get(prefix);
    if (existing) {
      perBlock.delete(prefix);
      perBlock.set(prefix, existing);
      return existing;
    }
  } else {
    perBlock = new Map();
    blockLinesCache.set(lines, perBlock);
    if (blockLinesCache.size > MAX_CACHED_BLOCKS) {
      const oldest = blockLinesCache.keys().next().value;
      if (oldest !== undefined) blockLinesCache.delete(oldest);
    }
  }

  const needle = ` ${prefix}`;
  const startsList: number[] = [];
  const tabsList: number[] = [];
  const endsList: number[] = [];
  let hasAliases = false;
  let minSingleLen = Number.POSITIVE_INFINITY;
  let maxSingleLen = 0;

  let at = lines.indexOf(needle);
  while (at !== -1) {
    let start: number;
    let tab: number;
    let inKey: boolean;
    const newline = lines.indexOf("\n", at + 3);
    const end = newline === -1 ? lines.length : newline;
    if (
      at >= 1 &&
      lines.charCodeAt(at - 1) === 124 &&
      (at === 1 || lines.charCodeAt(at - 2) === 10)
    ) {
      start = at - 1;
      tab = lines.indexOf("\t", at + 3);
      inKey = tab !== -1 && tab < end;
    } else {
      start = lines.lastIndexOf("\n", at) + 1;
      tab = lines.indexOf("\t", start);
      inKey = tab !== -1 && at < tab && tab < end;
    }
    if (inKey) {
      startsList.push(start);
      tabsList.push(tab);
      endsList.push(end);
      if (!hasAliases) {
        const keyLen = tab - start;
        if (
          lines.charCodeAt(start) !== 124 ||
          lines.charCodeAt(tab - 1) !== 124 ||
          lines.indexOf("|", start + 1) < tab - 1
        ) {
          hasAliases = true;
        } else {
          if (keyLen < minSingleLen) minSingleLen = keyLen;
          if (keyLen > maxSingleLen) maxSingleLen = keyLen;
        }
      }
    }
    if (newline === -1) break;
    at = lines.indexOf(needle, newline + 1);
  }

  const count = startsList.length;
  const posting: PrefixPosting =
    count === 0
      ? EMPTY_POSTING
      : {
          count,
          starts: toInt32Array(startsList),
          tabs: toInt32Array(tabsList),
          ends: toInt32Array(endsList),
          hasAliases,
          minSingleLen,
          maxSingleLen,
          meta: undefined,
          parsedCount: 0,
          summaryReady: false,
          hasUnknown: false,
          hasRegion: false,
          bboxValid: true,
          minLng: Number.POSITIVE_INFINITY,
          maxLng: Number.NEGATIVE_INFINITY,
          minLat: Number.POSITIVE_INFINITY,
          maxLat: Number.NEGATIVE_INFINITY,
          maxFame: Number.NEGATIVE_INFINITY,
        };

  perBlock.set(prefix, posting);
  if (perBlock.size > MAX_CACHED_PREFIXES_PER_BLOCK) {
    const oldestPrefix = perBlock.keys().next().value;
    if (oldestPrefix !== undefined) perBlock.delete(oldestPrefix);
  }
  return posting;
}

function ensurePostingMeta(
  lines: string,
  posting: PrefixPosting,
  index: number,
  scratch: LineMetaScratch,
): PostingMeta {
  let meta = posting.meta;
  if (!meta) {
    const { count } = posting;
    const types = new Uint8Array(count);
    types.fill(META_UNPARSED);
    meta = {
      types,
      lngs: new Float64Array(count),
      lats: new Float64Array(count),
      fames: new Float64Array(count),
      sizes: undefined,
    };
    posting.meta = meta;
  }
  const existing = meta.types[index] ?? META_UNPARSED;
  if (existing !== META_UNPARSED) return meta;

  const tab = posting.tabs[index] ?? 0;
  const end = posting.ends[index] ?? 0;
  const ok = peekLineMeta(lines, tab + 1, end, scratch);
  if (ok) {
    meta.types[index] = scratch.type;
    meta.lngs[index] = scratch.lng;
    meta.lats[index] = scratch.lat;
    meta.fames[index] = scratch.fame;
    if (scratch.type === META_REGION) {
      posting.hasRegion = true;
      if (!meta.sizes) meta.sizes = new Float64Array(posting.count);
      meta.sizes[index] = scratch.size;
    }
    if (scratch.fame > posting.maxFame) posting.maxFame = scratch.fame;
    if (Math.abs(scratch.lat) <= 90 && Math.abs(scratch.lng) <= 180) {
      if (scratch.lng < posting.minLng) posting.minLng = scratch.lng;
      if (scratch.lng > posting.maxLng) posting.maxLng = scratch.lng;
      if (scratch.lat < posting.minLat) posting.minLat = scratch.lat;
      if (scratch.lat > posting.maxLat) posting.maxLat = scratch.lat;
    } else {
      posting.bboxValid = false;
    }
  } else {
    meta.types[index] = META_UNKNOWN;
    posting.hasUnknown = true;
  }

  posting.parsedCount++;
  if (posting.parsedCount === posting.count) posting.summaryReady = true;
  return meta;
}

/** Exact spherical lower bound on haversine distance from `proximity` to any point in `[minLng..maxLng] × [minLat..maxLat]`. */
function minBboxDistance(
  [pLng, pLat]: LngLat,
  minLng: number,
  maxLng: number,
  minLat: number,
  maxLat: number,
): number {
  if (
    !Number.isFinite(pLng) ||
    !Number.isFinite(pLat) ||
    Math.abs(pLat) > 90 ||
    Math.abs(pLng) > 180 ||
    maxLng - minLng > 90
  ) {
    return 0;
  }
  const clampedLat = pLat < minLat ? minLat : pLat > maxLat ? maxLat : pLat;
  let dLngDeg: number;
  if (pLng >= minLng && pLng <= maxLng) {
    dLngDeg = 0;
  } else {
    let d1 = Math.abs(pLng - minLng);
    if (d1 > 180) d1 = 360 - d1;
    let d2 = Math.abs(pLng - maxLng);
    if (d2 > 180) d2 = 360 - d2;
    dLngDeg = Math.min(d1, d2);
  }
  const dLatRad = ((clampedLat - pLat) * Math.PI) / 180;
  const dLngRad = (dLngDeg * Math.PI) / 180;
  const poleLatRad = (Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180;
  const pLatRad = (pLat * Math.PI) / 180;
  const sinLat = Math.sin(dLatRad / 2);
  const sinLng = Math.sin(dLngRad / 2);
  const sin2 = sinLat * sinLat + Math.cos(poleLatRad) * Math.cos(pLatRad) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(Math.max(0, sin2))));
}

function wordsOf(query: string): Word[] {
  return query.split(HOUSE_NUMBER).flatMap((part, at, parts): Word[] => {
    if (at % 2) {
      const number = houseKey(part);
      const key = matchKey(number);
      const isComplete =
        /(?:^\s*|[\p{L}\p{M}\p{N}.][\s,]+)$/u.test(parts[at - 1] ?? "") &&
        /^(?:\s*$|[\s,]+[\p{L}\p{N}])/u.test(parts[at + 1] ?? "");
      return [{ start: key, full: key, number, isComplete }];
    }
    return (part.match(/[\p{L}\p{M}\p{N}'’ʼ`]+/gu) ?? []).flatMap((typed) => {
      const full = matchKey(typed);
      const start = /str$/iu.test(typed) ? full.slice(0, -"asse".length) : full;
      return full ? [{ start, full }] : [];
    });
  });
}

function phraseEntryForMask(words: readonly Word[], mask: number): PhraseCacheEntry {
  const own = new Set<number>();
  const startParts: string[] = [];
  const fullParts: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (mask & (1 << i)) {
      const w = words[i];
      if (!w) continue;
      own.add(i);
      startParts.push(w.start);
      fullParts.push(w.full);
    }
  }
  const fullPhrase = `| ${fullParts.join(" ")}`;
  const startPhrase = `| ${startParts.join(" ")}`;
  return {
    own,
    fullExact: `${fullPhrase}|`,
    fullPhrase,
    startPhrase,
    sameStartAndFull: startPhrase === fullPhrase,
  };
}

function buildQueryPlan(
  words: readonly Word[],
  settlements: ReadonlyMap<Word, readonly Reading[]>,
): QueryPlan {
  const numbersOnly = words.every(({ number }) => Boolean(number));
  const hasAnyNumber = words.some(({ number }) => Boolean(number));
  const prepared: PreparedWord[] = words.map((word, at) => {
    const isNonOnlyNumber = Boolean(word.number && !numbersOnly);
    const isFirstNumberOccurrence =
      isNonOnlyNumber && words.findIndex((other) => other.number === word.number) === at;
    const rawSettlements = settlements.get(word) ?? EMPTY_READINGS;
    const candidates: SettlementCandidate[] = rawSettlements.map((reading) => {
      const reach2 = reachOf(reading.name) * 2;
      const lat = reading.name.coordinates[1];
      return {
        reading,
        lat,
        reach2,
        maxLatDeg: reach2 / CONSERVATIVE_M_PER_DEG_LAT,
        canFastLat: Number.isFinite(lat) && Math.abs(lat) <= 90,
      };
    });
    return {
      word,
      spaceStart: ` ${word.start}`,
      spaceFullSpace: ` ${word.full} `,
      spaceFullBar: ` ${word.full}|`,
      isFirstNumberOccurrence,
      isNonOnlyNumber,
      settlements: candidates,
    };
  });

  const useBitmask = words.length <= 30;
  const phraseByMask = new Map<number, PhraseCacheEntry>();
  let singleWord: PhraseCacheEntry | undefined;
  let singleWordPrepared: PreparedWord | undefined;
  if (words.length === 1 && prepared[0]) {
    singleWord = phraseEntryForMask(words, 1);
    singleWordPrepared = prepared[0];
    phraseByMask.set(1, singleWord);
  }
  return {
    words,
    prepared,
    numbersOnly,
    hasAnyNumber,
    useBitmask,
    phraseByMask,
    singleWord,
    singleWordPrepared,
  };
}

function findAroundSettlement(
  candidates: readonly SettlementCandidate[],
  point: LngLat,
): Reading | undefined {
  const pLat = point[1];
  const validPLat = Number.isFinite(pLat) && Math.abs(pLat) <= 90;
  for (const cand of candidates) {
    if (validPLat && cand.canFastLat && Math.abs(cand.lat - pLat) > cand.maxLatDeg) continue;
    if (haversineDistance(cand.reading.name.coordinates, point) <= cand.reach2) {
      return cand.reading;
    }
  }
  return undefined;
}

/**
 * Matches a short standalone `key` string (such as a place's key) using V8's native `includes`.
 */
function matchPlaceKey(key: string, plan: QueryPlan, coordinates: LngLat): NameMatch | undefined {
  const { singleWord, singleWordPrepared } = plan;
  if (singleWord && singleWordPrepared) {
    if (!key.includes(singleWordPrepared.spaceStart)) return undefined;
    const score = key.includes(singleWord.fullExact)
      ? 2
      : key.includes(singleWord.fullPhrase) ||
          (!singleWord.sameStartAndFull && key.includes(singleWord.startPhrase))
        ? 1.5
        : 1;
    return { own: singleWord.own, named: EMPTY_READINGS, score };
  }
  return matchNameRange(key, 0, key.length, plan, () => coordinates, -1, false);
}

/**
 * Whether a name answers the query, and how well. Every word has to start a
 * word of the name or of a settlement around it; numbers may also be a house
 * number or a postcode, which the names do not have.
 */
function matchNameRange(
  lines: string,
  start: number,
  tab: number,
  plan: QueryPlan,
  coordinates: () => LngLat,
  knownOwnWordIndex: number,
  singleFormOnly: boolean,
): NameMatch | undefined {
  const { prepared, singleWord, singleWordPrepared } = plan;
  const keyLen = tab - start;
  if (singleWord && singleWordPrepared) {
    if (knownOwnWordIndex !== 0 && !keyIncludes(lines, start, tab, singleWordPrepared.spaceStart)) {
      return undefined;
    }
    let score: number;
    if (singleFormOnly) {
      score =
        keyLen === singleWord.fullExact.length && lines.startsWith(singleWord.fullExact, start)
          ? 2
          : (keyLen >= singleWord.fullPhrase.length &&
                lines.startsWith(singleWord.fullPhrase, start)) ||
              (!singleWord.sameStartAndFull &&
                keyLen >= singleWord.startPhrase.length &&
                lines.startsWith(singleWord.startPhrase, start))
            ? 1.5
            : 1;
    } else {
      score = keyIncludes(lines, start, tab, singleWord.fullExact)
        ? 2
        : keyIncludes(lines, start, tab, singleWord.fullPhrase) ||
            (!singleWord.sameStartAndFull && keyIncludes(lines, start, tab, singleWord.startPhrase))
          ? 1.5
          : 1;
    }
    return { own: singleWord.own, named: EMPTY_READINGS, score };
  }

  if (plan.useBitmask) {
    let ownMask = 0;
    for (let at = 0; at < prepared.length; at++) {
      const pw = prepared[at];
      if (!pw) continue;
      let belongs: boolean;
      if (at === knownOwnWordIndex && !pw.isNonOnlyNumber) {
        belongs = true;
      } else if (pw.isNonOnlyNumber) {
        belongs =
          pw.isFirstNumberOccurrence &&
          (keyIncludes(lines, start, tab, pw.spaceFullSpace) ||
            keyIncludes(lines, start, tab, pw.spaceFullBar));
      } else {
        belongs = keyIncludes(lines, start, tab, pw.spaceStart);
      }
      if (belongs) ownMask |= 1 << at;
    }
    if (ownMask === 0) return undefined;

    let named: Reading[] = EMPTY_READINGS;
    let point: LngLat | undefined;
    for (let at = 0; at < prepared.length; at++) {
      if (ownMask & (1 << at)) continue;
      const pw = prepared[at];
      if (!pw || pw.isNonOnlyNumber) continue;
      if (pw.settlements.length === 0) return undefined;
      if (!point) point = coordinates();
      const settlement = findAroundSettlement(pw.settlements, point);
      if (!settlement) return undefined;
      if (named === EMPTY_READINGS) named = [settlement];
      else named.push(settlement);
    }

    let phraseEntry = plan.phraseByMask.get(ownMask);
    if (!phraseEntry) {
      phraseEntry = phraseEntryForMask(plan.words, ownMask);
      plan.phraseByMask.set(ownMask, phraseEntry);
    }
    let score: number;
    if (singleFormOnly) {
      score =
        keyLen === phraseEntry.fullExact.length && lines.startsWith(phraseEntry.fullExact, start)
          ? 2
          : (keyLen >= phraseEntry.fullPhrase.length &&
                lines.startsWith(phraseEntry.fullPhrase, start)) ||
              (!phraseEntry.sameStartAndFull &&
                keyLen >= phraseEntry.startPhrase.length &&
                lines.startsWith(phraseEntry.startPhrase, start))
            ? 1.5
            : 1;
    } else {
      score = keyIncludes(lines, start, tab, phraseEntry.fullExact)
        ? 2
        : keyIncludes(lines, start, tab, phraseEntry.fullPhrase) ||
            (!phraseEntry.sameStartAndFull &&
              keyIncludes(lines, start, tab, phraseEntry.startPhrase))
          ? 1.5
          : 1;
    }
    return { own: phraseEntry.own, named, score };
  }

  // Fallback for queries with > 30 words.
  const own = new Set<number>();
  for (let at = 0; at < prepared.length; at++) {
    const pw = prepared[at];
    if (!pw) continue;
    const belongs = pw.isNonOnlyNumber
      ? pw.isFirstNumberOccurrence &&
        (keyIncludes(lines, start, tab, pw.spaceFullSpace) ||
          keyIncludes(lines, start, tab, pw.spaceFullBar))
      : keyIncludes(lines, start, tab, pw.spaceStart);
    if (belongs) own.add(at);
  }
  if (own.size === 0) return undefined;

  const named: Reading[] = [];
  let point: LngLat | undefined;
  for (let at = 0; at < prepared.length; at++) {
    if (own.has(at)) continue;
    const pw = prepared[at];
    if (!pw || pw.isNonOnlyNumber) continue;
    if (pw.settlements.length === 0) return undefined;
    if (!point) point = coordinates();
    const settlement = findAroundSettlement(pw.settlements, point);
    if (!settlement) return undefined;
    named.push(settlement);
  }
  const phrase = (form: "start" | "full") =>
    `| ${plan.words.flatMap((word, at) => (own.has(at) ? [word[form]] : [])).join(" ")}`;
  const fullPhrase = phrase("full");
  const startPhrase = phrase("start");
  const starts =
    keyIncludes(lines, start, tab, fullPhrase) || keyIncludes(lines, start, tab, startPhrase);
  return {
    own,
    named,
    score: keyIncludes(lines, start, tab, `${fullPhrase}|`) ? 2 : starts ? 1.5 : 1,
  };
}

/**
 * The house number typed beside a street's name. None when another number
 * stands beside it that is no postcode: the 3 of "12, 3" may be a part of it,
 * and a wrong address is worse than none.
 */
function houseNumberOf(words: readonly Word[], own: ReadonlySet<number>): Word | undefined {
  const numberAt = (at: number) => (own.has(at) ? undefined : words[at]?.number);
  const [house, other] = words
    .flatMap((_, at) => {
      const number = own.has(at - 1) || own.has(at + 1) ? numberAt(at) : undefined;
      return number ? [{ at, number }] : [];
    })
    .sort((a, b) => a.number.length - b.number.length);
  if (!house) return undefined;
  const beside = [other?.number, numberAt(house.at - 1), numberAt(house.at + 1)];
  return beside.every((number) => !number || POSTCODE.test(number)) ? words[house.at] : undefined;
}

function sameThing(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (a.type !== "street" || b.type !== "street") return sameSuggestion(a, b);
  if (a.label !== b.label || !a.coordinates || !b.coordinates) return false;
  return haversineDistance(a.coordinates, b.coordinates) < SAME_STREET_M;
}

/** Computes the `MAX_MATCHES`-th largest score currently in `matches` without changing map order. */
function kthScore(matches: ReadonlyMap<string, Match>, k: number): number {
  if (matches.size < k) return Number.NEGATIVE_INFINITY;
  const scores: number[] = new Array(matches.size);
  let i = 0;
  for (const match of matches.values()) scores[i++] = match.score;
  scores.sort((a, b) => b - a);
  return scores[k - 1] ?? Number.NEGATIVE_INFINITY;
}

/** Collects ascending unique place indices matching any of `prefixes`, or `undefined` if any prefix is shorter than 2 chars. */
function candidatePlaceIndices(
  placesIndex: PlacesIndex,
  prefixes: readonly string[],
): Int32Array | number[] | undefined {
  if (prefixes.length === 0) return EMPTY_INT32;
  const uniquePrefixes: string[] = [];
  for (const raw of prefixes) {
    if (raw.length < 2) return undefined;
    const p = raw.slice(0, 2);
    if (!uniquePrefixes.includes(p)) uniquePrefixes.push(p);
  }
  const firstPrefix = uniquePrefixes[0];
  if (uniquePrefixes.length === 1 && firstPrefix !== undefined) {
    return getPlacePrefixIndices(placesIndex, firstPrefix);
  }
  const combined = new Set<number>();
  for (const p of uniquePrefixes) {
    const list = getPlacePrefixIndices(placesIndex, p);
    for (let j = 0; j < list.length; j++) {
      const idx = list[j];
      if (idx !== undefined) combined.add(idx);
    }
  }
  if (combined.size === 0) return EMPTY_INT32;
  const sorted = [...combined];
  sorted.sort((a, b) => a - b);
  return sorted;
}

/**
 * Computes the set of possible single-form `| ... |` exact key lengths for `words` given a bitmask
 * of words required to be in `own`. Used only when `words.length <= 4` and `!posting.hasAliases`.
 */
function exactKeyLengthsForQuery(
  plan: QueryPlan,
  requiredOwnMask: number,
  minLen: number,
  maxLen: number,
): Set<number> {
  const { prepared } = plan;
  const n = prepared.length;
  const allowed = new Set<number>();
  const totalMasks = 1 << n;
  for (let mask = 1; mask < totalMasks; mask++) {
    if ((mask & requiredOwnMask) !== requiredOwnMask) continue;
    let valid = true;
    let len = 3; // "| " + "|"
    let count = 0;
    for (let i = 0; i < n; i++) {
      const pw = prepared[i];
      if (!pw) continue;
      if (mask & (1 << i)) {
        if (pw.isNonOnlyNumber && !pw.isFirstNumberOccurrence) {
          valid = false;
          break;
        }
        if (count > 0) len++;
        len += pw.word.full.length;
        count++;
      } else if (!pw.isNonOnlyNumber && pw.settlements.length === 0) {
        valid = false;
        break;
      }
    }
    if (valid && len >= minLen && len <= maxLen) allowed.add(len);
  }
  return allowed;
}

/** The best matches for the typed text among the names of the downloaded areas. */
export async function searchNames(index: OfflineNameIndex, query: NameQuery): Promise<FoundNames> {
  const blocks = await index.readyBlocks();
  const found = await searchBlocks(index, blocks, query);
  const stored = await index.packageIds();
  // An area that was removed while it was read, also in another tab, must not answer any more.
  if (blocks.some(({ packageId }) => !stored.includes(packageId))) return searchNames(index, query);
  return found;
}

async function searchBlocks(
  index: OfflineNameIndex,
  blocks: readonly IndexBlock[],
  { query, locale, proximity, zoom, signal }: NameQuery,
): Promise<FoundNames> {
  const words = wordsOf(query);
  if (words.map(({ start }) => start).join("").length < 2) return { rows: [], complete: true };
  let complete = true;
  const placesIndex = getPlacesIndex(blocks);
  const { names: placeNames, ownerBlocks: placeBlocks, reaches: placeReaches } = placesIndex;

  const from = (point: LngLat) => (proximity ? haversineDistance(point, proximity) : 0);
  const proximityLng = proximity ? proximity[0] : 0;
  const proximityLat = proximity ? proximity[1] : 0;
  const validProximityLat =
    proximity !== null && Number.isFinite(proximityLat) && Math.abs(proximityLat) <= 90;
  const canFastLng =
    validProximityLat &&
    Math.abs(proximityLat) <= GRID_MAX_ABS_LAT &&
    Number.isFinite(proximityLng) &&
    Math.abs(proximityLng) <= GRID_MAX_ABS_LNG;
  const fastLngMetersPerDeg = canFastLng
    ? CONSERVATIVE_M_PER_DEG_LNG_EQ *
      Math.cos((Math.min(89, Math.abs(proximityLat) + 2) * Math.PI) / 180)
    : 0;

  // A settlement is named by its first word at least: "Frankfurt am Main" by "frankfurt main",
  // while "berliner" does not mean the "Siedlung der Berliner Baugesellschaft".
  const settlements = new Map<Word, Reading[]>();
  if (words.length > 1) {
    const textual = words.filter(({ number }) => !number);
    const firstWordNeedles = textual.map(({ start }) => `| ${start}`);
    const nameable: Reading[] = [];
    const candidateIdx = candidatePlaceIndices(
      placesIndex,
      textual.map(({ start }) => start),
    );
    const checkPlaceForSettlement = (i: number) => {
      if ((placeReaches[i] ?? 0) <= 0) return;
      const name = placeNames[i];
      const block = placeBlocks[i];
      if (!name || !block) return;
      const { key } = name;
      for (const needle of firstWordNeedles) {
        if (key.includes(needle)) {
          nameable.push({ name, block });
          break;
        }
      }
    };
    if (candidateIdx) {
      for (let k = 0; k < candidateIdx.length; k++) {
        const idx = candidateIdx[k];
        if (idx !== undefined) checkPlaceForSettlement(idx);
      }
    } else {
      for (let i = 0; i < placeNames.length; i++) checkPlaceForSettlement(i);
    }
    nameable.sort(
      ({ name: a }, { name: b }) =>
        reachOf(b) - reachOf(a) || from(a.coordinates) - from(b.coordinates),
    );
    for (const word of textual) {
      const spaceStart = ` ${word.start}`;
      settlements.set(
        word,
        nameable.filter(({ name }) => name.key.includes(spaceStart)),
      );
    }
  }

  const plan = buildQueryPlan(words, settlements);
  const { hasAnyNumber } = plan;

  const matches = new Map<string, Match>();
  let threshold = Number.NEGATIVE_INFINITY;
  let insertsSinceThreshold = 0;
  const matchedStreetKeys = new Set<string>();
  let streetMinLng = Number.POSITIVE_INFINITY;
  let streetMaxLng = Number.NEGATIVE_INFINITY;
  let streetMinLat = Number.POSITIVE_INFINITY;
  let streetMaxLat = Number.NEGATIVE_INFINITY;
  let streetBboxValid = true;

  const trackStreet = (name: IndexedName) => {
    if (!hasAnyNumber || name.type !== "street") return;
    matchedStreetKeys.add(name.key);
    const [lng, lat] = name.coordinates;
    if (
      Number.isFinite(lng) &&
      Number.isFinite(lat) &&
      Math.abs(lat) <= GRID_MAX_ABS_LAT &&
      Math.abs(lng) <= GRID_MAX_ABS_LNG
    ) {
      if (lng < streetMinLng) streetMinLng = lng;
      if (lng > streetMaxLng) streetMaxLng = lng;
      if (lat < streetMinLat) streetMinLat = lat;
      if (lat > streetMaxLat) streetMaxLat = lat;
    } else {
      streetBboxValid = false;
    }
  };

  const insertMatch = (block: IndexBlock, name: IndexedName, match: NameMatch, score: number) => {
    // Overlapping areas repeat a name, which must not use up the limits below. The pieces of a
    // street are told apart by their tile, which is where its house numbers are looked up.
    const { x, y } = tileAt(name.coordinates, block.nameZoom);
    const id = name.type === "street" ? `${name.key}${x}/${y}` : name.id;
    const known = matches.get(id);
    if (known && known.score >= score) {
      if (hasAnyNumber && name.type === "street") known.alternatives.push({ name, block });
    } else {
      const alternatives =
        known && hasAnyNumber && name.type === "street" ? [known, ...known.alternatives] : [];
      matches.set(id, { ...match, name, block, alternatives, score });
      trackStreet(name);
      if (!known) {
        insertsSinceThreshold++;
        if (
          matches.size >= MAX_MATCHES &&
          (threshold === Number.NEGATIVE_INFINITY || insertsSinceThreshold >= 64)
        ) {
          threshold = kthScore(matches, MAX_MATCHES);
          insertsSinceThreshold = 0;
        }
      }
    }
  };

  const considerFull = (
    block: IndexBlock,
    lines: string,
    start: number,
    tab: number,
    read: () => IndexedName,
    knownOwnWordIndex: number,
  ) => {
    let loaded: IndexedName | undefined;
    const load = () => (loaded ??= read());
    const match = matchNameRange(
      lines,
      start,
      tab,
      plan,
      () => load().coordinates,
      knownOwnWordIndex,
      false,
    );
    if (!match) return;
    const name = load();
    const nearness = 1 / (1 + from(name.coordinates) / 10_000);
    const size = name.type === "region" ? reachOf(name) / 15_000 : 0;
    const score = match.score + nearness + size + name.fame;
    if (
      score < threshold &&
      !(hasAnyNumber && name.type === "street" && matchedStreetKeys.has(name.key))
    ) {
      return;
    }
    insertMatch(block, name, match, score);
  };

  const best = () => [...matches].sort(([, a], [, b]) => b.score - a.score).slice(0, MAX_MATCHES);

  const isTooFarFromProximity = (lng: number, lat: number, needNearness: number): boolean => {
    if (needNearness > 1) return true;
    if (needNearness <= 0 || !validProximityLat || Math.abs(lat) > 90) return false;
    const maxDistM = 10_000 * (1 / needNearness - 1) + 10;
    const dLat = Math.abs(lat - proximityLat);
    if (dLat * CONSERVATIVE_M_PER_DEG_LAT > maxDistM) return true;
    if (canFastLng && dLat <= 2 && Math.abs(lng) <= GRID_MAX_ABS_LNG) {
      const dLng = Math.abs(lng - proximityLng);
      if (dLng <= 60 && dLng * fastLngMetersPerDeg > maxDistM) return true;
    }
    return false;
  };

  const considerPlaceAt = (i: number) => {
    const name = placeNames[i];
    const block = placeBlocks[i];
    if (!name || !block) return;
    const match = matchPlaceKey(name.key, plan, name.coordinates);
    if (!match) return;
    const size = name.type === "region" ? (placeReaches[i] ?? 0) / 15_000 : 0;
    const mayBeStreetAlt =
      hasAnyNumber && name.type === "street" && matchedStreetKeys.has(name.key);
    if (proximity && !mayBeStreetAlt && threshold !== Number.NEGATIVE_INFINITY) {
      const [lng, lat] = name.coordinates;
      if (isTooFarFromProximity(lng, lat, threshold - match.score - size - name.fame)) return;
    }
    const nearness = 1 / (1 + from(name.coordinates) / 10_000);
    const score = match.score + nearness + size + name.fame;
    if (score < threshold && !mayBeStreetAlt) return;
    insertMatch(block, name, match, score);
  };

  // Every matching place must contain at least one `own` word of the query.
  const placeWordPrefixes: string[] = [];
  for (const pw of plan.prepared) {
    if (pw.isNonOnlyNumber) {
      if (pw.isFirstNumberOccurrence) placeWordPrefixes.push(pw.word.full);
    } else {
      placeWordPrefixes.push(pw.word.start);
    }
  }
  const placeCandidates = candidatePlaceIndices(placesIndex, placeWordPrefixes);
  if (placeCandidates) {
    for (let k = 0; k < placeCandidates.length; k++) {
      const idx = placeCandidates[k];
      if (idx !== undefined) considerPlaceAt(idx);
    }
  } else {
    for (let i = 0; i < placeNames.length; i++) considerPlaceAt(i);
  }

  // Words that name no settlement have to be in the name, so one of them finds every candidate.
  const required = words.filter((word) => !word.number && !settlements.get(word)?.length);
  const seedWords = required.length
    ? [required.reduce((a, b) => (b.start.length > a.start.length ? b : a))]
    : words;
  const seedEntries: { start: string; spaceStart: string; wordIndex: number }[] = [];
  for (const sw of seedWords) {
    if (seedEntries.some((entry) => entry.start === sw.start)) continue;
    seedEntries.push({
      start: sw.start,
      spaceStart: ` ${sw.start}`,
      wordIndex: words.indexOf(sw),
    });
  }

  const anchors = [...settlements.values()].flatMap((found) =>
    found.slice(0, MAX_NAMED_PLACES).map(({ name }) => name.coordinates),
  );
  if (proximity) anchors.push(proximity);
  const distance = ({ center }: IndexBlock) =>
    anchors.length ? Math.min(...anchors.map((point) => haversineDistance(point, center))) : 0;
  const parts = new Set<string>();
  const nearest = blocks
    .map((block) => ({ block, distance: distance(block) }))
    .sort((a, b) => a.distance - b.distance)
    .filter(({ block }) => {
      // Other downloads of a chosen block still count as the same part of the map.
      const key = block.center.join();
      if (parts.size === MAX_BLOCKS) return parts.has(key);
      parts.add(key);
      return true;
    });

  const metaScratch: LineMetaScratch = { type: META_UNKNOWN, lng: 0, lat: 0, fame: 0, size: 0 };
  const coordScratch: LngLat = [0, 0];

  const canSkipBlockByAlternatives = (block: IndexBlock, posting: PrefixPosting): boolean => {
    if (!hasAnyNumber || matchedStreetKeys.size === 0) return true;
    if (!streetBboxValid || !posting.bboxValid) return false;
    if (
      Math.abs(posting.minLat) > GRID_MAX_ABS_LAT ||
      Math.abs(posting.maxLat) > GRID_MAX_ABS_LAT ||
      Math.abs(posting.minLng) > GRID_MAX_ABS_LNG ||
      Math.abs(posting.maxLng) > GRID_MAX_ABS_LNG
    ) {
      return false;
    }
    const tileMarginDeg = 360 / 2 ** block.nameZoom + 0.01;
    return (
      posting.maxLng < streetMinLng - tileMarginDeg ||
      posting.minLng > streetMaxLng + tileMarginDeg ||
      posting.maxLat < streetMinLat - tileMarginDeg ||
      posting.minLat > streetMaxLat + tileMarginDeg
    );
  };

  /**
   * For multi-word queries with named settlements, finds which word indices cannot be satisfied
   * by proximity anywhere inside `posting`'s bbox, so they must appear in the line's key.
   */
  const blockRequiredSettlements = (
    posting: PrefixPosting,
  ): { mask: number; needles: string[] } | undefined => {
    if (words.length <= 1 || !posting.summaryReady || posting.hasUnknown || !posting.bboxValid) {
      return undefined;
    }
    let mask = 0;
    let needles: string[] | undefined;
    for (let i = 0; i < plan.prepared.length; i++) {
      const pw = plan.prepared[i];
      if (!pw || pw.isNonOnlyNumber || pw.settlements.length === 0) continue;
      let anyNearBlock = false;
      for (const cand of pw.settlements) {
        const minDist = minBboxDistance(
          cand.reading.name.coordinates,
          posting.minLng,
          posting.maxLng,
          posting.minLat,
          posting.maxLat,
        );
        if (minDist <= cand.reach2 + 1) {
          anyNearBlock = true;
          break;
        }
      }
      if (!anyNearBlock) {
        if (i < 30) mask |= 1 << i;
        if (!needles) needles = [pw.spaceStart];
        else needles.push(pw.spaceStart);
      }
    }
    return needles ? { mask, needles } : undefined;
  };

  const considerPostingEntry = (
    block: IndexBlock,
    lines: string,
    posting: PrefixPosting,
    idx: number,
    knownOwnWordIndex: number,
    exactMatchOnly: boolean,
    blockMayHaveStreetAlt: boolean,
  ) => {
    const start = posting.starts[idx] ?? 0;
    const tab = posting.tabs[idx] ?? 0;
    const meta = ensurePostingMeta(lines, posting, idx, metaScratch);
    const type = meta.types[idx] ?? META_UNKNOWN;
    if (type === META_UNKNOWN) {
      considerFull(block, lines, start, tab, () => decodeName(lines, start), knownOwnWordIndex);
      return;
    }

    const lng = meta.lngs[idx] ?? 0;
    const lat = meta.lats[idx] ?? 0;
    const fame = meta.fames[idx] ?? 0;
    const size = meta.sizes ? (meta.sizes[idx] ?? 0) : 0;
    const mayBeStreetAlt = blockMayHaveStreetAlt && type === META_STREET;

    if (!mayBeStreetAlt && threshold !== Number.NEGATIVE_INFINITY) {
      if (proximity) {
        if (isTooFarFromProximity(lng, lat, threshold - 2 - size - fame)) return;
      } else if (3 + size + fame < threshold) {
        return;
      }
    }

    let match: NameMatch | undefined;
    if (exactMatchOnly && plan.singleWord) {
      if (!keyIncludes(lines, start, tab, plan.singleWord.fullExact)) return;
      match = { own: plan.singleWord.own, named: EMPTY_READINGS, score: 2 };
    } else {
      coordScratch[0] = lng;
      coordScratch[1] = lat;
      match = matchNameRange(
        lines,
        start,
        tab,
        plan,
        () => coordScratch,
        knownOwnWordIndex,
        !posting.hasAliases,
      );
      if (!match) return;
      if (exactMatchOnly && match.score < 2) return;
    }

    let score: number;
    if (proximity) {
      if (!mayBeStreetAlt && threshold !== Number.NEGATIVE_INFINITY) {
        if (isTooFarFromProximity(lng, lat, threshold - match.score - size - fame)) return;
      }
      coordScratch[0] = lng;
      coordScratch[1] = lat;
      const nearness = 1 / (1 + haversineDistance(coordScratch, proximity) / 10_000);
      score = match.score + nearness + size + fame;
    } else {
      score = match.score + 1 + size + fame;
    }

    if (score < threshold) {
      if (!mayBeStreetAlt) return;
      const key = lines.slice(start, tab);
      if (!matchedStreetKeys.has(key)) return;
      coordScratch[0] = lng;
      coordScratch[1] = lat;
      const { x, y } = tileAt(coordScratch, block.nameZoom);
      const known = matches.get(`${key}${x}/${y}`);
      if (!known) return;
      known.alternatives.push({ name: decodeName(lines, start), block });
      return;
    }

    insertMatch(block, decodeName(lines, start), match, score);
  };

  for (const { block } of nearest) {
    signal?.throwIfAborted();
    let lines: string;
    try {
      lines = await index.names(block, signal);
    } catch {
      // An archive that cannot be read must not cost the other results.
      complete = false;
      continue;
    }

    const singleSeed = seedEntries.length === 1 ? seedEntries[0] : undefined;
    if (singleSeed) {
      if (singleSeed.start.length >= 2) {
        const prefix = singleSeed.start.slice(0, 2);
        const posting = getPrefixPosting(lines, prefix);
        if (posting.count > 0) {
          const canSkipAlt =
            posting.summaryReady && !posting.hasUnknown
              ? canSkipBlockByAlternatives(block, posting)
              : !hasAnyNumber || matchedStreetKeys.size === 0;
          const blockMayHaveStreetAlt = !canSkipAlt;
          const reqSettlements = blockRequiredSettlements(posting);
          let skipBlock = false;
          let exactOnly = false;
          let allowedExactLengths: Set<number> | undefined;
          if (
            posting.summaryReady &&
            !posting.hasUnknown &&
            threshold !== Number.NEGATIVE_INFINITY &&
            canSkipAlt
          ) {
            const minDist =
              proximity && posting.bboxValid
                ? minBboxDistance(
                    proximity,
                    posting.minLng,
                    posting.maxLng,
                    posting.minLat,
                    posting.maxLat,
                  )
                : 0;
            const maxNearness = proximity ? 1 / (1 + minDist / 10_000) : 1;
            const maxBase = maxNearness + (posting.hasRegion ? 1 : 0) + posting.maxFame;
            if (2 + maxBase < threshold - 1e-12) {
              skipBlock = true;
            } else if (1.5 + maxBase < threshold - 1e-12) {
              exactOnly = true;
              if (plan.singleWord && !posting.hasAliases) {
                const exactLen = plan.singleWord.fullExact.length;
                if (exactLen < posting.minSingleLen || exactLen > posting.maxSingleLen) {
                  skipBlock = true;
                }
              } else if (!posting.hasAliases && words.length <= 4) {
                let reqMask = reqSettlements?.mask ?? 0;
                const seedPrepared = plan.prepared[singleSeed.wordIndex];
                if (seedPrepared && !seedPrepared.isNonOnlyNumber) {
                  reqMask |= 1 << singleSeed.wordIndex;
                }
                const lengths = exactKeyLengthsForQuery(
                  plan,
                  reqMask,
                  posting.minSingleLen,
                  posting.maxSingleLen,
                );
                if (lengths.size === 0) skipBlock = true;
                else allowedExactLengths = lengths;
              }
            }
          }
          if (!skipBlock) {
            const needSeedCheck = singleSeed.start.length > 2;
            const { starts, tabs, count } = posting;
            const knownWordIdx = singleSeed.wordIndex;
            if (exactOnly && plan.singleWord) {
              const exactNeedle = plan.singleWord.fullExact;
              const exactLen = exactNeedle.length;
              const singleOnly = !posting.hasAliases;
              for (let i = 0; i < count; i++) {
                const start = starts[i] ?? 0;
                const tab = tabs[i] ?? 0;
                const keyLen = tab - start;
                if (singleOnly ? keyLen !== exactLen : keyLen < exactLen) continue;
                if (
                  singleOnly
                    ? !lines.startsWith(exactNeedle, start)
                    : !keyIncludes(lines, start, tab, exactNeedle)
                ) {
                  continue;
                }
                considerPostingEntry(
                  block,
                  lines,
                  posting,
                  i,
                  knownWordIdx,
                  true,
                  blockMayHaveStreetAlt,
                );
              }
            } else if (allowedExactLengths) {
              const reqNeedles = reqSettlements?.needles;
              for (let i = 0; i < count; i++) {
                const start = starts[i] ?? 0;
                const tab = tabs[i] ?? 0;
                if (!allowedExactLengths.has(tab - start)) continue;
                if (reqNeedles) {
                  let hasAll = true;
                  for (const reqNeedle of reqNeedles) {
                    if (!keyIncludes(lines, start, tab, reqNeedle)) {
                      hasAll = false;
                      break;
                    }
                  }
                  if (!hasAll) continue;
                }
                if (needSeedCheck && !keyIncludes(lines, start, tab, singleSeed.spaceStart)) {
                  continue;
                }
                considerPostingEntry(
                  block,
                  lines,
                  posting,
                  i,
                  knownWordIdx,
                  true,
                  blockMayHaveStreetAlt,
                );
              }
            } else if (reqSettlements) {
              const reqNeedles = reqSettlements.needles;
              for (let i = 0; i < count; i++) {
                const start = starts[i] ?? 0;
                const tab = tabs[i] ?? 0;
                let hasAll = true;
                for (const reqNeedle of reqNeedles) {
                  if (!keyIncludes(lines, start, tab, reqNeedle)) {
                    hasAll = false;
                    break;
                  }
                }
                if (!hasAll) continue;
                if (needSeedCheck && !keyIncludes(lines, start, tab, singleSeed.spaceStart)) {
                  continue;
                }
                considerPostingEntry(
                  block,
                  lines,
                  posting,
                  i,
                  knownWordIdx,
                  exactOnly,
                  blockMayHaveStreetAlt,
                );
              }
            } else {
              for (let i = 0; i < count; i++) {
                const start = starts[i] ?? 0;
                const tab = tabs[i] ?? 0;
                if (needSeedCheck && !keyIncludes(lines, start, tab, singleSeed.spaceStart)) {
                  continue;
                }
                considerPostingEntry(
                  block,
                  lines,
                  posting,
                  i,
                  knownWordIdx,
                  exactOnly,
                  blockMayHaveStreetAlt,
                );
              }
            }
          }
        }
      } else {
        // Single-character seed: no `seen` Set needed because `at` advances past each newline.
        const needle = singleSeed.spaceStart;
        let at = lines.indexOf(needle);
        while (at !== -1) {
          const start = lines.lastIndexOf("\n", at) + 1;
          const tab = lines.indexOf("\t", start);
          const newline = lines.indexOf("\n", tab !== -1 ? tab : at);
          if (tab !== -1 && at < tab) {
            considerFull(
              block,
              lines,
              start,
              tab,
              () => decodeName(lines, start),
              singleSeed.wordIndex,
            );
          }
          if (newline === -1) break;
          at = lines.indexOf(needle, newline + 1);
        }
      }
    } else {
      const seen = new Set<number>();
      for (const seed of seedEntries) {
        if (seed.start.length >= 2) {
          const prefix = seed.start.slice(0, 2);
          const posting = getPrefixPosting(lines, prefix);
          const needSeedCheck = seed.start.length > 2;
          const blockMayHaveStreetAlt =
            hasAnyNumber &&
            matchedStreetKeys.size > 0 &&
            !(
              posting.summaryReady &&
              !posting.hasUnknown &&
              canSkipBlockByAlternatives(block, posting)
            );
          const { starts, tabs, count } = posting;
          for (let i = 0; i < count; i++) {
            const start = starts[i] ?? 0;
            const tab = tabs[i] ?? 0;
            if (needSeedCheck && !keyIncludes(lines, start, tab, seed.spaceStart)) continue;
            if (seen.has(start)) continue;
            seen.add(start);
            considerPostingEntry(
              block,
              lines,
              posting,
              i,
              seed.wordIndex,
              false,
              blockMayHaveStreetAlt,
            );
          }
        } else {
          const needle = seed.spaceStart;
          let at = lines.indexOf(needle);
          while (at !== -1) {
            const start = lines.lastIndexOf("\n", at) + 1;
            const tab = lines.indexOf("\t", start);
            const newline = lines.indexOf("\n", tab !== -1 ? tab : at);
            if (tab !== -1 && at < tab && !seen.has(start)) {
              seen.add(start);
              considerFull(
                block,
                lines,
                start,
                tab,
                () => decodeName(lines, start),
                seed.wordIndex,
              );
            }
            if (newline === -1) break;
            at = lines.indexOf(needle, newline + 1);
          }
        }
      }
    }

    if (matches.size > MAX_MATCHES) {
      const kept = best();
      matches.clear();
      if (hasAnyNumber) {
        matchedStreetKeys.clear();
        streetMinLng = Number.POSITIVE_INFINITY;
        streetMaxLng = Number.NEGATIVE_INFINITY;
        streetMinLat = Number.POSITIVE_INFINITY;
        streetMaxLat = Number.NEGATIVE_INFINITY;
        streetBboxValid = true;
      }
      for (const [id, match] of kept) {
        matches.set(id, match);
        trackStreet(match.name);
      }
      threshold = kept[MAX_MATCHES - 1]?.[1].score ?? Number.NEGATIVE_INFINITY;
      insertsSinceThreshold = 0;
    } else if (matches.size === MAX_MATCHES) {
      threshold = kthScore(matches, MAX_MATCHES);
      insertsSinceThreshold = 0;
    }
  }

  const context: SuggestionScoreContext = { query, proximity: proximity ?? undefined, zoom };
  const label = ({ names }: TileName) =>
    resolveLabelName(names, locale) ??
    names[LOCAL_SCRIPT_NAME_KEY] ??
    Object.values(names)[0] ??
    "";
  /** "Mitte, Berlin", with the credits of the row and of the areas that supplied these names. */
  const describe = ({ named }: Match, coordinates: LngLat, own: Attribution[]) => {
    const around = surroundings(coordinates, placesIndex, named);
    const sublabel = snapshotContributors(...around.map(({ block }) => block.contributors));
    return {
      sublabel: [...new Set(around.map(({ name }) => label(name)))].join(", ") || undefined,
      contributors: snapshotContributors(own, sublabel),
      fieldContributors: {
        id: own,
        type: own,
        rawCategory: own,
        coordinates: own,
        label: own,
        address: own,
        sublabel,
      },
    };
  };

  const found = best().map(([, match]) => match);
  const rows = found.map((match) => {
    const { id, type, rawCategory, coordinates, names, fame } = match.name;
    const shown = label(match.name);
    const answers = (name: string) => {
      const key = ` ${matchKey(name)}`;
      return words.every(({ start }, at) => !match.own.has(at) || startsWord(key, start));
    };
    // Found by its name in another language: the row says which.
    const alias = answers(shown) ? undefined : Object.values(names).find(answers);
    const { contributors } = match.block;
    const row: AutocompleteResult = {
      id,
      type,
      rawCategory,
      coordinates,
      label: shown,
      // Known to be missing, so that the name or the town does not stand in for it.
      address: "",
      fame,
      ...(type === "region" ? { contributors } : describe(match, coordinates, contributors)),
      ...(alias && {
        searchMatch: { kind: "name", value: alias, normalized: normalizeSearchTerm(alias) },
      }),
    };
    return { row, score: suggestionScore(row, context) };
  });

  /** The house on a street, out of the first overlapping area that has it. */
  const houseOn = async (match: Match, number: string) => {
    const readings = index.byPreference([match, ...match.alternatives], match.name.coordinates);
    for (const { name, block } of readings) {
      signal?.throwIfAborted();
      try {
        const { address, bytes } = await index.tile(block, name.coordinates);
        // The index keeps the local name first, or the first available translation.
        const [street] = Object.values(name.names);
        const house = bytes && street && findTileHouse(bytes, address, street, number);
        if (house) return { house, street: name, contributors: block.contributors };
      } catch {
        // The next area may have it too, though not as the map shows it here.
        complete = false;
      }
    }
    return undefined;
  };
  /**
   * Whether the text is this address and nothing else: the whole name of the street beside the
   * number, and whole names of the district and town the maps have there. Anything more, such as
   * a postcode, which they do not have, or a comma at the end, can mean another house.
   */
  const isAllTyped = (street: IndexedName, { full, isComplete }: Word, position: LngLat) => {
    if (!isComplete || !/[\p{L}\p{M}\p{N}]\s*$/u.test(query)) return false;
    const formsOf = ({ key }: IndexedName) => key.split(/ ?\| ?/u).filter(Boolean);
    const around = surroundings(position, placesIndex, [])
      .flatMap(({ name }) => formsOf(name))
      .sort((a, b) => b.length - a.length);
    const typed = ` ${words.map((word) => word.full).join(" ")} `;
    return formsOf(street)
      .flatMap((name) => [` ${name} ${full} `, ` ${full} ${name} `])
      .some((address) => {
        const others = typed.replace(address, " ");
        const unknown = around.reduce((left, name) => left.replace(` ${name} `, " "), others);
        return others !== typed && !unknown.trim();
      });
  };
  const addresses = found.flatMap((match) => {
    const number = match.name.type === "street" ? houseNumberOf(words, match.own) : undefined;
    return number?.number ? [{ match, number, typed: number.number }] : [];
  });
  for (const { match, number, typed } of addresses.slice(0, MAX_HOUSE_TILES)) {
    const reading = await houseOn(match, typed);
    if (!reading) continue;
    const { house, street, contributors } = reading;
    const numberFirst = NUMBER_FIRST.test(street.names.name ?? label(street));
    const inOrder = (name: string, at: string) => (numberFirst ? `${at} ${name}` : `${name} ${at}`);
    const text = inOrder(label(street), typed);
    const isExact = isAllTyped(street, number, house.coordinates);
    const row: AutocompleteResult = {
      ...house,
      type: "address",
      label: text,
      address: text,
      ...describe(match, house.coordinates, contributors),
      // Enter opens an address only with this evidence.
      ...(isExact && {
        searchMatch: { kind: "name", value: text, normalized: normalizeSearchTerm(query) },
      }),
    };
    // What else was typed, such as a postcode, does not make it a worse answer than the street.
    const named = words.flatMap(({ full }, at) => (match.own.has(at) ? [full] : [])).join(" ");
    const asked = isExact ? query : inOrder(named, number.full);
    rows.push({ row, score: suggestionScore(row, { ...context, query: asked }) });
  }

  rows.sort((a, b) => b.score - a.score);
  const unique: AutocompleteResult[] = [];
  for (const { row } of rows) {
    if (unique.length === MAX_ROWS) break;
    if (!unique.some((other) => sameThing(row, other))) unique.push(row);
  }
  return { rows: unique, complete };
}
