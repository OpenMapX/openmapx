import type { PresetIndexEntry, PresetMatch } from "./types";

interface SearchOptions {
  q: string;
  lang: string;
  limit: number;
  /** Set of canonical tag-set strings that should be suppressed (e.g. chip-bar duplicates). */
  suppressTagSets: ReadonlySet<string>;
}

function normalize(input: string): string {
  let hasUpper = false;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 128) {
      return input
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();
    }
    if (code >= 65 && code <= 90) hasUpper = true;
  }
  const trimmed = input.trim();
  return hasUpper ? trimmed.toLowerCase() : trimmed;
}

/** Canonical, deterministic representation of a tag set for equality comparison. */
export function canonicalTagSet(tags: Record<string, string>): string {
  let firstKey: string | undefined;
  let count = 0;
  for (const key in tags) {
    if (!Object.hasOwn(tags, key)) continue;
    if (count === 0) {
      firstKey = key;
      count = 1;
    } else {
      count = 2;
      break;
    }
  }
  if (count === 0) return "[]";
  if (count === 1 && firstKey !== undefined) {
    const value = tags[firstKey];
    if (typeof value === "string") {
      return `[[${JSON.stringify(firstKey)},${JSON.stringify(value)}]]`;
    }
  }
  const pairs = Object.entries(tags).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(pairs);
}

interface ScoredHit {
  entry: PresetIndexEntry;
  score: number;
  matchedOn: PresetMatch["matchedOn"];
  matchedValue: string;
}

function scoreEntry(entry: PresetIndexEntry, qn: string, cutoff: number): ScoredHit | undefined {
  const matchScore = entry.matchScore;
  const canPrune = cutoff !== Number.NEGATIVE_INFINITY && matchScore >= 0;
  if (canPrune && 1000 * matchScore <= cutoff) return undefined;

  const nameIdx = entry.normalizedName.indexOf(qn);
  if (nameIdx !== -1) {
    const score =
      (nameIdx === 0 ? (entry.normalizedName.length === qn.length ? 1000 : 500) : 250) * matchScore;
    if (score <= cutoff) return undefined;
    return {
      entry,
      score,
      matchedOn: "name",
      matchedValue: entry.displayName,
    };
  }

  if (canPrune && 200 * matchScore <= cutoff) return undefined;

  const aliases = entry.normalizedAliases;
  if (aliases.length > 0) {
    const checkPrefix = !canPrune || 150 * matchScore > cutoff;
    let prefixAlias: string | undefined;
    for (const alias of aliases) {
      if (alias === qn) {
        const score = 200 * matchScore;
        if (score <= cutoff) return undefined;
        return {
          entry,
          score,
          matchedOn: "alias",
          matchedValue: alias,
        };
      }
      if (checkPrefix && prefixAlias === undefined && alias.startsWith(qn)) {
        prefixAlias = alias;
      }
    }
    if (prefixAlias !== undefined) {
      const score = 150 * matchScore;
      if (score <= cutoff) return undefined;
      return {
        entry,
        score,
        matchedOn: "alias",
        matchedValue: prefixAlias,
      };
    }
  }

  if (canPrune && 100 * matchScore <= cutoff) return undefined;

  const terms = entry.normalizedTerms;
  if (terms.length > 0) {
    const checkPartial = !canPrune || 50 * matchScore > cutoff;
    let partialTerm: string | undefined;
    for (const term of terms) {
      if (term === qn) {
        const score = 100 * matchScore;
        if (score <= cutoff) return undefined;
        return {
          entry,
          score,
          matchedOn: "term",
          matchedValue: term,
        };
      }
      if (checkPartial && partialTerm === undefined && term.includes(qn)) {
        partialTerm = term;
      }
    }
    if (partialTerm !== undefined) {
      const score = 50 * matchScore;
      if (score <= cutoff) return undefined;
      return {
        entry,
        score,
        matchedOn: "term",
        matchedValue: partialTerm,
      };
    }
  }

  return undefined;
}

interface PreparedPresetSlice {
  canonicalTags: readonly string[];
  byChar: ReadonlyMap<number, readonly number[]>;
  byBigram: ReadonlyMap<number, readonly number[]>;
}

