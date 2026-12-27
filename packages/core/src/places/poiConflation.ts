import { haversineMeters, nameSimilarity } from "../utils/geo-server";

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

const BUCKET_DEG = 0.002;
const METERS_PER_DEG_LAT = 111_320;
const MIN_LAT_COS = 0.01;

function bucketKey(lat: number, lng: number): string {
  return `${Math.floor(lng / BUCKET_DEG)},${Math.floor(lat / BUCKET_DEG)}`;
}

function lngNeighborRange(lat: number, maxDistM: number): number {
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), MIN_LAT_COS);
  const maxLngDiffDeg = maxDistM / (METERS_PER_DEG_LAT * cosLat);
  return Math.ceil(maxLngDiffDeg / BUCKET_DEG) + 1;
}

function neighborKeys(key: string, lat: number, maxDistM: number): string[] {
  const [bx = Number.NaN, by = Number.NaN] = key.split(",").map(Number);
  const lngRange = lngNeighborRange(lat, maxDistM);
  const out: string[] = [];
  for (let dx = -lngRange; dx <= lngRange; dx++) {
    for (let dy = -1; dy <= 1; dy++) out.push(`${bx + dx},${by + dy}`);
  }
  return out;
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

/** Returns an explainable identity score, or null when the pair is rejected. */
export function scoreConflationPair(
  a: ConflationPoint,
  b: ConflationPoint,
  t: ConflationThresholds,
): ConflationPairScore | null {
  const d = haversineMeters(a.lat, a.lng, b.lat, b.lng);
  if (d > t.softWindowM) return null;
  const names = nameSimilarity(a.name, b.name);
  const categoriesMatch = categoryCompatible(a, b);
  const makeScore = (
    method: ConflationMethod,
    matchConfidence: number,
    evidence: string[],
  ): ConflationPairScore => ({
    method,
    matchConfidence: clampConfidence(matchConfidence),
    distanceM: d,
    nameSimilarity: names,
    categoryCompatible: categoriesMatch,
    evidence,
  });

  // Same specific entity / same brand outlet within the window → same place. An
  // explicit wikidata identity link is honoured over a phone discrepancy (which
  // is often stale or a secondary number).
  if (a.wikidata && b.wikidata && a.wikidata === b.wikidata) {
    return makeScore("wikidata", 1, [`wikidata:${a.wikidata}`, "within-soft-window"]);
  }

  // Phone is the most specific business-identity signal. Sets INTERSECT → same
  // business (confirm); both non-empty yet DISJOINT → different numbers, so
  // different businesses (reject) even when name, address or brand coincide
  // (distinct co-located shops, two branches of one chain in-window). The
  // confirm is category-gated so a shared switchboard — a hotel's reception
  // number listed on its restaurant and bar — does not merge those distinct
  // units; an incompatible category falls through to address/name instead.
  const aPhones = a.phones ?? [];
  const bPhones = b.phones ?? [];
  const phonesBoth = aPhones.length > 0 && bPhones.length > 0;
  const phonesShare = phonesBoth && aPhones.some((p) => bPhones.includes(p));
  if (phonesBoth && !phonesShare) return null;
  if (phonesShare && categoriesMatch) {
    return makeScore("phone", 0.99, ["shared-phone", "compatible-category"]);
  }

  // Address corroboration. A shared address is a strong location signal but does
  // NOT confirm the business: OSM and Overture map different POIs at the same
  // building, so a matching address alone links different businesses. Treat it as
  // necessary-not-sufficient — a CONTRADICTING address rejects even a strong name
  // match; a matching address confirms only with a name signal, or an equal
  // category that is singular-per-address.
  if (a.addressKey && b.addressKey) {
    if (a.addressKey !== b.addressKey) return null;
    if (names >= ADDRESS_MATCH_NAME_FLOOR) {
      return makeScore("address-name", 0.94 + 0.05 * names, ["same-address", "name-corroboration"]);
    }
    const singularCategory =
      a.category !== undefined && a.category === b.category && SINGULAR_PER_ADDRESS.has(a.category)
        ? a.category
        : undefined;
    if (singularCategory) {
      return makeScore("address-category", 0.94, [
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
    return makeScore("website", 0.92 + 0.05 * names, [
      `shared-website:${a.website}`,
      "compatible-category",
    ]);
  }

  // Name fallback (no usable address on at least one side).
  const floor = d <= t.alwaysMergeM ? CLOSE_BAND_NAME_FLOOR : t.nameDiceFloor;
  if (names < floor || (d > t.alwaysMergeM && !categoriesMatch)) return null;
  const normalizedName = (names - floor) / Math.max(1 - floor, Number.EPSILON);
  const proximity = 1 - d / t.softWindowM;
  return makeScore("spatial-name", 0.72 + 0.2 * normalizedName + 0.08 * proximity, [
    d <= t.alwaysMergeM ? "close-band" : "soft-window",
    "name-match",
    ...(categoriesMatch ? ["compatible-category"] : []),
  ]);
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

  // Build spatial buckets for b-side points
  const bBuckets = new Map<string, number[]>();
  for (const [j, point] of b.entries()) {
    const key = bucketKey(point.lat, point.lng);
    const arr = bBuckets.get(key);
    if (arr) arr.push(j);
    else bBuckets.set(key, [j]);
  }

  const candidateEdges: ScoredConflationPair[] = [];
  for (const aPoint of a) {
    const selfKey = bucketKey(aPoint.lat, aPoint.lng);
    for (const nKey of neighborKeys(selfKey, aPoint.lat, t.softWindowM)) {
      const candidates = bBuckets.get(nKey);
      if (!candidates) continue;
      for (const jRel of candidates) {
        const bPoint = b[jRel];
        if (!bPoint) continue;
        const score = scoreConflationPair(aPoint, bPoint, t);
        if (score) candidateEdges.push({ a: aPoint, b: bPoint, score });
      }
    }
  }
  const matched = assignConflationPairs(candidateEdges);
  const matchedA = new Set(matched.map((pair) => pair.a.id));
  const matchedB = new Set(matched.map((pair) => pair.b.id));
  const unmatchedA = a.filter((point) => !matchedA.has(point.id));
  const unmatchedB = b.filter((point) => !matchedB.has(point.id));

  return { matched, unmatchedA, unmatchedB };
}
