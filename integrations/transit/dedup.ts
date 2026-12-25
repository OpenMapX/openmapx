import { diceSimilarity, haversineMeters, indexAt, itemAt } from "@openmapx/core";
import type { TransitStop } from "@openmapx/mobility-core/transit";

export { diceSimilarity, haversineMeters };

// Name normalisation

const STRIP_TOKENS = new Set([
  "hbf",
  "hauptbahnhof",
  "station",
  "bahnhof",
  "gare",
  "central",
  "centraal",
  "estación",
  "estacion",
  "halte",
  "fermata",
  "arrêt",
  "arret",
  "stop",
  "terminal",
  "terminus",
  "haltepunkt",
  "hp",
  "metro",
  "u-bahn",
  "s-bahn",
]);

/** Parenthesised suffixes like "(tief)", "(S)", "(U)", "(Bus)". */
const PAREN_SUFFIX_RE = /\s*\([^)]*\)\s*/g;

/**
 * Lowercase a stop name, strip common transit suffixes / prefixes,
 * remove parenthesised tags, and collapse whitespace.
 */
export function normalizeName(name: string): string {
  let n = name.toLowerCase();

  // Strip parenthesised suffixes
  n = n.replace(PAREN_SUFFIX_RE, " ");

  // Tokenise, drop transit noise words, rejoin
  n = n
    .split(/[\s,/]+/)
    .filter((t) => t.length > 0 && !STRIP_TOKENS.has(t))
    .join(" ")
    .trim();

  return n;
}

// Route short-name normalisation

/**
 * Vehicle words that some providers write before a line, alone or after what
 * runs it: "Bus 73", "Stadtbus 69A", "X Bus 912X", "Länstrafik tunnelbana 17".
 */
const SHORT_NAME_MODE_PREFIX_RE =
  /^(?:[\p{L}-]+\s+){0,2}(?:[\p{L}-]*bus|buss|tram?|str|straßenbahn|spårvagn|letbane|u-bahn|s-bahn|metro|subway|tunnelbana|tåg|sneltrein|sprinter|ferry|fähre|färja)\s+/iu;

/**
 * A railway operator's code before a line designation: the "DB" in ÖBB's
 * "DB S11". Only known operators, so "SEV S1" (the rail replacement bus) keeps
 * its own key.
 */
const SHORT_NAME_OPERATOR_PREFIX_RE = /^(DB|ÖBB|OEBB|SBB|NS)\s+(?=\p{L}+\s?\d)/iu;
/** The Rhein-Ruhr-Express brand some sources append to RE lines: "RE1RRX", "RE 1 RRX". */
const SHORT_NAME_BRAND_SUFFIX_RE = /(?<=\d)\s*RRX$/i;

/**
 * A name without a bracket at its end, closed ("RE1 (26826)") or cut off by
 * the source ("RE 1 (RR"). Found from the last opening bracket rather than by
 * a pattern, which would backtrack over every earlier bracket.
 */
function withoutTrailingBracket(name: string): string {
  const open = name.lastIndexOf("(");
  if (open < 0) return name;
  const close = name.indexOf(")", open);
  if (close !== -1 && close !== name.trimEnd().length - 1) return name;
  return name.slice(0, open).trimEnd();
}

/**
 * Comparison key for a route short name, equal for the ways sources write one
 * line: "RE1", "RE 1", "RE1 (26826)", "RE 1 (RR" (cut off), "RE1RRX" and
 * "RE1 (RRX)" share a key, as do "DB S11 (Zug-Nr. 33192)" and "S11", and
 * "Stadtbus 73" and "73". Not for display.
 */
export function normalizeShortName(name: string): string {
  let n = withoutTrailingBracket(name.trim()); // drop "(...)" at the end, closed or cut off
  n = n.replace(SHORT_NAME_MODE_PREFIX_RE, ""); // drop "Bus ", "Tram ", ...
  n = n.replace(SHORT_NAME_OPERATOR_PREFIX_RE, ""); // drop "DB " before "S11"
  n = n.replace(SHORT_NAME_BRAND_SUFFIX_RE, ""); // drop "RRX" after "RE1"
  return n.replace(/\s+/g, "").toLowerCase();
}

// Timestamp normalisation

/**
 * Return two adjacent 2-minute bucket keys for a timestamp.
 * This eliminates boundary issues: 22:41 produces buckets [22:40, 22:42]
 * and 22:42 also produces [22:42, 22:40], so they share the 22:40 bucket
 * regardless of which side of the boundary they fall on.
 */