// Only the loader's own plain data is eligible for lazy indexing. An absent key
// means the caller owns the slice and can edit any of its fields between searches.
const preparedSlices = new WeakMap<readonly PresetIndexEntry[], PreparedPresetSlice | null>();

export function freezeCatalogueSlice(entries: PresetIndexEntry[]): readonly PresetIndexEntry[] {
  for (const entry of entries) {
    Object.freeze(entry.normalizedAliases);
    Object.freeze(entry.normalizedTerms);
    // The raw schema is shared with other consumers.
    entry.tags = Object.freeze({ ...entry.tags });
    Object.freeze(entry);
  }
  preparedSlices.set(Object.freeze(entries), null);
  return entries;
}

function indexText(
  text: string,
  idx: number,
  byChar: Map<number, number[]>,
  byBigram: Map<number, number[]>,
): void {
  const len = text.length;
  if (len === 0) return;
  let prev = text.charCodeAt(0);
  let charList = byChar.get(prev);
  if (charList === undefined) {
    byChar.set(prev, [idx]);
  } else if (charList[charList.length - 1] !== idx) {
    charList.push(idx);
  }
  for (let j = 1; j < len; j++) {
    const curr = text.charCodeAt(j);
    charList = byChar.get(curr);
    if (charList === undefined) {
      byChar.set(curr, [idx]);
    } else if (charList[charList.length - 1] !== idx) {
      charList.push(idx);
    }
    const bigram = (prev << 16) | curr;
    const bigramList = byBigram.get(bigram);
    if (bigramList === undefined) {
      byBigram.set(bigram, [idx]);
    } else if (bigramList[bigramList.length - 1] !== idx) {
      bigramList.push(idx);
    }
    prev = curr;
  }
}

function getPreparedSlice(slice: readonly PresetIndexEntry[]): PreparedPresetSlice | undefined {
  const cached = preparedSlices.get(slice);
  if (cached !== null) return cached;
  const len = slice.length;
  const canonicalTags = new Array<string>(len);
  const byChar = new Map<number, number[]>();
  const byBigram = new Map<number, number[]>();

  for (let i = 0; i < len; i++) {
    const entry = slice[i];
    if (entry === undefined) continue;
    canonicalTags[i] = canonicalTagSet(entry.tags);
    indexText(entry.normalizedName, i, byChar, byBigram);
    for (const alias of entry.normalizedAliases) {
      indexText(alias, i, byChar, byBigram);
    }
    for (const term of entry.normalizedTerms) {
      indexText(term, i, byChar, byBigram);
    }
  }

  const prepared: PreparedPresetSlice = {
    canonicalTags,
    byChar,
    byBigram,
  };
  preparedSlices.set(slice, prepared);
  return prepared;
}

