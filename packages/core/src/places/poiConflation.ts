import { haversineMeters, nameSimilarity, normalizeName } from "../utils/geo-server";

export interface ConflationPoint {
  id: string;
  name: string;
  lat: number;
  lng: number;
  category?: string;
  /**
   * `postcode|street|housenumber` address key (see geo-server osmAddressKey /
   * overtureAddressKey). When both sides have one, it's a strong same-location
   * signal: equal keys corroborate a match (name-independent), different keys
   * reject it. Absent → fall back to name matching.
   */
  addressKey?: string;
  /** Wikidata/brand-wikidata id; equal ids within the window short-circuit to a match. */
  wikidata?: string;
  /**
   * Canonicalized phone numbers (digits, country/trunk prefix folded — see
   * geo-server parsePhones). The most specific business-identity signal: when
   * both sides have at least one number, INTERSECTING sets confirm the match and
   * fully DISJOINT sets reject it (different numbers → different businesses, even
   * at the same address or under the same brand). Sets (not a single value) so a
   * stale/secondary number on one side never forces a false split. Empty/absent
   * → fall back to weaker signals.
   */
  phones?: string[];
  /**
   * Website host (no scheme/`www.`, lowercased — see geo-server websiteDomain).
   * A brand/site-level corroboration: an equal domain within the window confirms
   * a match. Weaker than phone (chains share one domain across branches; social /
   * booking platforms host thousands of unrelated businesses — see
   * GENERIC_WEBSITE_HOSTS), so it only confirms, never rejects.
   */
  website?: string;
}

export interface ConflationThresholds {
  alwaysMergeM: number;
  softWindowM: number;
  nameDiceFloor: number;
}

export interface ConflationResult {
  matched: Array<{ a: ConflationPoint; b: ConflationPoint; score: ConflationPairScore }>;
  unmatchedA: ConflationPoint[];
  unmatchedB: ConflationPoint[];
}

export type ConflationMethod =
  | "wikidata"
  | "phone"
  | "address-name"
  | "address-category"
  | "website"
  | "spatial-name"
  | "embedding";

/** Auditable evidence and identity confidence for one accepted candidate edge. */
export interface ConflationPairScore {
  matchConfidence: number;
  method: ConflationMethod;
  distanceM: number;
  nameSimilarity: number;
  categoryCompatible: boolean;
  evidence: string[];
}

export interface ScoredConflationPair {
  a: ConflationPoint;
  b: ConflationPoint;
  score: ConflationPairScore;
}

/** Defaults calibrated against the committed human-reviewed quality corpus. */
export const DEFAULT_CONFLATION_THRESHOLDS: ConflationThresholds = {
  alwaysMergeM: 25,
  softWindowM: 120,
  nameDiceFloor: 0.8,
};

const EARTH_RADIUS_M = 6_371_000;
const TO_RADIANS = Math.PI / 180;
const DEG_PER_RAD = 180 / Math.PI;
const BUCKET_DEG = 0.002;
const METERS_PER_DEG_LAT = 111_320;
const MIN_LAT_COS = 0.01;
const GRID_OFFSET = 10_000_000;
const GRID_STRIDE = 20_000_000;
const MAX_GRID_COORD = 9_000_000;
const SAFE_GRID_MAX_LAT = 85;
const SAFE_GRID_MAX_LNG = 179;
const MAX_GRID_RANGE = 64;
const MAX_PRE_REJECT_DIST_M = 1_000_000;
// Strict lower bound of sin(10 deg)^2 = 0.0301536896...
const SIN_10_DEG_SQ = 0.03015;
// For |dLng| <= 20 deg, sin(dLng / 2) >= 0.99 * (dLng / 2) in radians.
const APPROX_SIN_HALF_FACTOR = 0.99 * (Math.PI / 360);

const EMPTY_TOKENS: readonly string[] = [];
const EMPTY_BIGRAMS = new Uint32Array(0);

function isSafeGridCoord(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= SAFE_GRID_MAX_LAT &&
    Math.abs(lng) <= SAFE_GRID_MAX_LNG
  );
}

function lngNeighborRange(lat: number, maxDistM: number, lngCellDeg: number): number {
  const cosLat = Math.max(Math.cos(lat * TO_RADIANS), MIN_LAT_COS);
  const maxLngDiffDeg = maxDistM / (METERS_PER_DEG_LAT * cosLat);
  return Math.ceil(maxLngDiffDeg / lngCellDeg + 1e-9);
}

function fastNormalizeName(name: string): string {
  const len = name.length;
  if (len === 0) return "";
  let alreadyNormalized = true;
  let prevSpace = true;
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if (c >= 128) return normalizeName(name);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      prevSpace = false;
    } else if (c === 32 && !prevSpace && i + 1 < len) {
      prevSpace = true;
    } else {
      alreadyNormalized = false;
    }
  }
  if (alreadyNormalized) return name;

  const codes: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      if (pendingSpace) {
        codes.push(32);
        pendingSpace = false;
      }
      codes.push(c);
    } else if (c >= 65 && c <= 90) {
      if (pendingSpace) {
        codes.push(32);
        pendingSpace = false;
      }
      codes.push(c + 32);
    } else if (codes.length > 0) {
      pendingSpace = true;
    }
  }
  if (codes.length === 0) return "";
  if (codes.length <= 1024) {
    return String.fromCharCode(...codes);
  }
  let out = "";
  for (let i = 0; i < codes.length; i += 1024) {
    out += String.fromCharCode(...codes.slice(i, i + 1024));
  }
  return out;
}

/** Precomputed coordinate trigonometry and lazily cached normalized name features. */
export interface PreparedConflationPoint {
  readonly point: ConflationPoint;
  readonly cosLat: number;
  _norm: string | undefined;
  _bigrams: Uint32Array | undefined;
  _tokens: readonly string[] | undefined;
}