export function bucketTimestamps(ts: string): [string, string] {
  try {
    const ms = new Date(ts).getTime();
    // Provider timestamps for the same trip can differ by up to 90 seconds.
    const BUCKET = 120_000; // 2 minutes
    const lower = Math.floor(ms / BUCKET) * BUCKET;
    const upper = lower + BUCKET;
    // Return the bucket this timestamp falls into AND the adjacent one
    // (whichever is closer: previous or next)
    const mid = lower + BUCKET / 2;
    const neighbor = ms < mid ? lower - BUCKET : upper;
    return [new Date(lower).toISOString(), new Date(neighbor).toISOString()];
  } catch {
    return [ts, ts];
  }
}

/**
 * Normalise a headsign for dedup comparison.
 * Sorts tokens alphabetically so "Koniglicher Hof, Moers" and
 * "Moers Koniglicher Hof" produce the same key.
 */
export function normalizeHeadsign(headsign: string): string {
  return normalizeName(headsign).split(" ").sort().join(" ");
}

/** Bigram similarity at which differently written headsigns still name one destination. */
const HEADSIGN_SIMILARITY_MIN = 0.6;

/**
 * Whether two headsigns can name the same departure. Providers abbreviate and
 * reorder destinations ("Köln Hbf", "Köln Hauptbahnhof", "Hbf, Köln"), and some
 * shorten them ("Düsseldorf" for "Düsseldorf Flughafen"), but the two directions
 * of a line name different places. A missing headsign is no evidence either way.
 */
export function headsignsCompatible(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return true;
  const na = normalizeHeadsign(a);
  const nb = normalizeHeadsign(b);
  if (!na || !nb || na === nb) return true;
  const ta = new Set(na.split(" "));
  const tb = new Set(nb.split(" "));
  const [fewer, more] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if ([...fewer].every((token) => more.has(token))) return true;
  return diceSimilarity(na, nb) >= HEADSIGN_SIMILARITY_MIN;
}

/** Station words that {@link normalizeName} keeps: "S+U Gesundbrunnen Bhf", "Kall Bf". */
const STATION_TOKENS = new Set(["bf", "bhf", "s", "u", "s+u"]);

/** The words of a headsign that name a place; none for a bare "Hauptbahnhof" or "Bf". */
export function headsignPlace(headsign: string): Set<string> {
  const words = normalizeName(headsign).split(/[\s-]+/);
  return new Set(words.filter((word) => word && !STATION_TOKENS.has(word)));
}

/** Whether one headsign has all the place words of the other: "Düsseldorf Flughafen" and "Düsseldorf". */
export function headsignsNested(a: string, b: string): boolean {
  const [fewer, more] = [headsignPlace(a), headsignPlace(b)].sort((x, y) => x.size - y.size);
  return !!fewer?.size && !!more && [...fewer].every((word) => more.has(word));
}

/**
 * Whether two route short names can name the same line. Spacing differs between
 * providers ("RE 1", "RE1"), and some give only the product ("ICE" for
 * "ICE 123"), but "S1" and "S2" are different lines. A missing name is no
 * evidence either way.
 */
export function lineNamesCompatible(a: string | undefined, b: string | undefined): boolean {
  const na = normalizeShortName(a ?? "");
  const nb = normalizeShortName(b ?? "");
  if (!na || !nb || na === nb) return true;
  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
  return /^\p{L}+$/u.test(shorter) && longer.startsWith(shorter) && /\d/.test(longer);
}

/** Whether two names are different lines of one kind: "S1" and "S2", but not "ICE 5" and "ICE 901". */
export function areTwoLines(a: string, b: string): boolean {
  const [na, nb] = [normalizeShortName(a), normalizeShortName(b)];
  const kind = (name: string) => /^(\p{L}+)\d{1,2}$/u.exec(name)?.[1];
  return na !== nb && kind(na) !== undefined && kind(na) === kind(nb);
}

// Trip number detection

/**
 * Returns true if `shortName` looks like an internal trip number rather than a
 * passenger-facing line name. These should not appear in the routes list.
 *
 * Heuristics (applied after stripping parenthetical suffixes):
 *   - 5+ pure digits: "26416", "30021"
 *   - Known train-type prefix + 4+ digit suffix: "RB 10325", "RE18935"
 *     (real line names use short numbers: "RB33", "RE4", "RE18", "IC2")
 */
export function isTripNumber(shortName: string): boolean {
  // Strip parenthetical suffix and whitespace
  const n = withoutTrailingBracket(shortName.trim()).replace(/\s+/g, "");

  // 5+ pure digits
  if (/^\d{5,}$/.test(n)) return true;

  // Train-type prefix + 4+ digit number
  const m = n.match(/^(RB|RE|IC|ICE|EC|EN|IRE|MEX|TGV|THA|EIC|EX|CNL|NJ|RJ|RJX|EST)\d+$/i);
  if (m) {
    const digits = n.replace(/^[A-Za-z]+/, "");
    if (digits.length >= 4) return true;
  }

  return false;
}

