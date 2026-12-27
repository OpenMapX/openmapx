import { diceSimilarity, haversineMeters } from "@openmapx/core";
import { trainNumberOf } from "@openmapx/mobility-core/scheduled-journey";
import type { TransitStop, TransportMode } from "@openmapx/mobility-core/transit";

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
 * The name under which a station lists a line. Timetables name many trains one
 * by one, so "FR 6105", "S1 59418", "EIC 1410/1 Ondraszek" and "TER17615" are
 * listed as "FR", "S1", "EIC" and "TER". Lines have at most three digits, and
 * three only without a space, as in "RB113". Undefined for a mere trip number,
 * such as "26416".
 */
export function stationLineName(shortName: string, mode: TransportMode): string | undefined {
  const name = withoutTrailingBracket(shortName.trim());
  if (mode !== "rail") return /\d{5}/.test(name) ? undefined : name || undefined;
  const [product, number] = name.split(" ", 2);
  if (trainNumberOf(`${product} ${number}`)) return product;
  const at = name.search(/ \d{3}|\d{4}/);
  return (at < 0 ? name : name.slice(0, at).trimEnd()) || undefined;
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
// Unit-sphere chord² bound with a 1 cm safety margin over MAX_DISTANCE_M so valid pairs > 300.01 m
// are rejected without trig while exact 300 m boundary decisions still use haversineMeters.
const MAX_CHORD = 2 * Math.sin((MAX_DISTANCE_M + 0.01) / (2 * 6_371_000));
const MAX_CHORD_SQ = MAX_CHORD * MAX_CHORD;
// 1 / (300 / 6_371_000 + 1e-12) ≈ 21_237; offset 32_768 keeps all cell coords in [0, 65_535]
// so packing (x, y, z) into 48 bits fits well below Number.MAX_SAFE_INTEGER (2^53 - 1).
const CELL_COORD_OFFSET = 32_768;
const CELL_COORD_STRIDE = 65_536;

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
  const count = sorted.length;

  // Pre-compute normalised names and intern unique names so identical or repeated
  // cross-station name pairs avoid redundant bigram sorting in diceSimilarity.
  const nameToId = new Map<string, number>();
  const uniqueNames: string[] = [];
  const nameIds = new Int32Array(count);
  const nameLens = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const stop = sorted[i];
    const norm = stop ? normalizeName(stop.name) : "";
    let id = nameToId.get(norm);
    if (id === undefined) {
      id = uniqueNames.length;
      nameToId.set(norm, id);
      uniqueNames.push(norm);
    }
    nameIds[i] = id;
    nameLens[i] = norm.length;
  }
  const MAX_DICE_PAIR_CACHE_ENTRIES = 16_384;
  const uniqueNameCount = uniqueNames.length;
  // Flat byte matrix (0 = unknown, 1 = false, 2 = true) avoids Map hashing in dense hubs.
  const diceMatrix =
    uniqueNameCount <= 512 ? new Uint8Array(uniqueNameCount * uniqueNameCount) : null;
  const dicePairCache = diceMatrix ? null : new Map<number, boolean>();

  // Union-Find to cluster duplicates (lower index always becomes the root)
  const parent = new Int32Array(count);
  for (let i = 0; i < count; i++) parent[i] = i;

  function find(x: number): number {
    let r = x;
    let pr = parent[r] ?? r;
    while (pr !== r) {
      r = pr;
      pr = parent[r] ?? r;
    }
    // Path compression
    let c = x;
    while (c !== r) {
      const next = parent[c] ?? r;
      parent[c] = r;
      c = next;
    }
    return r;
  }

  // On the unit sphere, any pair within 300 m differs by at most the
  // corresponding chord in each axis. A slightly wider arc-length cell
  // therefore covers every candidate in the 27 neighboring cells, including
  // across the antimeridian and at the poles. Radius matches haversineMeters.
  const cellWidth = MAX_DISTANCE_M / 6_371_000 + 1e-12;
  const invCellWidth = 1 / cellWidth;
  const cells = new Map<number, number[]>();
  const unindexed: number[] = [];
  const unitX = new Float64Array(count);
  const unitY = new Float64Array(count);
  const unitZ = new Float64Array(count);

  const checkAndUnite = (
    i: number,
    j: number,
    ra: number,
    aLat: number,
    aLng: number,
    idA: number,
    lenA: number,
    bA: number,
    rowOffset: number,
  ): number => {
    const idB = nameIds[j] ?? 0;
    let cachedState = 2; // 2 = match (true), 1 = mismatch (false), 0 = unknown
    let pairKey = -1;
    if (idA !== idB) {
      const lenB = nameLens[j] ?? 0;
      if (lenA < 2 || lenB < 2) return ra;
      const bB = lenB - 1;
      // Dice >= 0.5 requires 2 * min(bA, bB) / (bA + bB) >= 0.5 <=> max <= 3 * min.
      if (bA > 3 * bB || bB > 3 * bA) return ra;
      if (diceMatrix) {
        cachedState = diceMatrix[rowOffset + idB] ?? 0;
        if (cachedState === 1) return ra;
      } else if (dicePairCache) {
        pairKey = idA < idB ? idA * uniqueNameCount + idB : idB * uniqueNameCount + idA;
        const cached = dicePairCache.get(pairKey);
        if (cached === false) return ra;
        cachedState = cached === true ? 2 : 0;
      }
    }

    const rb = find(j);
    if (ra === rb) return ra;

    const b = sorted[j];
    if (!b) return ra;
    const dist = haversineMeters(aLat, aLng, b.lat, b.lng);
    if (dist > MAX_DISTANCE_M) return ra;

    if (cachedState === 0) {
      const nameA = uniqueNames[idA];
      const nameB = uniqueNames[idB];
      const ok =
        nameA !== undefined && nameB !== undefined && diceSimilarity(nameA, nameB) >= MIN_DICE;
      if (diceMatrix) {
        const state = ok ? 2 : 1;
        diceMatrix[rowOffset + idB] = state;
        diceMatrix[idB * uniqueNameCount + idA] = state;
      } else if (dicePairCache && dicePairCache.size < MAX_DICE_PAIR_CACHE_ENTRIES) {
        dicePairCache.set(pairKey, ok);
      }
      if (!ok) return ra;
    }

    if (ra < rb) {
      parent[rb] = ra;
      return ra;
    }
    parent[ra] = rb;
    parent[i] = rb;
    return rb;
  };

  const toRad = Math.PI / 180;
  for (let i = 0; i < count; i++) {
    const stop = sorted[i];
    if (!stop) continue;
    const { lat, lng } = stop;
    const idA = nameIds[i] ?? 0;
    const lenA = nameLens[i] ?? 0;
    const bA = lenA - 1;
    const rowOffset = idA * uniqueNameCount;
    // Stops are visited in ascending index order, so stop i has never been united yet.
    let ra = i;

    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      // Preserve legacy behavior for malformed provider coordinates, whose
      // distance may be NaN. They cannot safely be excluded by the index.
      for (let j = 0; j < i; j++) {
        if (parent[j] === ra) continue;
        ra = checkAndUnite(i, j, ra, lat, lng, idA, lenA, bA, rowOffset);
      }
      unindexed.push(i);
      continue;
    }
    const latitude = lat * toRad;
    const longitude = lng * toRad;
    const cosLat = Math.cos(latitude);
    const ux = cosLat * Math.cos(longitude);
    const uy = cosLat * Math.sin(longitude);
    const uz = Math.sin(latitude);
    unitX[i] = ux;
    unitY[i] = uy;
    unitZ[i] = uz;
    const bx = Math.floor(ux * invCellWidth) + CELL_COORD_OFFSET;
    const by = Math.floor(uy * invCellWidth) + CELL_COORD_OFFSET;
    const bz = Math.floor(uz * invCellWidth) + CELL_COORD_OFFSET;
    for (let dx = -1; dx <= 1; dx++) {
      const kx = (bx + dx) * CELL_COORD_STRIDE;
      for (let dy = -1; dy <= 1; dy++) {
        const kxy = (kx + (by + dy)) * CELL_COORD_STRIDE;
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = cells.get(kxy + bz + dz);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (j === undefined || parent[j] === ra) continue;
            const dux = ux - (unitX[j] ?? 0);
            const duy = uy - (unitY[j] ?? 0);
            const duz = uz - (unitZ[j] ?? 0);
            if (dux * dux + duy * duy + duz * duz > MAX_CHORD_SQ) continue;
            ra = checkAndUnite(i, j, ra, lat, lng, idA, lenA, bA, rowOffset);
          }
        }
      }
    }
    for (let k = 0; k < unindexed.length; k++) {
      const j = unindexed[k];
      if (j === undefined || parent[j] === ra) continue;
      ra = checkAndUnite(i, j, ra, lat, lng, idA, lenA, bA, rowOffset);
    }
    const key = (bx * CELL_COORD_STRIDE + by) * CELL_COORD_STRIDE + bz;
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }

  // Pick the best representative per cluster (lowest index = best priority
  // because we pre-sorted and always unite into the smaller root).
  const result: TransitStop[] = [];
  for (let i = 0; i < count; i++) {
    if (parent[i] === i) {
      const stop = sorted[i];
      if (stop) result.push(stop);
    }
  }
  return result;
}
