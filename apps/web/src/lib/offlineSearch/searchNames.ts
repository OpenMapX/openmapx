import {
  type AutocompleteResult,
  haversineDistance,
  isTransitRawCategory,
  type LngLat,
  matchKey,
  normalizeSearchTerm,
  type SuggestionScoreContext,
  suggestionScore,
} from "@openmapx/core";
import { resolveLabelName } from "../labelNames";
import { decodeName, type IndexBlock, type IndexedName, type OfflineNameIndex } from "./nameIndex";
import { findTileHouse, type TileName } from "./tileNames";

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

/** How the typed words answer to a name. */
interface NameMatch {
  /** Words of the name itself. */
  own: string[];
  /** Settlements typed beside it: Berlin in "torstraße berlin". */
  named: IndexedName[];
  /** Numbers that are not part of the name: a house number, a postcode. */
  numbers: string[];
  score: number;
}

interface Match extends NameMatch {
  name: IndexedName;
  block: IndexBlock;
}

const MAX_ROWS = 20;
/** Blocks searched, closest first: about 18,000 km² at 52° north. */
const MAX_BLOCKS = 32;
/** Matches scored in full, after a cheap first ranking. */
const MAX_MATCHES = 100;
/** Settlements named in the query whose surroundings are searched too. */
const MAX_NAMED_PLACES = 8;
const MAX_HOUSE_TILES = 12;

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
const DISTRICTS: ReadonlySet<string> = new Set(["borough", "suburb", "quarter", "neighbourhood"]);

/** Rows with one name this close together are one thing: a street's pieces, a stop's platforms, a shop mapped twice. */
const SAME_STREET_M = 3_000;
const SAME_STOP_M = 250;
const SAME_PLACE_M = 50;

const placeKind = ({ rawCategory }: TileName) => rawCategory.slice("place/".length);
const reachOf = (place: TileName) => REACH_M[placeKind(place)] ?? 0;
const isNumber = (word: string) => /^\d+\p{L}?$/u.test(word);
/** Whether a word of the name starts with `word`. */
const startsWord = (key: string, word: string) => key.includes(` ${word}`);

/** The typed words, with "12 a" read as the house number 12a. */
function wordsOf(query: string): string[] {
  return matchKey(query)
    .replace(/(^| )(\d+) (\p{L})(?= |$)/gu, "$1$2$3")
    .split(" ")
    .filter(Boolean);
}

/**
 * Whether a name answers the query, and how well. Every word has to start a
 * word of the name or of a settlement around it; numbers may also be a house
 * number or a postcode, which the map tiles do not have.
 */
function matchName(
  name: Pick<IndexedName, "key">,
  words: readonly string[],
  settlements: ReadonlyMap<string, readonly IndexedName[]>,
  coordinates: () => LngLat,
): NameMatch | undefined {
  const own = words.filter((word) => startsWord(name.key, word));
  if (own.length === 0) return undefined;
  const numbersOnly = words.every(isNumber);
  const numbers: string[] = [];
  const named: IndexedName[] = [];
  for (const word of words) {
    if (own.includes(word)) continue;
    if (isNumber(word) && !numbersOnly) {
      numbers.push(word);
      continue;
    }
    const point = coordinates();
    const settlement = settlements
      .get(word)
      ?.find((place) => haversineDistance(place.coordinates, point) <= reachOf(place) * 2);
    if (!settlement) return undefined;
    named.push(settlement);
  }
  const phrase = `| ${own.join(" ")}`;
  const score = name.key.includes(`${phrase}|`) ? 2 : name.key.includes(phrase) ? 1.5 : 1;
  return { own, named, numbers, score };
}

/** The lines of a block that contain one of `seeds` as the start of a word. */
function* linesWith(
  lines: string,
  seeds: readonly string[],
): Generator<{ start: number; key: string }> {
  const seen = new Set<number>();
  for (const seed of seeds) {
    let at = lines.indexOf(` ${seed}`);
    while (at !== -1) {
      const start = lines.lastIndexOf("\n", at) + 1;
      const tab = lines.indexOf("\t", start);
      // A hit behind the tab is in the stored details, not in the searched forms.
      if (at < tab && !seen.has(start)) {
        seen.add(start);
        yield { start, key: lines.slice(start, tab) };
      }
      at = lines.indexOf(` ${seed}`, lines.indexOf("\n", at));
    }
  }
}

/** "Mitte, Berlin": the district and settlement around a point, preferring those the query named. */
function surroundings(
  point: LngLat,
  places: readonly IndexedName[],
  named: readonly IndexedName[],
  label: (place: TileName) => string,
): string | undefined {
  const closest = (district: boolean) => {
    let best = named.find((place) => DISTRICTS.has(placeKind(place)) === district);
    let share = best ? 0 : 1;
    for (const place of places) {
      if (DISTRICTS.has(placeKind(place)) !== district) continue;
      if (Math.abs(place.coordinates[1] - point[1]) > 0.2) continue;
      const next = haversineDistance(place.coordinates, point) / reachOf(place);
      if (next < share) [best, share] = [place, next];
    }
    return best;
  };
  const parts = [closest(true), closest(false)].flatMap((place) => (place ? [label(place)] : []));
  return [...new Set(parts)].join(", ") || undefined;
}

function sameThing(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (a.id === b.id) return true;
  if (a.type !== b.type || a.label !== b.label || !a.coordinates || !b.coordinates) return false;
  const limit =
    a.type === "street"
      ? SAME_STREET_M
      : a.rawCategory && isTransitRawCategory(a.rawCategory)
        ? SAME_STOP_M
        : SAME_PLACE_M;
  return haversineDistance(a.coordinates, b.coordinates) < limit;
}

