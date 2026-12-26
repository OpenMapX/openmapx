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
}

/** A settlement or district, with the area it was read from. */
interface Settlement {
  name: IndexedName;
  block: IndexBlock;
}

/** How the typed words answer to a name. */
interface NameMatch {
  /** Positions of the typed words that belong to the name itself. */
  own: ReadonlySet<number>;
  /** Settlements typed beside it: Berlin in "torstraße berlin". */
  named: Settlement[];
  score: number;
}

interface Match extends NameMatch {
  name: IndexedName;
  block: IndexBlock;
  /** Blocks of overlapping areas that have the same name. */
  alternatives: IndexBlock[];
}

const MAX_ROWS = 20;
/** Parts of the map searched, closest first: about 18,000 km² at 52° north. */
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
const reachOf = (place: TileName) => REACH_M[placeKind(place)] ?? 0;
const isAround = ({ name }: Settlement, point: LngLat) =>
  haversineDistance(name.coordinates, point) <= reachOf(name) * 2;
/** Whether a word of the name starts with `start`. */
const startsWord = (key: string, start: string) => key.includes(` ${start}`);
const hasWord = (key: string, word: string) =>
  key.includes(` ${word} `) || key.includes(` ${word}|`);

function wordsOf(query: string): Word[] {
  return query.split(HOUSE_NUMBER).flatMap((part, at): Word[] => {
    if (at % 2) {
      const number = houseKey(part);
      const key = matchKey(number);
      return [{ start: key, full: key, number }];
    }
    return (part.match(/[\p{L}\p{M}\p{N}'’ʼ`]+/gu) ?? []).flatMap((typed) => {
      const full = matchKey(typed);
      const start = /str$/iu.test(typed) ? full.slice(0, -"asse".length) : full;
      return full ? [{ start, full }] : [];
    });
  });
}

/**
 * Whether a name answers the query, and how well. Every word has to start a
 * word of the name or of a settlement around it; numbers may also be a house
 * number or a postcode, which the names do not have.
 */
function matchName(
  key: string,
  words: readonly Word[],
  settlements: ReadonlyMap<Word, readonly Settlement[]>,
  coordinates: () => LngLat,
): NameMatch | undefined {
  const numbersOnly = words.every(({ number }) => number);
  const own = new Set<number>();
  for (const [at, { start, full, number }] of words.entries()) {
    // Beside a name a number counts in full and once: the 1 of "Straße des 17. Juni 1" is the house.
    const belongs =
      number && !numbersOnly
        ? hasWord(key, full) && words.findIndex((word) => word.number === number) === at
        : startsWord(key, start);
    if (belongs) own.add(at);
  }
  if (own.size === 0) return undefined;

  const named: Settlement[] = [];
  for (const [at, word] of words.entries()) {
    if (own.has(at) || (word.number && !numbersOnly)) continue;
    const point = coordinates();
    const settlement = settlements.get(word)?.find((place) => isAround(place, point));
    if (!settlement) return undefined;
    named.push(settlement);
  }
  const phrase = (form: "start" | "full") =>
    `| ${words.flatMap((word, at) => (own.has(at) ? [word[form]] : [])).join(" ")}`;
  const starts = key.includes(phrase("full")) || key.includes(phrase("start"));
  return { own, named, score: key.includes(`${phrase("full")}|`) ? 2 : starts ? 1.5 : 1 };
}

/**
 * The house number typed beside a street's name. None when another number
 * stands beside it that is no postcode: the 3 of "12, 3" may be a part of it,
 * and a wrong address is worse than none.
 */
function houseNumberOf(words: readonly Word[], own: ReadonlySet<number>): string | undefined {
  const numberAt = (at: number) => (own.has(at) ? undefined : words[at]?.number);
  const [house, other] = words
    .flatMap((_, at) => {
      const number = own.has(at - 1) || own.has(at + 1) ? numberAt(at) : undefined;
      return number ? [{ at, number }] : [];
    })
    .sort((a, b) => a.number.length - b.number.length);
  if (!house) return undefined;
  const beside = [other?.number, numberAt(house.at - 1), numberAt(house.at + 1)];
  return beside.every((number) => !number || POSTCODE.test(number)) ? house.number : undefined;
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

/** The district and settlement around a point, preferring those the query named. */
function surroundings(
  point: LngLat,
  places: readonly Settlement[],
  named: readonly Settlement[],
): Settlement[] {
  const closest = (district: boolean) => {
    const wanted = ({ name }: Settlement) => DISTRICTS.has(placeKind(name)) === district;
    let best = named.find(wanted);
    let share = best ? 0 : 1;
    for (const place of places) {
      if (!wanted(place)) continue;
      const { coordinates } = place.name;
      if (Math.abs(coordinates[1] - point[1]) > 0.2) continue;
      const next = haversineDistance(coordinates, point) / reachOf(place.name);
      if (next < share) [best, share] = [place, next];
    }
    return best ? [best] : [];
  };
  return [...closest(true), ...closest(false)];
}

function sameThing(a: AutocompleteResult, b: AutocompleteResult): boolean {
  if (a.type !== "street" || b.type !== "street") return sameSuggestion(a, b);
  if (a.label !== b.label || !a.coordinates || !b.coordinates) return false;
  return haversineDistance(a.coordinates, b.coordinates) < SAME_STREET_M;
}

/** The best matches for the typed text among the names of the downloaded areas. */
export async function searchNames(
  index: OfflineNameIndex,
  { query, locale, proximity, zoom, signal }: NameQuery,
): Promise<FoundNames> {
  const words = wordsOf(query);
  if (words.map(({ start }) => start).join("").length < 2) return { rows: [], complete: true };
  let complete = true;
  const blocks = await index.readyBlocks();
  const places = blocks.flatMap((block) => block.places.map((name) => ({ name, block })));

  const from = (point: LngLat) => (proximity ? haversineDistance(point, proximity) : 0);
  // A settlement is named by its first word at least: "Frankfurt am Main" by "frankfurt main",
  // while "berliner" does not mean the "Siedlung der Berliner Baugesellschaft".
  const settlements = new Map<Word, Settlement[]>();
  if (words.length > 1) {
    const textual = words.filter(({ number }) => !number);
    const nameable = places
      .filter(
        ({ name }) =>
          reachOf(name) > 0 && textual.some(({ start }) => name.key.includes(`| ${start}`)),
      )
      .sort(
        ({ name: a }, { name: b }) =>
          reachOf(b) - reachOf(a) || from(a.coordinates) - from(b.coordinates),
      );
    for (const word of textual)
      settlements.set(
        word,
        nameable.filter(({ name }) => startsWord(name.key, word.start)),
      );
  }

  const matches = new Map<string, Match>();
  const consider = (block: IndexBlock, key: string, read: () => IndexedName) => {
    let loaded: IndexedName | undefined;
    const load = () => (loaded ??= read());
    const match = matchName(key, words, settlements, () => load().coordinates);
    if (!match) return;
    const name = load();
    const nearness = 1 / (1 + from(name.coordinates) / 10_000);
    const size = name.type === "region" ? reachOf(name) / 15_000 : 0;
    const score = match.score + nearness + size + name.fame;
    // Overlapping areas repeat a name, which must not use up the limits below. The pieces of a
    // street are told apart by their tile, which is where its house numbers are looked up.
    const { x, y } = tileAt(name.coordinates, block.nameZoom);
    const id = name.type === "street" ? `${name.key}${x}/${y}` : name.id;
    const known = matches.get(id);
    if (known && known.score >= score) known.alternatives.push(block);
    else {
      const alternatives = known ? [known.block, ...known.alternatives] : [];
      matches.set(id, { ...match, name, block, alternatives, score });
    }
  };
  const best = () => [...matches].sort(([, a], [, b]) => b.score - a.score).slice(0, MAX_MATCHES);
  for (const { name, block } of places) consider(block, name.key, () => name);

  // Words that name no settlement have to be in the name, so one of them finds every candidate.
  const required = words.filter((word) => !word.number && !settlements.get(word)?.length);
  const seeds = required.length
    ? [required.reduce((a, b) => (b.start.length > a.start.length ? b : a))]
    : words;
  const anchors = [...settlements.values()].flatMap((found) => found.slice(0, MAX_NAMED_PLACES));
  const distance = ({ center }: IndexBlock) =>
    Math.min(
      from(center),
      ...anchors.map(({ name }) => haversineDistance(name.coordinates, center)),
    );
  const parts = new Set<string>();
  const nearest = blocks
    .map((block) => ({ block, distance: distance(block) }))
    .sort((a, b) => a.distance - b.distance)
    .filter(({ block }) => parts.add(block.center.join()).size <= MAX_BLOCKS);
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
    for (const { start, key } of linesWith(
      lines,
      seeds.map((word) => word.start),
    ))
      consider(block, key, () => decodeName(lines, start));
    if (matches.size > MAX_MATCHES) {
      const kept = best();
      matches.clear();
      for (const [id, match] of kept) matches.set(id, match);
    }
  }

  const context: SuggestionScoreContext = { query, proximity: proximity ?? undefined, zoom };
  const label = ({ names }: TileName) =>
    resolveLabelName(names, locale) ??
    names[LOCAL_SCRIPT_NAME_KEY] ??
    Object.values(names)[0] ??
    "";
  /** "Mitte, Berlin", with the credits of the row and of the areas that supplied these names. */
  const describe = ({ named }: Match, coordinates: LngLat, contributors: Attribution[]) => {
    const around = surroundings(coordinates, places, named);
    return {
      sublabel: [...new Set(around.map(({ name }) => label(name)))].join(", ") || undefined,
      contributors: snapshotContributors(
        contributors,
        ...around.map(({ block }) => block.contributors),
      ),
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

  /** The map tile a name was read from, out of the first area that can be read. */
  const tileOf = async ({ name, block, alternatives }: Match) => {
    for (const each of [block, ...alternatives]) {
      signal?.throwIfAborted();
      try {
        return { ...(await index.tile(each, name.coordinates)), contributors: each.contributors };
      } catch {
        // The next area may have the tile too.
      }
    }
    complete = false;
    return undefined;
  };
  /** Whether the text has the whole name of a street and nothing beside it but numbers and towns. */
  const isInFull = ({ name }: Match) => {
    const typed = ` ${words.map(({ full }) => full).join(" ")} `;
    return (
      name.key.split("|").some((form) => form && typed.includes(`${form} `)) &&
      words.every(
        (word) =>
          word.number ||
          hasWord(name.key, word.full) ||
          settlements
            .get(word)
            ?.some(
              (place) => hasWord(place.name.key, word.full) && isAround(place, name.coordinates),
            ),
      )
    );
  };
  const addresses = found.flatMap((match) => {
    const number = match.name.type === "street" ? houseNumberOf(words, match.own) : undefined;
    return number ? [{ match, number }] : [];
  });
  for (const { match, number } of addresses.slice(0, MAX_HOUSE_TILES)) {
    const tile = await tileOf(match);
    const local = match.name.names.name ?? "";
    const house = tile?.bytes && findTileHouse(tile.bytes, tile.address, local, number);
    if (!house) continue;
    const street = label(match.name);
    const text = NUMBER_FIRST.test(local) ? `${number} ${street}` : `${street} ${number}`;
    const row: AutocompleteResult = {
      ...house,
      type: "address",
      label: text,
      address: text,
      ...describe(match, house.coordinates, tile.contributors),
      // The address is typed in full, in either order and also beside a postcode, which tiles do not have.
      ...(isInFull(match) && {
        searchMatch: { kind: "name", value: text, normalized: normalizeSearchTerm(query) },
      }),
    };
    rows.push({ row, score: suggestionScore(row, context) });
  }

  rows.sort((a, b) => b.score - a.score);
  const unique: AutocompleteResult[] = [];
  for (const { row } of rows) {
    if (unique.length === MAX_ROWS) break;
    if (!unique.some((other) => sameThing(row, other))) unique.push(row);
  }
  return { rows: unique, complete };
}