/** Prepares a point for repeated distance and name-similarity scoring. */
export function prepareConflationPoint(point: ConflationPoint): PreparedConflationPoint {
  return {
    point,
    cosLat: Math.cos(point.lat * TO_RADIANS),
    _norm: undefined,
    _bigrams: undefined,
    _tokens: undefined,
  };
}

function getNorm(prepared: PreparedConflationPoint): string {
  let norm = prepared._norm;
  if (norm === undefined) {
    norm = fastNormalizeName(prepared.point.name);
    prepared._norm = norm;
  }
  return norm;
}

function getTokens(prepared: PreparedConflationPoint, norm: string): readonly string[] {
  let tokens = prepared._tokens;
  if (tokens !== undefined) return tokens;
  if (norm.length === 0) {
    tokens = EMPTY_TOKENS;
  } else if (norm.indexOf(" ") === -1) {
    tokens = [norm];
  } else {
    const parts = norm.split(" ");
    if (parts.length === 2) {
      const p0 = parts[0] ?? "";
      const p1 = parts[1] ?? "";
      tokens = p0 === p1 ? [p0] : p0 < p1 ? [p0, p1] : [p1, p0];
    } else {
      parts.sort();
      let write = 1;
      for (let i = 1; i < parts.length; i++) {
        if (parts[i] !== parts[write - 1]) {
          parts[write++] = parts[i] ?? "";
        }
      }
      parts.length = write;
      tokens = parts;
    }
  }
  prepared._tokens = tokens;
  return tokens;
}

function getBigrams(prepared: PreparedConflationPoint, norm: string): Uint32Array {
  let bigrams = prepared._bigrams;
  if (bigrams !== undefined) return bigrams;
  const count = norm.length - 1;
  if (count <= 0) {
    bigrams = EMPTY_BIGRAMS;
  } else {
    bigrams = new Uint32Array(count);
    let prev = norm.charCodeAt(0);
    for (let i = 0; i < count; i++) {
      const next = norm.charCodeAt(i + 1);
      bigrams[i] = (prev << 16) | next;
      prev = next;
    }
    if (count <= 32) {
      for (let i = 1; i < count; i++) {
        const key = bigrams[i] ?? 0;
        let j = i - 1;
        while (j >= 0 && (bigrams[j] ?? 0) > key) {
          bigrams[j + 1] = bigrams[j] ?? 0;
          j--;
        }
        bigrams[j + 1] = key;
      }
    } else {
      bigrams.sort();
    }
  }
  prepared._bigrams = bigrams;
  return bigrams;
}

/**
 * Name similarity on prepared points.
 *
 * When `minFloor <= 0`, or when the true similarity is `>= minFloor`, the result
 * is bit-for-bit identical to `nameSimilarity(a.point.name, b.point.name)`.
 * When `minFloor > 0` and the true similarity is strictly below `minFloor`,
 * exact upper-bound pruning may return a value `< minFloor` early.
 */
export function preparedNameSimilarity(
  a: PreparedConflationPoint,
  b: PreparedConflationPoint,
  minFloor = 0,
): number {
  const na = getNorm(a);
  const nb = getNorm(b);
  if (na.length === 0 || nb.length === 0) return 0;
  if (na === nb) return 1;

  const ta = getTokens(a, na);
  const tb = getTokens(b, nb);
  const lenA = ta.length;
  const lenB = tb.length;
  let tok = 0;
  if (lenA === 1 && lenB === 1) {
    // na !== nb and each name has one token, so the two tokens cannot match.
    tok = 0;
  } else if (lenA === 1) {
    const needle = ta[0] ?? "";
    for (let j = 0; j < lenB; j++) {
      if (tb[j] === needle) {
        tok = 2 / (1 + lenB);
        break;
      }
    }
  } else if (lenB === 1) {
    const needle = tb[0] ?? "";
    for (let i = 0; i < lenA; i++) {
      if (ta[i] === needle) {
        tok = 2 / (lenA + 1);
        break;
      }
    }
  } else {
    let i = 0;
    let j = 0;
    let inter = 0;
    while (i < lenA && j < lenB) {
      const x = ta[i] ?? "";
      const y = tb[j] ?? "";
      if (x === y) {
        inter++;
        i++;
        j++;
      } else if (x < y) {
        i++;
      } else {
        j++;
      }
    }
    tok = (2 * inter) / (lenA + lenB);
  }

  const nA = na.length - 1;
  const nB = nb.length - 1;
  if (nA <= 0 || nB <= 0) return tok;
  const denom = nA + nB;

  let neededInter: number;
  if (tok >= minFloor) {
    // Must strictly exceed `tok` to change Math.max(dice, tok).
    neededInter = Math.floor((tok * denom) / 2) + 1;
    while (neededInter > 0 && (2 * (neededInter - 1)) / denom > tok) neededInter--;
    while ((2 * neededInter) / denom <= tok) neededInter++;
  } else {
    // Must reach at least `minFloor` to survive caller rejection.
    neededInter = Math.ceil((minFloor * denom) / 2);
    while (neededInter > 0 && (2 * (neededInter - 1)) / denom >= minFloor) neededInter--;
    while ((2 * neededInter) / denom < minFloor) neededInter++;
  }

  const maxMissA = nA - neededInter;
  const maxMissB = nB - neededInter;
  if (maxMissA < 0 || maxMissB < 0) return tok;

  const bgA = getBigrams(a, na);
  const bgB = getBigrams(b, nb);
  let i = 0;
  let j = 0;
  let inter = 0;
  let missA = 0;
  let missB = 0;
  while (i < nA && j < nB) {
    const x = bgA[i] ?? 0;
    const y = bgB[j] ?? 0;
    if (x === y) {
      inter++;
      i++;
      j++;
    } else if (x < y) {
      if (++missA > maxMissA) return tok;
      i++;
    } else {
      if (++missB > maxMissB) return tok;
      j++;
    }
  }
  const dice = (2 * inter) / denom;
  return Math.max(dice, tok);
}

