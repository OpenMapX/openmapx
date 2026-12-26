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
const isAround = ({ name }: Reading, point: LngLat) =>
  haversineDistance(name.coordinates, point) <= reachOf(name) * 2;
/** Whether a word of the name starts with `start`. */
const startsWord = (key: string, start: string) => key.includes(` ${start}`);
const hasWord = (key: string, word: string) =>
  key.includes(` ${word} `) || key.includes(` ${word}|`);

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

/**
 * Whether a name answers the query, and how well. Every word has to start a
 * word of the name or of a settlement around it; numbers may also be a house
 * number or a postcode, which the names do not have.
 */
function matchName(
  key: string,
  words: readonly Word[],
  settlements: ReadonlyMap<Word, readonly Reading[]>,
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

  const named: Reading[] = [];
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
  places: readonly Reading[],
  named: readonly Reading[],
): Reading[] {
  const closest = (district: boolean) => {
    const wanted = ({ name }: Reading) => DISTRICTS.has(placeKind(name)) === district;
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
  const places = blocks.flatMap((block) => block.places.map((name) => ({ name, block })));

  const from = (point: LngLat) => (proximity ? haversineDistance(point, proximity) : 0);
  // A settlement is named by its first word at least: "Frankfurt am Main" by "frankfurt main",
  // while "berliner" does not mean the "Siedlung der Berliner Baugesellschaft".
  const settlements = new Map<Word, Reading[]>();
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
    if (known && known.score >= score) known.alternatives.push({ name, block });
    else {
      const alternatives = known ? [known, ...known.alternatives] : [];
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
  const describe = ({ named }: Match, coordinates: LngLat, own: Attribution[]) => {
    const around = surroundings(coordinates, places, named);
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
    let readable = true;
    const readings = index.byPreference([match, ...match.alternatives], match.name.coordinates);
    for (const { name, block } of readings) {
      signal?.throwIfAborted();
      try {
        const { address, bytes } = await index.tile(block, name.coordinates);
        const house = bytes && findTileHouse(bytes, address, name.names.name ?? "", number);
        if (house) return { house, street: name, contributors: block.contributors };
      } catch {
        // The next area may have it too.
        readable = false;
      }
    }
    if (!readable) complete = false;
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
    const around = surroundings(position, places, [])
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
    const numberFirst = NUMBER_FIRST.test(street.names.name ?? "");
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