function intersectSorted(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  const aLen = a.length;
  const bLen = b.length;
  if (bLen > aLen * 4) {
    let lo = 0;
    for (let i = 0; i < aLen; i++) {
      const target = a[i];
      if (target === undefined) continue;
      let hi = bLen - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = b[mid];
        if (v === undefined) break;
        if (v < target) {
          lo = mid + 1;
        } else if (v > target) {
          hi = mid - 1;
        } else {
          out.push(target);
          lo = mid + 1;
          break;
        }
      }
      if (lo >= bLen) break;
    }
    return out;
  }
  let i = 0;
  let j = 0;
  while (i < aLen && j < bLen) {
    const av = a[i];
    const bv = b[j];
    if (av === undefined || bv === undefined) break;
    if (av === bv) {
      out.push(av);
      i++;
      j++;
    } else if (av < bv) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

function findCandidates(prepared: PreparedPresetSlice, qn: string): readonly number[] | undefined {
  const len = qn.length;
  if (len === 1) return prepared.byChar.get(qn.charCodeAt(0));
  if (len === 2) return prepared.byBigram.get((qn.charCodeAt(0) << 16) | qn.charCodeAt(1));

  const lists: (readonly number[])[] = [];
  let prev = qn.charCodeAt(0);
  for (let i = 1; i < len; i++) {
    const curr = qn.charCodeAt(i);
    const list = prepared.byBigram.get((prev << 16) | curr);
    if (list === undefined) return undefined;
    if (!lists.includes(list)) lists.push(list);
    prev = curr;
  }

  if (lists.length === 1) return lists[0];

  // Insertion sort by ascending posting-list length so intersection starts from the smallest list.
  for (let i = 1; i < lists.length; i++) {
    const item = lists[i];
    if (item === undefined) continue;
    let j = i - 1;
    while (j >= 0) {
      const earlier = lists[j];
      if (earlier === undefined || earlier.length <= item.length) break;
      lists[j + 1] = earlier;
      j--;
    }
    lists[j + 1] = item;
  }

  let cur = lists[0];
  if (cur === undefined || cur.length <= 4) return cur;

  for (let i = 1; i < lists.length; i++) {
    const next = lists[i];
    if (next === undefined) continue;
    cur = intersectSorted(cur, next);
    if (cur.length === 0) return undefined;
    if (cur.length <= 4) break;
  }
  return cur;
}

export function searchPresets(
  index: ReadonlyMap<string, readonly PresetIndexEntry[]>,
  opts: SearchOptions,
): PresetMatch[] {
  const qn = normalize(opts.q);
  if (qn.length === 0 || opts.limit <= 0) return [];

  const slice = index.get(opts.lang) ?? index.get("en") ?? [];
  if (slice.length === 0) return [];

  const prepared = getPreparedSlice(slice);
  const candidates = prepared ? findCandidates(prepared, qn) : slice.keys();
  if (candidates === undefined) return [];

  const checkSuppression = opts.suppressTagSets.size > 0;
  const canonicalTags = prepared?.canonicalTags;
  const limit = opts.limit;

  const hits: ScoredHit[] = [];
  if (limit <= 64 && (Array.isArray(candidates) ? candidates.length : slice.length) > limit * 2) {
    // Bounded top-K insertion: because candidates are visited in strictly ascending
    // slice order, once `hits.length === limit`, any later hit with score <= cutoff
    // can never displace an earlier equal-or-higher-scoring hit.
    let cutoff = Number.NEGATIVE_INFINITY;
    for (const idx of candidates) {
      const entry = slice[idx];
      if (entry === undefined) continue;
      if (
        checkSuppression &&
        opts.suppressTagSets.has(canonicalTags?.[idx] ?? canonicalTagSet(entry.tags))
      )
        continue;
      const hit = scoreEntry(entry, qn, cutoff);
      if (!hit) continue;
      let pos = hits.length;
      while (pos > 0) {
        const prev = hits[pos - 1];
        if (prev === undefined || prev.score >= hit.score) break;
        pos--;
      }
      if (hits.length < limit) {
        hits.splice(pos, 0, hit);
        if (hits.length === limit) {
          const tail = hits[limit - 1];
          if (tail !== undefined) cutoff = tail.score;
        }
      } else if (pos < limit) {
        hits.splice(pos, 0, hit);
        hits.pop();
        const tail = hits[limit - 1];
        if (tail !== undefined) cutoff = tail.score;
      }
    }
  } else {
    for (const idx of candidates) {
      const entry = slice[idx];
      if (entry === undefined) continue;
      if (
        checkSuppression &&
        opts.suppressTagSets.has(canonicalTags?.[idx] ?? canonicalTagSet(entry.tags))
      )
        continue;
      const hit = scoreEntry(entry, qn, Number.NEGATIVE_INFINITY);
      if (!hit) continue;
      hits.push(hit);
    }
    hits.sort((a, b) => b.score - a.score);
  }

  const out: PresetMatch[] = [];
  const cap = Math.min(hits.length, limit);
  for (let i = 0; i < cap; i++) {
    const hit = hits[i];
    if (hit === undefined) break;
    out.push({
      id: hit.entry.presetId,
      name: hit.entry.displayName,
      iconKey: hit.entry.icon,
      tags: prepared ? { ...hit.entry.tags } : hit.entry.tags,
      matchedOn: hit.matchedOn,
      matchedValue: hit.matchedValue,
    });
  }
  return out;
}