/**
 * Fast exact haversine distance when `distance <= maxDistM`, or `null` when
 * outside `maxDistM`, for safe-range coordinates (`|lat| <= 85`, `|lng| <= 179`)
 * with caller-precomputed bounds (`maxLatDeg`, `maxLngDeg`, `arcRejectLimit`).
 */
export function preparedDistanceWithinSafeBox(
  pa: PreparedConflationPoint,
  pb: PreparedConflationPoint,
  maxDistM: number,
  maxLatDeg: number,
  maxLngDeg: number,
  arcRejectLimit: number,
): number | null {
  const aLat = pa.point.lat;
  const bLat = pb.point.lat;
  const dLatDeg = bLat - aLat;
  if (dLatDeg > maxLatDeg || dLatDeg < -maxLatDeg) return null;
  const aLng = pa.point.lng;
  const bLng = pb.point.lng;
  const dLngDeg = bLng - aLng;
  if (dLngDeg > maxLngDeg || dLngDeg < -maxLngDeg) return null;

  const sinLat = Math.sin((dLatDeg * TO_RADIANS) / 2);
  const sinLng = Math.sin((dLngDeg * TO_RADIANS) / 2);
  const arc = sinLat * sinLat + pa.cosLat * pb.cosLat * (sinLng * sinLng);
  if (arc > arcRejectLimit) return null;
  const d = 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(arc));
  return d > maxDistM ? null : d;
}

/**
 * Exact haversine distance when `distance <= maxDistM`, or `null` when strictly
 * outside `maxDistM`, using precomputed `cosLat` and bounding-box pre-rejection.
 */
export function preparedDistanceWithin(
  pa: PreparedConflationPoint,
  pb: PreparedConflationPoint,
  maxDistM: number,
  maxLatDeg?: number,
  maxArc?: number,
): number | null {
  const aLat = pa.point.lat;
  const aLng = pa.point.lng;
  const bLat = pb.point.lat;
  const bLng = pb.point.lng;

  if (
    maxDistM >= 0 &&
    maxDistM < MAX_PRE_REJECT_DIST_M &&
    Math.abs(aLat) <= 90 &&
    Math.abs(bLat) <= 90 &&
    Math.abs(aLng) <= 180 &&
    Math.abs(bLng) <= 180
  ) {
    const latLimit = maxLatDeg ?? (maxDistM / EARTH_RADIUS_M) * DEG_PER_RAD + 1e-9;
    if (Math.abs(bLat - aLat) > latLimit) return null;

    const arcLimit = maxArc ?? Math.sin(maxDistM / (2 * EARTH_RADIUS_M)) ** 2;
    const arcRejectLimit = arcLimit * (1 + 1e-12) + 1e-18;
    const cosProd = pa.cosLat * pb.cosLat;
    let dLngAbs = Math.abs(bLng - aLng);
    if (dLngAbs > 180) dLngAbs = 360 - dLngAbs;
    if (dLngAbs <= 20) {
      const approxSin = dLngAbs * APPROX_SIN_HALF_FACTOR;
      if (cosProd * (approxSin * approxSin) > arcRejectLimit) return null;
    } else if (cosProd * SIN_10_DEG_SQ > arcRejectLimit) {
      return null;
    }

    const dLat = (bLat - aLat) * TO_RADIANS;
    const dLng = (bLng - aLng) * TO_RADIANS;
    const sinLat = Math.sin(dLat / 2);
    const sinLng = Math.sin(dLng / 2);
    const arc = sinLat * sinLat + cosProd * (sinLng * sinLng);
    if (arc > arcRejectLimit) return null;
    const d = 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(arc));
    return d > maxDistM ? null : d;
  }

  const d = haversineMeters(aLat, aLng, bLat, bLng);
  return d > maxDistM ? null : d;
}

function categoryCompatible(a: ConflationPoint, b: ConflationPoint): boolean {
  if (a.category === undefined || b.category === undefined) return true;
  return a.category === b.category;
}

// Relaxed name floor inside the always-merge band. Proximity is strong
// corroborating evidence, so the floor is lower than the soft-window floor — but
// it is NOT zero: in dense areas two clearly-different businesses sit within a
// few metres (adjacent shops, mall units, stacked POIs), and distance alone must
// never force a merge. A bare-distance auto-merge produced ~75% false links on
// real city-scale data.
const CLOSE_BAND_NAME_FLOOR = 0.5;
// Name floor for confirming a same-address pair when a name signal is available.
const ADDRESS_MATCH_NAME_FLOOR = 0.5;

// Categories where two distinct POIs almost never share one street address. For
// these, a shared address + equal category confirms the match even without a
// name signal. Excluded "plural" categories (restaurants, cafes, bars, gyms, …)
// routinely co-locate (food courts, multi-tenant buildings), so they still need
// a name match — a shared address + "both are restaurants" is NOT enough.
// Non-identifying website hosts: social, link-in-bio, map and food-ordering
// platforms list thousands of unrelated businesses, so a shared one of these is
// NOT evidence of the same business. The website-confirm branch skips them.
const GENERIC_WEBSITE_HOSTS = new Set([
  "facebook.com",
  "m.facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "tiktok.com",
  "linktr.ee",
  "linktree.com",
  "google.com",
  "business.google.com",
  "maps.google.com",
  "goo.gl",
  "wa.me",
  "t.me",
  "yelp.com",
  "tripadvisor.com",
  "lieferando.de",
  "wolt.com",
  "ubereats.com",
]);

const SINGULAR_PER_ADDRESS = new Set([
  "supermarkets",
  "pharmacies",
  "banks",
  "atms",
  "fuel",
  "hospitals",
  "post_offices",
  "fire_stations",
  "police",
  "ambulance_stations",
  "libraries",
  "schools",
  "kindergartens",
  "hotels",
  "transit",
  "cinemas",
  "ev_charging",
]);

