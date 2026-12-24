import { diceSimilarity } from "@openmapx/core";
import { expandSearchQuery } from "@openmapx/provider-kit/geocoding";

/** A platform or track designation and everything after it, e.g. "Gl.27-36", "Gleis 9". */
const PLATFORM_DESIGNATION =
  /(^|[^\p{L}])(gl|gleis|gleise|bstg|bussteig|steig|platform|track|quai|voie)(?![\p{L}]).*$/u;

/**
 * The text with each closed bracketed part, "(...)" or "[...]", replaced by a
 * space. Unclosed brackets stay. One pass: once a bracket kind has no closing
 * partner left, later ones of that kind can't close either, so nothing is
 * scanned twice, unlike a pattern that retries from every opening bracket.
 */
export function withoutBracketedParts(
  text: string,
  pairs: readonly string[] = ["()", "[]"],
): string {
  const open = new Map(pairs.map((pair) => [pair[0], pair[1]]));
  const exhausted = new Set<string>();
  let out = "";
  let i = 0;
  while (i < text.length) {
    const close = open.get(text[i]);
    if (close && !exhausted.has(close)) {
      const end = text.indexOf(close, i + 1);
      if (end !== -1) {
        out += " ";
        i = end + 1;
        continue;
      }
      exhausted.add(close);
    }
    out += text[i];
    i++;
  }
  return out;
}

/**
 * Words saying only that a stop is a station, or one of which railway, as in
 * "Köln Messe/Deutz Bf" and "Slussen T-bana".
 */
const GENERIC_STATION_WORDS: ReadonlySet<string> = new Set([
  "bahnhof",
  "bhf",
  "station",
  "gare",
  "metro",
  "underground",
  "tube",
  "dlr",
  "bart",
  "bana", // Swedish "T-bana"
  "sparv", // Swedish "Spårv", a tram stop
  "stasjon",
  "letbane",
  "metroasema",
  "stazione",
  "estacion",
  "estacio",
  "estacao",
  "palyaudvar",
]);

/** Street words by their short spelling, which timetables prefer in any language. */
const STREET_WORDS: Readonly<Record<string, string>> = {
  street: "st",
  st: "st",
  avenue: "av",
  ave: "av",
  av: "av",
  road: "rd",
  rd: "rd",
  boulevard: "bd",
  blvd: "bd",
  bd: "bd",
  parkway: "pkwy",
  pkwy: "pkwy",
  square: "sq",
  sq: "sq",
  place: "pl",
  plaza: "pl",
  placa: "pl",
  plac: "pl",
  pl: "pl",
  quai: "quai",
};
/** Other words by their short spelling. */
const SHORT_SPELLINGS: Readonly<Record<string, string>> = {
  ...STREET_WORDS,
  saint: "st",
  heights: "hts",
  park: "pk",
  dworzec: "dw",
};
const ORDINAL = /^(\d+)(?:st|nd|rd|th)$/;

/** Whether a word, as {@link stopNameWords} writes it, belongs to a street's name: "Canal St", "Pl Sants". */
export function isStreetWord(word: string | undefined): boolean {
  return word !== undefined && Object.hasOwn(STREET_WORDS, word);
}

/**
 * Comparison key for a stop name, equal for the spellings sources use for one
 * stop: "Köln Hbf", "Köln, Hauptbahnhof" and "Hauptbahnhof Köln" share a key,
 * as do "Frankfurt(Main)Hbf" and "Frankfurt Hauptbahnhof". Abbreviations are
 * expanded, case, accents, punctuation and word order ignored, and
 * parenthesised qualifiers dropped, as place-to-stop linking already does.
 * Single letters are dropped too: they are mode prefixes, as in VBB's
 * "S+U Berlin Hauptbahnhof", not part of the stop's name. So are bracketed
 * and trailing platform designations ("München Hbf Gl.27-36",
 * "Berlin Hauptbahnhof [Gleis 1-8]"), which name a part of the stop, and
 * words saying only that it is a station ("Köln Messe/Deutz Bf"); "Hauptbahnhof"
 * is kept, since it tells a main station from other stops of a city.
 */
export function stopNameKey(name: string): string {
  return [...new Set(withoutStationWords(stopNameWords(name)))].sort().join(" ");
}

/** The words without those saying only that a stop is a station, unless "Stazione" is its whole name. */
export function withoutStationWords(words: string[]): string[] {
  const own = words.filter((word) => !GENERIC_STATION_WORDS.has(word));
  return own.length > 0 ? own : words;
}

/**
 * A stop name's words in order, normalised as {@link stopNameKey} compares
 * them, but keeping the words that say the stop is a station. A single digit
 * counts only as a street's number: "5 Av" is not "7 Av", while "Basarab 1" is
 * line 1's part of Basarab.
 */
export function stopNameWords(name: string): string[] {
  const text = withoutBracketedParts(expandSearchQuery(name))
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  // "Quai de la Gare" is a stop's whole name, not a platform.
  const words = splitWords(text.replace(PLATFORM_DESIGNATION, " "));
  return words.length > 0 ? words : splitWords(text);
}

function splitWords(text: string): string[] {
  const written = text.split(/[^\p{L}\p{N}]+/u);
  return written.flatMap((word, i) => {
    if (word.length < 2 && !(/\d/.test(word) && isStreetWord(written[i + 1]))) return [];
    return [SHORT_SPELLINGS[word] ?? word.replace(ORDINAL, "$1")];
  });
}

/** How specific a stop name is: "Köln Breslauer Platz/Hbf" names more than "Köln Hbf". */
export function stopNameSpecificity(key: string): number {
  return key ? key.split(" ").length : 0;
}

/**
 * The key, among the stop-name keys on a place's board, of the place's main
 * stop: the stop the place was opened for when it is on the board, else the
 * one named like the place, else the most similarly named one, with ties going
 * to the stop with more departures.
 */
export function mainStopKey(
  placeName: string,
  rowsByKey: Map<string, number>,
  openedFor?: string,
): string | undefined {
  const openedKey = openedFor ? stopNameKey(openedFor) : undefined;
  if (openedKey && rowsByKey.has(openedKey)) return openedKey;
  const placeKey = stopNameKey(placeName);
  if (rowsByKey.has(placeKey)) return placeKey;
  let best: string | undefined;
  let bestScore = -1;
  let bestRows = -1;
  for (const [key, rows] of rowsByKey) {
    const score = diceSimilarity(key, placeKey);
    if (score > bestScore || (score === bestScore && rows > bestRows)) {
      best = key;
      bestScore = score;
      bestRows = rows;
    }
  }
  return best;
}