/** The best matches for the typed text among the names of the downloaded areas. */
export async function searchNames(
  index: OfflineNameIndex,
  { query, locale, proximity, zoom, signal }: NameQuery,
): Promise<FoundNames> {
  const words = wordsOf(query);
  if (words.join("").length < 2) return { rows: [], complete: true };
  let complete = true;
  /** What `read` returns; an archive that cannot be read must not cost the other results. */
  const readable = async <T>(read: Promise<T>): Promise<T | undefined> => {
    signal?.throwIfAborted();
    try {
      return await read;
    } catch {
      complete = false;
      return undefined;
    }
  };
  const blocks = index.readyBlocks();
  const places = blocks.flatMap((block) => block.places.map((name) => ({ name, block })));

  const from = (point: LngLat) => (proximity ? haversineDistance(point, proximity) : 0);
  // A settlement is named by its first word at least: "Frankfurt am Main" by "frankfurt main",
  // while "berliner" does not mean the "Siedlung der Berliner Baugesellschaft".
  const settlements = new Map<string, IndexedName[]>();
  if (words.length > 1) {
    const nameable = places
      .map(({ name }) => name)
      .filter((name) => reachOf(name) > 0 && words.some((word) => name.key.includes(`| ${word}`)))
      .sort((a, b) => reachOf(b) - reachOf(a) || from(a.coordinates) - from(b.coordinates));
    for (const word of words)
      settlements.set(
        word,
        nameable.filter((name) => startsWord(name.key, word)),
      );
  }

  const matches: Match[] = [];
  const consider = (block: IndexBlock, key: string, read: () => IndexedName) => {
    let name: IndexedName | undefined;
    const load = () => (name ??= read());
    const match = matchName({ key }, words, settlements, () => load().coordinates);
    if (!match) return;
    const { coordinates, type, fame } = load();
    const nearness = 1 / (1 + from(coordinates) / 10_000);
    const size = type === "region" ? reachOf(load()) / 15_000 : 0;
    matches.push({ ...match, name: load(), block, score: match.score + nearness + size + fame });
  };
  const keepBest = () => {
    matches.sort((a, b) => b.score - a.score);
    matches.length = Math.min(matches.length, MAX_MATCHES);
  };
  for (const { name, block } of places) consider(block, name.key, () => name);

  // Words that name no settlement have to be in the name, so one of them finds every candidate.
  const required = words.filter((word) => !isNumber(word) && !settlements.get(word)?.length);
  const seeds = required.length
    ? [required.reduce((a, b) => (b.length > a.length ? b : a))]
    : words;
  const anchors = [...settlements.values()].flatMap((found) => found.slice(0, MAX_NAMED_PLACES));
  const distance = ({ center }: IndexBlock) =>
    Math.min(from(center), ...anchors.map((place) => haversineDistance(place.coordinates, center)));
  const nearest = blocks
    .map((block) => ({ block, distance: distance(block) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_BLOCKS);
  for (const { block } of nearest) {
    const lines = await readable(index.names(block));
    if (lines === undefined) continue;
    for (const { start, key } of linesWith(lines, seeds))
      consider(block, key, () => decodeName(lines, start));
    keepBest();
  }
  keepBest();

  const context: SuggestionScoreContext = { query, proximity: proximity ?? undefined, zoom };
  const label = (name: TileName) => resolveLabelName(name.names, locale) ?? name.names.name ?? "";
  const allPlaces = places.map(({ name }) => name);
  const describe = ({ named }: Match, coordinates: LngLat) =>
    surroundings(coordinates, allPlaces, named, label);

  const rows = matches.map((match) => {
    const { id, type, rawCategory, coordinates, names, fame } = match.name;
    const shown = label(match.name);
    const answers = (name: string) =>
      match.own.every((word) => startsWord(` ${matchKey(name)}`, word));
    // Found by its name in another language: the row says which.
    const alias = answers(shown) ? undefined : Object.values(names).find(answers);
    const row: AutocompleteResult = {
      id,
      type,
      rawCategory,
      coordinates,
      label: shown,
      address: shown,
      sublabel: type === "region" ? undefined : describe(match, coordinates),
      fame,
      contributors: match.block.contributors,
      ...(alias && {
        searchMatch: { kind: "name", value: alias, normalized: normalizeSearchTerm(alias) },
      }),
    };
    return { row, score: suggestionScore(row, context) };
  });

  const numberFirst = words[0] !== undefined && isNumber(words[0]);
  const streets = matches.filter(({ name, numbers }) => name.type === "street" && numbers.length);
  for (const match of streets.slice(0, MAX_HOUSE_TILES)) {
    const tile = await readable(index.tile(match.block, match.name.coordinates));
    if (!tile?.bytes) continue;
    for (const number of match.numbers) {
      const house = findTileHouse(tile.bytes, tile.address, match.name.names.name ?? "", number);
      if (!house) continue;
      const street = label(match.name);
      const text = numberFirst ? `${number} ${street}` : `${street} ${number}`;
      const row: AutocompleteResult = {
        ...house,
        type: "address",
        label: text,
        address: text,
        sublabel: describe(match, house.coordinates),
        // Street and number are the address typed, also beside a postcode, which tiles do not have.
        searchMatch: { kind: "name", value: text, normalized: normalizeSearchTerm(query) },
        contributors: match.block.contributors,
      };
      rows.push({ row, score: suggestionScore(row, context) });
    }
  }

  rows.sort((a, b) => b.score - a.score);
  const unique: AutocompleteResult[] = [];
  for (const { row } of rows) {
    if (unique.length === MAX_ROWS) break;
    if (!unique.some((other) => sameThing(row, other))) unique.push(row);
  }
  return { rows: unique, complete };
}