function clampConfidence(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function buildPairScore(
  method: ConflationMethod,
  matchConfidence: number,
  distanceM: number,
  names: number,
  categoriesMatch: boolean,
  evidence: string[],
): ConflationPairScore {
  return {
    method,
    matchConfidence: clampConfidence(matchConfidence),
    distanceM,
    nameSimilarity: names,
    categoryCompatible: categoriesMatch,
    evidence,
  };
}

function scoreAfterDistance(
  a: ConflationPoint,
  b: ConflationPoint,
  t: ConflationThresholds,
  d: number,
  computeNames: (minFloor: number) => number,
): ConflationPairScore | null {
  const categoriesMatch = categoryCompatible(a, b);

  // Same specific entity / same brand outlet within the window → same place. An
  // explicit wikidata identity link is honoured over a phone discrepancy (which
  // is often stale or a secondary number).
  if (a.wikidata && b.wikidata && a.wikidata === b.wikidata) {
    const names = computeNames(0);
    return buildPairScore("wikidata", 1, d, names, categoriesMatch, [
      `wikidata:${a.wikidata}`,
      "within-soft-window",
    ]);
  }

  // Phone is the most specific business-identity signal. Sets INTERSECT → same
  // business (confirm); both non-empty yet DISJOINT → different numbers, so
  // different businesses (reject) even when name, address or brand coincide
  // (distinct co-located shops, two branches of one chain in-window). The
  // confirm is category-gated so a shared switchboard — a hotel's reception
  // number listed on its restaurant and bar — does not merge those distinct
  // units; an incompatible category falls through to address/name instead.
  const aPhones = a.phones;
  const bPhones = b.phones;
  if (aPhones !== undefined && aPhones.length > 0 && bPhones !== undefined && bPhones.length > 0) {
    let phonesShare = false;
    for (let i = 0; i < aPhones.length; i++) {
      const p = aPhones[i];
      if (p !== undefined && bPhones.includes(p)) {
        phonesShare = true;
        break;
      }
    }
    if (!phonesShare) return null;
    if (categoriesMatch) {
      const names = computeNames(0);
      return buildPairScore("phone", 0.99, d, names, categoriesMatch, [
        "shared-phone",
        "compatible-category",
      ]);
    }
  }

  // Address corroboration. A shared address is a strong location signal but does
  // NOT confirm the business: OSM and Overture map different POIs at the same
  // building, so a matching address alone links different businesses. Treat it as
  // necessary-not-sufficient — a CONTRADICTING address rejects even a strong name
  // match; a matching address confirms only with a name signal, or an equal
  // category that is singular-per-address.
  if (a.addressKey && b.addressKey) {
    if (a.addressKey !== b.addressKey) return null;
    const singularCategory =
      a.category !== undefined && a.category === b.category && SINGULAR_PER_ADDRESS.has(a.category)
        ? a.category
        : undefined;
    const names = computeNames(singularCategory ? 0 : ADDRESS_MATCH_NAME_FLOOR);
    if (names >= ADDRESS_MATCH_NAME_FLOOR) {
      return buildPairScore("address-name", 0.94 + 0.05 * names, d, names, categoriesMatch, [
        "same-address",
        "name-corroboration",
      ]);
    }
    if (singularCategory) {
      return buildPairScore("address-category", 0.94, d, names, categoriesMatch, [
        "same-address",
        `singular-category:${singularCategory}`,
      ]);
    }
    return null;
  }

  // Website-host corroboration. Checked AFTER the address gate so a shared host
  // can never override an address contradiction, category-gated, and skipped for
  // non-identifying shared hosts (social/booking/link-in-bio platforms list
  // thousands of unrelated businesses).
  if (
    a.website &&
    b.website &&
    a.website === b.website &&
    !GENERIC_WEBSITE_HOSTS.has(a.website) &&
    categoriesMatch
  ) {
    const names = computeNames(0);
    return buildPairScore("website", 0.92 + 0.05 * names, d, names, categoriesMatch, [
      `shared-website:${a.website}`,
      "compatible-category",
    ]);
  }

  // Name fallback (no usable address on at least one side).
  if (d > t.alwaysMergeM && !categoriesMatch) return null;
  const floor = d <= t.alwaysMergeM ? CLOSE_BAND_NAME_FLOOR : t.nameDiceFloor;
  const names = computeNames(floor);
  if (names < floor) return null;
  const normalizedName = (names - floor) / Math.max(1 - floor, Number.EPSILON);
  const proximity = 1 - d / t.softWindowM;
  return buildPairScore(
    "spatial-name",
    0.72 + 0.2 * normalizedName + 0.08 * proximity,
    d,
    names,
    categoriesMatch,
    [
      d <= t.alwaysMergeM ? "close-band" : "soft-window",
      "name-match",
      ...(categoriesMatch ? ["compatible-category"] : []),
    ],
  );
}

/** Returns an explainable identity score, or null when the pair is rejected. */
export function scoreConflationPair(
  a: ConflationPoint,
  b: ConflationPoint,
  t: ConflationThresholds,
): ConflationPairScore | null {
  if (
    t.softWindowM >= 0 &&
    t.softWindowM < MAX_PRE_REJECT_DIST_M &&
    Math.abs(a.lat) <= 90 &&
    Math.abs(b.lat) <= 90
  ) {
    const maxLatDeg = (t.softWindowM / EARTH_RADIUS_M) * DEG_PER_RAD + 1e-9;
    if (Math.abs(b.lat - a.lat) > maxLatDeg) return null;
  }
  const d = haversineMeters(a.lat, a.lng, b.lat, b.lng);
  if (d > t.softWindowM) return null;
  return scoreAfterDistance(a, b, t, d, () => nameSimilarity(a.name, b.name));
}

function scorePreparedAfterDistance(
  pa: PreparedConflationPoint,
  pb: PreparedConflationPoint,
  t: ConflationThresholds,
  d: number,
): ConflationPairScore | null {
  const a = pa.point;
  const b = pb.point;
  const categoriesMatch = categoryCompatible(a, b);

  if (a.wikidata && b.wikidata && a.wikidata === b.wikidata) {
    const names = preparedNameSimilarity(pa, pb, 0);
    return buildPairScore("wikidata", 1, d, names, categoriesMatch, [
      `wikidata:${a.wikidata}`,
      "within-soft-window",
    ]);
  }

  const aPhones = a.phones;
  const bPhones = b.phones;
  if (aPhones !== undefined && aPhones.length > 0 && bPhones !== undefined && bPhones.length > 0) {
    let phonesShare = false;
    for (let i = 0; i < aPhones.length; i++) {
      const p = aPhones[i];
      if (p !== undefined && bPhones.includes(p)) {
        phonesShare = true;
        break;
      }
    }
    if (!phonesShare) return null;
    if (categoriesMatch) {
      const names = preparedNameSimilarity(pa, pb, 0);
      return buildPairScore("phone", 0.99, d, names, categoriesMatch, [
        "shared-phone",
        "compatible-category",
      ]);
    }
  }

  if (a.addressKey && b.addressKey) {
    if (a.addressKey !== b.addressKey) return null;
    const singularCategory =
      a.category !== undefined && a.category === b.category && SINGULAR_PER_ADDRESS.has(a.category)
        ? a.category
        : undefined;
    const names = preparedNameSimilarity(pa, pb, singularCategory ? 0 : ADDRESS_MATCH_NAME_FLOOR);
    if (names >= ADDRESS_MATCH_NAME_FLOOR) {
      return buildPairScore("address-name", 0.94 + 0.05 * names, d, names, categoriesMatch, [
        "same-address",
        "name-corroboration",
      ]);
    }
    if (singularCategory) {
      return buildPairScore("address-category", 0.94, d, names, categoriesMatch, [
        "same-address",
        `singular-category:${singularCategory}`,
      ]);
    }
    return null;
  }

  if (
    a.website &&
    b.website &&
    a.website === b.website &&
    !GENERIC_WEBSITE_HOSTS.has(a.website) &&
    categoriesMatch
  ) {
    const names = preparedNameSimilarity(pa, pb, 0);
    return buildPairScore("website", 0.92 + 0.05 * names, d, names, categoriesMatch, [
      `shared-website:${a.website}`,
      "compatible-category",
    ]);
  }

  if (d > t.alwaysMergeM && !categoriesMatch) return null;
  const floor = d <= t.alwaysMergeM ? CLOSE_BAND_NAME_FLOOR : t.nameDiceFloor;
  const names = preparedNameSimilarity(pa, pb, floor);
  if (names < floor) return null;
  const normalizedName = (names - floor) / Math.max(1 - floor, Number.EPSILON);
  const proximity = 1 - d / t.softWindowM;
  return buildPairScore(
    "spatial-name",
    0.72 + 0.2 * normalizedName + 0.08 * proximity,
    d,
    names,
    categoriesMatch,
    [
      d <= t.alwaysMergeM ? "close-band" : "soft-window",
      "name-match",
      ...(categoriesMatch ? ["compatible-category"] : []),
    ],
  );
}

/**
 * Scores a pair of prepared points, reusing cached trigonometry, normalized
 * names, tokens, and bigrams. Pass `precomputedDistanceM` when the caller
 * already computed `haversineMeters(pa.point.lat, pa.point.lng, pb.point.lat, pb.point.lng)`.
 */
export function scorePreparedConflationPair(
  pa: PreparedConflationPoint,
  pb: PreparedConflationPoint,
  t: ConflationThresholds,
  precomputedDistanceM?: number,
): ConflationPairScore | null {
  let d: number;
  if (precomputedDistanceM !== undefined) {
    if (precomputedDistanceM > t.softWindowM) return null;
    d = precomputedDistanceM;
  } else {
    const dist = preparedDistanceWithin(pa, pb, t.softWindowM);
    if (dist === null) return null;
    d = dist;
  }
  return scorePreparedAfterDistance(pa, pb, t, d);
}

interface SparseAdjEdge {
  to: number;
  cost: number;
  edge: ScoredConflationPair;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * How good a pair is: its confidence, less a billionth per metre, so that the
 * nearer of equally confident candidates wins. A pair is at most `softWindowM`
 * apart, 120 m by default, so distance can outweigh a difference in confidence
 * of up to 1.2e-7 per pair. Differences that small are noise.
 */
function pairWeight({ score }: ScoredConflationPair): number {
  return score.matchConfidence - score.distanceM * 1e-9;
}

function solveComponent(edges: readonly ScoredConflationPair[]): ScoredConflationPair[] {
  if (edges.length === 0) return [];
  if (edges.length === 1) {
    const only = edges[0];
    return only ? [only] : [];
  }

  const aIdSet = new Set<string>();
  const bIdSet = new Set<string>();
  for (const edge of edges) {
    aIdSet.add(edge.a.id);
    bIdSet.add(edge.b.id);
  }
  const aIds = [...aIdSet].sort();
  const bIds = [...bIdSet].sort();
  const nA = aIds.length;
  const nB = bIds.length;

  // Fast path for star components (1-to-N or N-to-1): pick the single best
  // edge, breaking ties deterministically by (a.id, b.id).
  if (nA === 1 || nB === 1) {
    let best = edges[0];
    for (let index = 1; index < edges.length; index++) {
      const candidate = edges[index];
      if (!candidate || !best) continue;
      if (
        pairWeight(candidate) > pairWeight(best) ||
        (pairWeight(candidate) === pairWeight(best) &&
          (compareCodeUnits(candidate.a.id, best.a.id) ||
            compareCodeUnits(candidate.b.id, best.b.id)) < 0)
      ) {
        best = candidate;
      }
    }
    return best ? [best] : [];
  }

  const aIndex = new Map<string, number>();
  for (let i = 0; i < nA; i++) {
    const id = aIds[i];
    if (id !== undefined) aIndex.set(id, i);
  }
  const bIndex = new Map<string, number>();
  for (let j = 0; j < nB; j++) {
    const id = bIds[j];
    if (id !== undefined) bIndex.set(id, j);
  }

  // Always iterate over the smaller bipartition side so work scales with
  // min(nA, nB) even on heavily asymmetric components.
  const swapped = nA > nB;
  const leftCount = swapped ? nB : nA;
  const rightCount = swapped ? nA : nB;

  const deduped = new Map<number, ScoredConflationPair>();
  let maxConfidence = 1;
  for (const edge of edges) {
    const ai = aIndex.get(edge.a.id);
    const bi = bIndex.get(edge.b.id);
    if (ai === undefined || bi === undefined) continue;
    const left = swapped ? bi : ai;
    const right = swapped ? ai : bi;
    const key = left * rightCount + right;
    const existing = deduped.get(key);
    if (!existing || pairWeight(edge) > pairWeight(existing)) {
      deduped.set(key, edge);
      if (edge.score.matchConfidence > maxConfidence) {
        maxConfidence = edge.score.matchConfidence;
      }
    }
  }

  const adj: SparseAdjEdge[][] = Array.from({ length: leftCount }, () => []);
  for (const [key, edge] of deduped) {
    const left = Math.floor(key / rightCount);
    const right = key - left * rightCount;
    adj[left]?.push({
      to: right,
      cost: maxConfidence - pairWeight(edge),
      edge,
    });
  }
  for (const neighbors of adj) {
    neighbors.sort((x, y) => x.to - y.to);
  }

  // Exact sparse Successive Shortest Path (Dijkstra with Johnson potentials):
  // - Case 1: an unmatched right vertex is reachable -> augment along the
  //   shortest reduced-cost path, strictly increasing cardinality by +1 with
  //   minimum cost increase.
  // - Case 2: no unmatched right vertex is reachable -> cardinality cannot grow
  //   from this vertex; compare swapping in startL and unmatching any reached
  //   matched left vertex l via exact telescoped cost delta distL[l] + piL[l].
  // Because no cardinality-bonus constant enters the potentials, all arithmetic
  // stays at O(1) scale with full Float64 precision.
  const piL = new Float64Array(leftCount);
  const piR = new Float64Array(rightCount);
  const matchL = new Int32Array(leftCount).fill(-1);
  const matchR = new Int32Array(rightCount).fill(-1);
  const distL = new Float64Array(leftCount);
  const distR = new Float64Array(rightCount);
  const prevL = new Int32Array(rightCount);
  const prevR = new Int32Array(rightCount);
  const distStamp = new Int32Array(rightCount);
  const seenStamp = new Int32Array(rightCount);

  const heapD: number[] = [];
  const heapR: number[] = [];
  let heapLen = 0;

  const heapPush = (d: number, r: number): void => {
    let idx = heapLen++;
    heapD[idx] = d;
    heapR[idx] = r;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const pd = heapD[parent] ?? 0;
      const pr = heapR[parent] ?? 0;
      if (pd < d || (pd === d && pr <= r)) break;
      heapD[idx] = pd;
      heapR[idx] = pr;
      idx = parent;
    }
    heapD[idx] = d;
    heapR[idx] = r;
  };

  const heapPop = (): void => {
    const lastIdx = --heapLen;
    if (lastIdx <= 0) return;
    const ld = heapD[lastIdx] ?? 0;
    const lr = heapR[lastIdx] ?? 0;
    let idx = 0;
    while (true) {
      let smallest = idx;
      let sd = ld;
      let sr = lr;
      const leftChild = (idx << 1) + 1;
      if (leftChild < heapLen) {
        const lcd = heapD[leftChild] ?? 0;
        const lcr = heapR[leftChild] ?? 0;
        if (lcd < sd || (lcd === sd && lcr < sr)) {
          smallest = leftChild;
          sd = lcd;
          sr = lcr;
        }
      }
      const rightChild = leftChild + 1;
      if (rightChild < heapLen) {
        const rcd = heapD[rightChild] ?? 0;
        const rcr = heapR[rightChild] ?? 0;
        if (rcd < sd || (rcd === sd && rcr < sr)) {
          smallest = rightChild;
          sd = rcd;
          sr = rcr;
        }
      }
      if (smallest === idx) break;
      heapD[idx] = sd;
      heapR[idx] = sr;
      idx = smallest;
    }
    heapD[idx] = ld;
    heapR[idx] = lr;
  };

  const visitedL: number[] = [];
  const visitedR: number[] = [];

  for (let startL = 0; startL < leftCount; startL++) {
    const iter = startL + 1;
    heapLen = 0;
    visitedL.length = 0;
    visitedR.length = 0;
    visitedL.push(startL);
    distL[startL] = 0;

    const startPi = piL[startL] ?? 0;
    for (const edge of adj[startL] ?? []) {
      const r = edge.to;
      const rc = Math.max(0, edge.cost + startPi - (piR[r] ?? 0));
      if (distStamp[r] !== iter || rc < (distR[r] ?? 0)) {
        distStamp[r] = iter;
        distR[r] = rc;
        prevL[r] = startL;
        prevR[r] = -1;
        heapPush(rc, r);
      }
    }

    let foundR = -1;
    let foundDist = 0;
    let maxSettledDist = 0;

    while (heapLen > 0) {
      const d = heapD[0] ?? 0;
      const r = heapR[0] ?? 0;
      heapPop();
      if (seenStamp[r] === iter) continue;
      seenStamp[r] = iter;
      if (d > maxSettledDist) maxSettledDist = d;

      const matchedLeft = matchR[r] ?? -1;
      if (matchedLeft === -1) {
        foundR = r;
        foundDist = d;
        break;
      }

      visitedR.push(r);
      distL[matchedLeft] = d;
      visitedL.push(matchedLeft);

      const nextPi = piL[matchedLeft] ?? 0;
      for (const edge of adj[matchedLeft] ?? []) {
        const nr = edge.to;
        if (seenStamp[nr] === iter) continue;
        const nd = d + Math.max(0, edge.cost + nextPi - (piR[nr] ?? 0));
        if (distStamp[nr] !== iter || nd < (distR[nr] ?? 0)) {
          distStamp[nr] = iter;
          distR[nr] = nd;
          prevL[nr] = matchedLeft;
          prevR[nr] = r;
          heapPush(nd, nr);
        }
      }
    }

    if (foundR !== -1) {
      for (const l of visitedL) {
        piL[l] = (piL[l] ?? 0) + ((distL[l] ?? 0) - foundDist);
      }
      for (const r of visitedR) {
        piR[r] = (piR[r] ?? 0) + ((distR[r] ?? 0) - foundDist);
      }
      let curR = foundR;
      while (curR !== -1) {
        const lIdx = prevL[curR] ?? -1;
        const nextR = prevR[curR] ?? -1;
        matchR[curR] = lIdx;
        matchL[lIdx] = curR;
        curR = nextR;
      }
    } else {
      // Cardinality cannot increase from startL. Choose the left vertex in the
      // reachable alternating tree whose unmatching minimizes total cost.
      let bestUnmatchL = startL;
      let bestVal = piL[startL] ?? 0;
      for (const l of visitedL) {
        const val = (distL[l] ?? 0) + (piL[l] ?? 0);
        if (val < bestVal || (val === bestVal && l > bestUnmatchL)) {
          bestVal = val;
          bestUnmatchL = l;
        }
      }
      for (const l of visitedL) {
        piL[l] = (piL[l] ?? 0) + ((distL[l] ?? 0) - maxSettledDist);
      }
      for (const r of visitedR) {
        piR[r] = (piR[r] ?? 0) + ((distR[r] ?? 0) - maxSettledDist);
      }
      if (bestUnmatchL !== startL) {
        let curR = matchL[bestUnmatchL] ?? -1;
        matchL[bestUnmatchL] = -1;
        while (curR !== -1) {
          const lIdx = prevL[curR] ?? -1;
          const nextR = prevR[curR] ?? -1;
          matchR[curR] = lIdx;
          matchL[lIdx] = curR;
          curR = nextR;
        }
      }
    }
  }

  const selected: ScoredConflationPair[] = [];
  for (let l = 0; l < leftCount; l++) {
    const r = matchL[l] ?? -1;
    if (r === -1) continue;
    const edge = deduped.get(l * rightCount + r);
    if (edge) selected.push(edge);
  }
  return selected;
}

/** Deterministic maximum-cardinality, maximum-confidence global assignment. */
export function assignConflationPairs(
  candidateEdges: readonly ScoredConflationPair[],
): ScoredConflationPair[] {
  if (candidateEdges.length === 0) return [];
  if (candidateEdges.length === 1) {
    const only = candidateEdges[0];
    return only ? [only] : [];
  }

  // Partition candidate edges into connected bipartite components with
  // union-find over integer node indices (avoids string keys and O(E log E)
  // localeCompare sorting of all candidate edges).
  const aMap = new Map<string, number>();
  const bMap = new Map<string, number>();
  const edgeA = new Int32Array(candidateEdges.length);
  const edgeB = new Int32Array(candidateEdges.length);
  for (let i = 0; i < candidateEdges.length; i++) {
    const edge = candidateEdges[i];
    if (!edge) continue;
    let ai = aMap.get(edge.a.id);
    if (ai === undefined) {
      ai = aMap.size;
      aMap.set(edge.a.id, ai);
    }
    let bi = bMap.get(edge.b.id);
    if (bi === undefined) {
      bi = bMap.size;
      bMap.set(edge.b.id, bi);
    }
    edgeA[i] = ai;
    edgeB[i] = bi;
  }

  const totalA = aMap.size;
  const totalNodes = totalA + bMap.size;
  const parent = new Int32Array(totalNodes);
  for (let i = 0; i < totalNodes; i++) parent[i] = i;

  const find = (node: number): number => {
    let root = node;
    while ((parent[root] ?? root) !== root) {
      root = parent[root] ?? root;
    }
    let cur = node;
    while (cur !== root) {
      const next = parent[cur] ?? root;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };

  for (let i = 0; i < candidateEdges.length; i++) {
    const ra = find(edgeA[i] ?? 0);
    const rb = find(totalA + (edgeB[i] ?? 0));
    if (ra !== rb) parent[rb] = ra;
  }

  const components = new Map<number, ScoredConflationPair[]>();
  for (let i = 0; i < candidateEdges.length; i++) {
    const edge = candidateEdges[i];
    if (!edge) continue;
    const root = find(edgeA[i] ?? 0);
    const bucket = components.get(root);
    if (bucket) bucket.push(edge);
    else components.set(root, [edge]);
  }

  const selected: ScoredConflationPair[] = [];
  for (const compEdges of components.values()) {
    for (const pair of solveComponent(compEdges)) {
      selected.push(pair);
    }
  }
  return selected.sort(
    (left, right) => left.a.id.localeCompare(right.a.id) || left.b.id.localeCompare(right.b.id),
  );
}

/**
 * Bipartite conflation of two POI sets: a (e.g. OSM) vs b (e.g. Overture).
 *
 * Generates every accepted cross-set edge, then performs deterministic global
 * one-to-one assignment across each connected candidate component.
 */
export function conflate(
  a: ConflationPoint[],
  b: ConflationPoint[],
  t: ConflationThresholds,
): ConflationResult {
  if (a.length === 0 && b.length === 0) {
    return { matched: [], unmatchedA: [], unmatchedB: [] };
  }
  if (a.length === 0) {
    return { matched: [], unmatchedA: [], unmatchedB: [...b] };
  }
  if (b.length === 0) {
    return { matched: [], unmatchedA: [...a], unmatchedB: [] };
  }

  if (t.softWindowM < 0) {
    return { matched: [], unmatchedA: [...a], unmatchedB: [...b] };
  }

  const maxLatRad =
    t.softWindowM < MAX_PRE_REJECT_DIST_M
      ? t.softWindowM / EARTH_RADIUS_M
      : Number.POSITIVE_INFINITY;
  const maxLatDeg =
    t.softWindowM < MAX_PRE_REJECT_DIST_M
      ? maxLatRad * DEG_PER_RAD + 1e-9
      : Number.POSITIVE_INFINITY;
  const maxArc =
    t.softWindowM < MAX_PRE_REJECT_DIST_M
      ? Math.sin(t.softWindowM / (2 * EARTH_RADIUS_M)) ** 2
      : Number.POSITIVE_INFINITY;
  const arcRejectLimit = maxArc * (1 + 1e-12) + 1e-18;

  const preparedB: PreparedConflationPoint[] = [];
  let sumSafeCosLat = 0;
  let safeCount = 0;
  for (let j = 0; j < b.length; j++) {
    const point = b[j];
    if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) continue;
    const prepared = prepareConflationPoint(point);
    preparedB.push(prepared);
    if (isSafeGridCoord(point.lat, point.lng)) {
      sumSafeCosLat += prepared.cosLat;
      safeCount++;
    }
  }

  const useGrid =
    preparedB.length > 32 &&
    t.softWindowM <= BUCKET_DEG * METERS_PER_DEG_LAT * MAX_GRID_RANGE &&
    safeCount > 0;
  const meanCosLat = safeCount > 0 ? Math.max(sumSafeCosLat / safeCount, MIN_LAT_COS) : 1;
  // Tight cell size (~softWindowM) keeps normal probes to a 3x3 neighborhood
  // instead of overscanning 10x the search circle area.
  const latCellDeg = Math.max(maxLatDeg, 1e-4);
  const lngCellDeg = Math.max(maxLatDeg / meanCosLat, 1e-4);
  const invLatCell = 1 / latCellDeg;
  const invLngCell = 1 / lngCellDeg;
  const latRange = Math.max(1, Math.ceil(maxLatDeg * invLatCell + 1e-9));

  const bBuckets = new Map<number, PreparedConflationPoint[]>();
  const bOverflow: PreparedConflationPoint[] = [];
  if (useGrid) {
    for (let j = 0; j < preparedB.length; j++) {
      const prepared = preparedB[j];
      if (!prepared) continue;
      const { lat, lng } = prepared.point;
      if (isSafeGridCoord(lat, lng)) {
        const bx = Math.floor(lng * invLngCell);
        const by = Math.floor(lat * invLatCell);
        if (Math.abs(bx) < MAX_GRID_COORD && Math.abs(by) < MAX_GRID_COORD) {
          const key = (by + GRID_OFFSET) * GRID_STRIDE + (bx + GRID_OFFSET);
          const arr = bBuckets.get(key);
          if (arr) arr.push(prepared);
          else bBuckets.set(key, [prepared]);
          continue;
        }
      }
      bOverflow.push(prepared);
    }
  }

  const candidateEdges: ScoredConflationPair[] = [];
  const scoreListGeneral = (
    pa: PreparedConflationPoint,
    list: readonly PreparedConflationPoint[],
  ) => {
    for (let k = 0; k < list.length; k++) {
      const pb = list[k];
      if (!pb) continue;
      const dist = preparedDistanceWithin(pa, pb, t.softWindowM, maxLatDeg, maxArc);
      if (dist === null) continue;
      const score = scorePreparedAfterDistance(pa, pb, t, dist);
      if (score) candidateEdges.push({ a: pa.point, b: pb.point, score });
    }
  };

  for (let i = 0; i < a.length; i++) {
    const aPoint = a[i];
    if (!aPoint || !Number.isFinite(aPoint.lat) || !Number.isFinite(aPoint.lng)) continue;
    const pa = prepareConflationPoint(aPoint);
    if (!useGrid || !isSafeGridCoord(aPoint.lat, aPoint.lng)) {
      scoreListGeneral(pa, preparedB);
      continue;
    }
    const lngRange = lngNeighborRange(aPoint.lat, t.softWindowM, lngCellDeg);
    const bx = Math.floor(aPoint.lng * invLngCell);
    const by = Math.floor(aPoint.lat * invLatCell);
    if (
      lngRange > MAX_GRID_RANGE ||
      latRange > MAX_GRID_RANGE ||
      Math.abs(bx) + lngRange >= MAX_GRID_COORD ||
      Math.abs(by) + latRange >= MAX_GRID_COORD
    ) {
      scoreListGeneral(pa, preparedB);
      continue;
    }
    const minCosLat = Math.max(pa.cosLat - maxLatRad, MIN_LAT_COS);
    const maxLngDegForA =
      t.softWindowM < MAX_PRE_REJECT_DIST_M
        ? (t.softWindowM / (EARTH_RADIUS_M * minCosLat)) * DEG_PER_RAD + 1e-6
        : Number.POSITIVE_INFINITY;

    const baseKey = (by + GRID_OFFSET) * GRID_STRIDE + (bx + GRID_OFFSET);
    for (let dy = -latRange; dy <= latRange; dy++) {
      const rowKey = baseKey + dy * GRID_STRIDE;
      for (let dx = -lngRange; dx <= lngRange; dx++) {
        const candidates = bBuckets.get(rowKey + dx);
        if (!candidates) continue;
        for (let k = 0; k < candidates.length; k++) {
          const pb = candidates[k];
          if (!pb) continue;
          const dist = preparedDistanceWithinSafeBox(
            pa,
            pb,
            t.softWindowM,
            maxLatDeg,
            maxLngDegForA,
            arcRejectLimit,
          );
          if (dist === null) continue;
          const score = scorePreparedAfterDistance(pa, pb, t, dist);
          if (score) candidateEdges.push({ a: pa.point, b: pb.point, score });
        }
      }
    }
    if (bOverflow.length > 0) {
      scoreListGeneral(pa, bOverflow);
    }
  }
  const matched = assignConflationPairs(candidateEdges);
  const matchedA = new Set(matched.map((pair) => pair.a.id));
  const matchedB = new Set(matched.map((pair) => pair.b.id));
  const unmatchedA = a.filter((point) => !matchedA.has(point.id));
  const unmatchedB = b.filter((point) => !matchedB.has(point.id));

  return { matched, unmatchedA, unmatchedB };
}
