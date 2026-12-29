/**
 * Bidirectional transit synonym expansion for geocoding queries.
 *
 * Geocoding indexes may store a station as "Aachen Hbf" or "Aachen Hauptbahnhof".
 * This module generates both variants so results are found regardless of which
 * form the user types. The canonical (fully-expanded) form is used for cache keys
 * so that both inputs share a single cache slot.
 */

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bidirectional synonym pairs: [short form, long form].
 * Word-bounded matching ensures "Bf" doesn't match inside "Busbahnhof".
 */
const SYNONYM_PAIRS: [string, string][] = [
  // German
  ["Hbf", "Hauptbahnhof"],
  ["Bf", "Bahnhof"],
  ["Hst", "Haltestelle"],
  ["Hp", "Haltepunkt"],
  ["ZOB", "Zentraler Omnibusbahnhof"],
  // English
  ["Stn", "Station"],
  ["Jct", "Junction"],
  ["Intl", "International"],
  // Dutch
  ["Cs", "Centraal"],
];

/**
 * Prefix-based synonym pairs (no trailing word boundary).
 * Handles cases like "St-Lazare" <-> "Saint-Lazare".
 */
const PREFIX_PAIRS: [string, string][] = [
  // French
  ["St-", "Saint-"],
];

interface CompiledSynonymPair {
  readonly short: string;
  readonly long: string;
  readonly shortRe: RegExp;
  readonly longRe: RegExp;
}

const COMPILED_PAIRS: readonly CompiledSynonymPair[] = [
  ...SYNONYM_PAIRS.map(([short, long]) => ({
    short,
    long,
    shortRe: new RegExp(`\\b${escapeRegex(short)}\\b`, "gi"),
    longRe: new RegExp(`\\b${escapeRegex(long)}\\b`, "gi"),
  })),
  ...PREFIX_PAIRS.map(([short, long]) => ({
    short,
    long,
    shortRe: new RegExp(`\\b${escapeRegex(short)}`, "gi"),
    longRe: new RegExp(`\\b${escapeRegex(long)}`, "gi"),
  })),
];

// Non-global (/i) fast-path regexes avoid lastIndex state and short-circuit
// queries that contain no known transit synonym in a single check.
const SHORT_PATTERN = `\\b(?:(?:${SYNONYM_PAIRS.map(([short]) => escapeRegex(short)).join("|")})\\b|${PREFIX_PAIRS.map(([short]) => escapeRegex(short)).join("|")})`;
const SYNONYM_PATTERN = `\\b(?:(?:${SYNONYM_PAIRS.flatMap(([short, long]) => [escapeRegex(short), escapeRegex(long)]).join("|")})\\b|${PREFIX_PAIRS.flatMap(([short, long]) => [escapeRegex(short), escapeRegex(long)]).join("|")})`;

const ANY_SHORT_RE = new RegExp(SHORT_PATTERN, "i");
const ALL_SHORT_G_RE = new RegExp(SHORT_PATTERN, "gi");
const ANY_SYNONYM_RE = new RegExp(SYNONYM_PATTERN, "i");
const ALL_SYNONYM_G_RE = new RegExp(SYNONYM_PATTERN, "gi");

const SHORT_TO_LONG = new Map<string, string>();
const TOKEN_TO_MATCH_BIT = new Map<string, number>();

for (let i = 0; i < COMPILED_PAIRS.length; i += 1) {
  const pair = COMPILED_PAIRS[i];
  if (!pair) continue;
  SHORT_TO_LONG.set(pair.short.toLowerCase(), pair.long);
  TOKEN_TO_MATCH_BIT.set(pair.short.toLowerCase(), 1 << (i * 2));
  TOKEN_TO_MATCH_BIT.set(pair.long.toLowerCase(), 1 << (i * 2 + 1));
}

/**
 * Returns all query variants by substituting known synonym pairs.
 * The original query is always first.
 *
 *   "Aachen Hbf"          -> ["Aachen Hbf", "Aachen Hauptbahnhof"]
 *   "Koln Hauptbahnhof"   -> ["Koln Hauptbahnhof", "Koln Hbf"]
 *   "London St-Pancras"   -> ["London St-Pancras", "London Saint-Pancras"]
 */
export function getQueryVariants(query: string): string[] {
  if (!ANY_SYNONYM_RE.test(query)) return [query];

  const matches = query.match(ALL_SYNONYM_G_RE);
  if (!matches) return [query];

  let matchMask = 0;
  for (const token of matches) {
    const bit = TOKEN_TO_MATCH_BIT.get(token.toLowerCase());
    if (bit !== undefined) matchMask |= bit;
  }

  const variants = new Set<string>([query]);

  for (let i = 0; i < COMPILED_PAIRS.length; i += 1) {
    const pair = COMPILED_PAIRS[i];
    if (!pair) continue;
    if (matchMask & (1 << (i * 2))) {
      const expanded = query.replace(pair.shortRe, pair.long);
      if (expanded !== query) variants.add(expanded);
    }
    if (matchMask & (1 << (i * 2 + 1))) {
      const contracted = query.replace(pair.longRe, pair.short);
      if (contracted !== query) variants.add(contracted);
    }
  }

  return Array.from(variants);
}

/**
 * Canonical form: always expand abbreviations to their full forms.
 * Used for cache keys so "Hbf" and "Hauptbahnhof" queries share one slot.
 */
export function expandSearchQuery(query: string): string {
  if (!ANY_SHORT_RE.test(query)) return query;
  return query.replace(ALL_SHORT_G_RE, (match) => SHORT_TO_LONG.get(match.toLowerCase()) ?? match);
}

/**
 * Fetch results for all query variants and deduplicate by id.
 * If the query has no synonym matches, makes a single fetch call.
 * An optional merger retains evidence reported only on later duplicate IDs.
 */
export async function fetchWithVariants<T extends { id: string }>(
  query: string,
  fetcher: (q: string) => Promise<T[]>,
  mergeDuplicate?: (first: T, duplicate: T) => T,
): Promise<T[]> {
  const variants = getQueryVariants(query);
  const [only] = variants;
  if (variants.length === 1 && only !== undefined) {
    return fetcher(only);
  }
  const results = await Promise.all(variants.map((v) => fetcher(v)));
  const seen = new Map<string, T>();
  for (const item of results.flat()) {
    const first = seen.get(item.id);
    if (!first) seen.set(item.id, item);
    else if (mergeDuplicate) seen.set(item.id, mergeDuplicate(first, item));
  }
  return [...seen.values()];
}