// Deduplication
//
// Platforms of one logical station can sit hundreds of metres apart
// (opposite-direction bus stops or multi-entrance S/U-Bahn stations).
const MAX_DISTANCE_M = 300;
const MIN_DICE = 0.5;

/** Default priority when no resolver is provided (lower = higher priority). */
const DEFAULT_PRIORITY = 10;

/**
 * Deduplicate transit stops that refer to the same physical station.
 *
 * Two stops are considered duplicates when **both** of these hold:
 *   1. They are within 300 m (haversine).
 *   2. Their normalised names have a Dice similarity >= 0.5.
 *
 * Among duplicates the stop from the highest-priority provider is kept.
 *
 * @param stops - Stops to deduplicate
 * @param priorityResolver - Optional function that returns a numeric priority
 *   for a provider name (lower = higher priority). When omitted, all providers
 *   get equal priority and the first stop encountered wins.
 */
export function deduplicateStops(
  stops: TransitStop[],
  priorityResolver?: (provider: string) => number,
): TransitStop[] {
  if (stops.length <= 1) return stops;

  // A resolver may walk every provider, so ask once per provider, not per comparison.
  const priorities = new Map<string, number>();
  for (const { provider } of stops) {
    if (!priorities.has(provider))
      priorities.set(provider, priorityResolver?.(provider) ?? DEFAULT_PRIORITY);
  }
  const priorityOf = (stop: TransitStop) => priorities.get(stop.provider) ?? DEFAULT_PRIORITY;

  // Sort by provider priority (best first) so the cluster representative
  // is always the highest-priority stop.
  const sorted = [...stops].sort((a, b) => priorityOf(a) - priorityOf(b));

  // Pre-compute normalised names
  const named = sorted.map((stop) => ({ stop, name: normalizeName(stop.name) }));

  // Union-Find to cluster duplicates
  const parent = sorted.map((_, i) => i);

  function find(x: number): number {
    let r = x;
    while (indexAt(parent, r) !== r) r = indexAt(parent, r);
    // Path compression
    let c = x;
    while (c !== r) {
      const next = indexAt(parent, c);
      parent[c] = r;
      c = next;
    }
    return r;
  }

  function unite(a: number, b: number): void {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    // Always make the lower index the root to preserve priority ordering
    // (array is pre-sorted by provider priority, so lower index = higher priority)
    if (ra < rb) {
      parent[rb] = ra;
    } else {
      parent[ra] = rb;
    }
  }

  // On the unit sphere, any pair within 300 m differs by at most the
  // corresponding chord in each axis. A slightly wider arc-length cell
  // therefore covers every candidate in the 27 neighboring cells, including
  // across the antimeridian and at the poles. Radius matches haversineMeters.
  const cellWidth = MAX_DISTANCE_M / 6_371_000 + 1e-12;
  const cells = new Map<string, number[]>();
  const unindexed: number[] = [];
  const compare = (i: number, j: number) => {
    const a = itemAt(named, i, "named stop");
    const b = itemAt(named, j, "named stop");
    const dist = haversineMeters(a.stop.lat, a.stop.lng, b.stop.lat, b.stop.lng);
    if (dist > MAX_DISTANCE_M) return;
    if (diceSimilarity(a.name, b.name) >= MIN_DICE) unite(i, j);
  };
  for (const [i, { lat, lng }] of sorted.entries()) {
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      // Preserve legacy behavior for malformed provider coordinates, whose
      // distance may be NaN. They cannot safely be excluded by the index.
      for (let j = 0; j < i; j++) compare(i, j);
      unindexed.push(i);
      continue;
    }
    const latitude = (lat * Math.PI) / 180;
    const longitude = (lng * Math.PI) / 180;
    const cosLat = Math.cos(latitude);
    const x = Math.floor((cosLat * Math.cos(longitude)) / cellWidth);
    const y = Math.floor((cosLat * Math.sin(longitude)) / cellWidth);
    const z = Math.floor(Math.sin(latitude) / cellWidth);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (const j of cells.get(`${x + dx},${y + dy},${z + dz}`) ?? []) compare(i, j);
        }
      }
    }
    for (const j of unindexed) compare(i, j);
    const key = `${x},${y},${z}`;
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }

  // Pick the best representative per cluster (lowest index = best priority
  // because we pre-sorted).
  const bestByRoot = new Map<number, number>();
  for (let i = 0; i < sorted.length; i++) {
    const root = find(i);
    if (!bestByRoot.has(root)) {
      bestByRoot.set(root, i);
    }
  }

  const keepIndices = new Set(bestByRoot.values());
  return sorted.filter((_, i) => keepIndices.has(i));
}
