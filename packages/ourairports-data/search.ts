import type { AirportRecord } from "./types.js";

/**
 * Search index over the airport catalog. Provides exact-match lookup by
 * IATA/ICAO/ident codes and word-start match on name + keywords.
 */
export interface SearchIndex {
  /** Exact-match by IATA, ICAO, ident, gpsCode, or localCode (uppercased). */
  byCode(code: string): AirportRecord | null;
  /**
   * Word-start search over name + keywords. Results ranked by:
   * 1. Exact IATA/ICAO/ident code match (highest)
   * 2. Name starts with the query
   * 3. A later word of the name starts with the query
   * 4. A keyword word starts with the query
   * Within each tier, large airports rank above medium / small / heliport.
   */
  query(q: string, limit?: number): AirportRecord[];
  /** Search while retaining the field/value that caused each match. */
  queryMatches(q: string, limit?: number): AirportSearchMatch[];
}

export interface AirportSearchMatch {
  record: AirportRecord;
  kind: "authoritative_code" | "name" | "keyword";
  matchedValue: string;
  namespace?: "iata" | "icao" | "ident";
}

const TYPE_RANK: Record<string, number> = {
  large_airport: 0,
  medium_airport: 1,
  small_airport: 2,
  seaplane_base: 3,
  heliport: 4,
  balloonport: 5,
  closed_airport: 6,
};

const RANK_EXACT_CODE = 0;
const RANK_NAME_PREFIX = 1;
const RANK_NAME_WORD = 2;
const RANK_KEYWORD_MATCH = 3;

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

// Lookup table for ASCII word characters (0-9, A-Z, a-z), matching `/[\p{L}\p{N}]/u` for code < 128.
const ASCII_WORD_CHAR = new Uint8Array(128);
for (let c = 48; c <= 57; c++) ASCII_WORD_CHAR[c] = 1;
for (let c = 65; c <= 90; c++) ASCII_WORD_CHAR[c] = 1;
for (let c = 97; c <= 122; c++) ASCII_WORD_CHAR[c] = 1;

function isWordCharAt(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx);
  if (code < 128) return ASCII_WORD_CHAR[code] === 1;
  // Fall back to Unicode regex on the exact UTF-16 code unit `text.charAt(idx)` so
  // non-ASCII letters/digits and lone surrogates behave identically to `/[\p{L}\p{N}]/u`.
  return WORD_CHAR_RE.test(text.charAt(idx));
}

function startsAWordFrom(text: string, query: string, firstAt: number): boolean {
  for (let at = firstAt; at !== -1; at = text.indexOf(query, at + 1)) {
    if (at === 0 || !isWordCharAt(text, at - 1)) return true;
  }
  return false;
}

/**
 * True when `query` begins a word of `text` (both lowercase). A query in the
 * middle of a word ("coffee" in "Coffeen") is a spelling coincidence, not a
 * reference to the airport.
 */
function startsAWord(text: string, query: string): boolean {
  const firstAt = text.indexOf(query);
  return firstAt !== -1 && startsAWordFrom(text, query, firstAt);
}

function prefix2Key(c0: number, c1: number): number {
  return (c0 << 16) | c1;
}

const ASCII_PREFIX3_SPACE = 1 << 21; // 2^21 = 2,097,152 (disjoint from 21-bit ASCII SMI keys)

function prefix3Key(c0: number, c1: number, c2: number): number {
  if ((c0 | c1 | c2) < 128) {
    return (c0 << 14) | (c1 << 7) | c2;
  }
  return c0 * 4294967296 + c1 * 65536 + c2 + ASCII_PREFIX3_SPACE;
}

/**
 * Index every word-start position in `text` (matching `startsAWord`'s boundary condition)
 * into 2-char and 3-char prefix posting lists. Entries are indexed in strictly ascending
 * index order, so checking the tail of each posting list deduplicates in O(1).
 */
function indexWordStartPrefixes(
  text: string,
  entryIdx: number,
  byPrefix2: Map<number, number[]>,
  byPrefix3: Map<number, number[]>,
): void {
  const len = text.length;
  if (len < 2) return;
  const limit2 = len - 1;
  const limit3 = len - 2;
  let prevIsWord = false;
  for (let pos = 0; pos < limit2; pos++) {
    const c0 = text.charCodeAt(pos);
    const isWord = c0 < 128 ? ASCII_WORD_CHAR[c0] === 1 : WORD_CHAR_RE.test(text.charAt(pos));
    // `queryMatches` trims leading whitespace, so a query can never begin with ASCII whitespace.
    if (!prevIsWord && c0 !== 32 && (c0 > 13 || c0 < 9)) {
      const c1 = text.charCodeAt(pos + 1);
      const k2 = prefix2Key(c0, c1);
      const list2 = byPrefix2.get(k2);
      if (list2 === undefined) {
        byPrefix2.set(k2, [entryIdx]);
      } else if (list2[list2.length - 1] !== entryIdx) {
        list2.push(entryIdx);
      }
      if (pos < limit3) {
        const k3 = prefix3Key(c0, c1, text.charCodeAt(pos + 2));
        const list3 = byPrefix3.get(k3);
        if (list3 === undefined) {
          byPrefix3.set(k3, [entryIdx]);
        } else if (list3[list3.length - 1] !== entryIdx) {
          list3.push(entryIdx);
        }
      }
    }
    prevIsWord = isWord;
  }
}

interface IndexEntry {
  record: AirportRecord;
  /** Lowercase name for substring search. */
  nameLower: string;
  /** Lowercase keyword string for substring search. */
  keywordsLower: string;
}

export function buildSearchIndex(records: AirportRecord[]): SearchIndex {
  const byCodeMap = new Map<string, AirportRecord>();
  // Codes someone types to mean an airport. GPS and local codes are filing
  // identifiers of small fields, and many are ordinary words ("BANK", "HBF").
  const byTypedCodeMap = new Map<string, AirportRecord>();
  const byPrefix2 = new Map<number, number[]>();
  const byPrefix3 = new Map<number, number[]>();
  const entries: IndexEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r) continue;
    if (r.iata) byCodeMap.set(r.iata, r);
    if (r.icao) byCodeMap.set(r.icao, r);
    if (r.ident && !byCodeMap.has(r.ident)) byCodeMap.set(r.ident, r);
    if (r.iata && !byTypedCodeMap.has(r.iata)) byTypedCodeMap.set(r.iata, r);
    if (r.icao && !byTypedCodeMap.has(r.icao)) byTypedCodeMap.set(r.icao, r);
    if (r.ident && !byTypedCodeMap.has(r.ident)) byTypedCodeMap.set(r.ident, r);
    if (r.gpsCode && !byCodeMap.has(r.gpsCode)) byCodeMap.set(r.gpsCode, r);
    if (r.localCode && !byCodeMap.has(r.localCode)) byCodeMap.set(r.localCode, r);
    const nameLower = r.name.toLowerCase();
    const keywordsLower = r.keywords?.toLowerCase() ?? "";
    const entryIdx = entries.length;
    entries.push({
      record: r,
      nameLower,
      keywordsLower,
    });
    indexWordStartPrefixes(nameLower, entryIdx, byPrefix2, byPrefix3);
    if (keywordsLower.length >= 2) {
      indexWordStartPrefixes(keywordsLower, entryIdx, byPrefix2, byPrefix3);
    }
  }

  function queryMatches(q: string, limit = 10): AirportSearchMatch[] {
    const trimmed = q.trim();
    if (trimmed.length === 0) return [];
    const queryLower = trimmed.toLowerCase();
    const queryUpper = trimmed.toUpperCase();
    const ranked: Array<{
      rank: number;
      typeRank: number;
      match: AirportSearchMatch;
    }> = [];
    const seen = new Set<number>();

    const exact = byTypedCodeMap.get(queryUpper);
    if (exact) {
      const codeFields = [
        ["iata", exact.iata],
        ["icao", exact.icao],
        ["ident", exact.ident],
      ] as const;
      const evidence = codeFields.find(([, value]) => value?.toUpperCase() === queryUpper);
      ranked.push({
        rank: RANK_EXACT_CODE,
        typeRank: TYPE_RANK[exact.type] ?? 99,
        match: {
          record: exact,
          kind: "authoritative_code",
          matchedValue: evidence?.[1] ?? queryUpper,
          namespace: evidence?.[0],
        },
      });
      seen.add(exact.id);
    }

    const matchLimit = limit * 20;
    const queryLen = queryLower.length;
    const visitEntry = (entry: IndexEntry): boolean => {
      if (seen.size > 0 && seen.has(entry.record.id)) return false;
      let rank: number | null = null;
      let matchedValue = entry.record.name;
      const nameAt = entry.nameLower.length >= queryLen ? entry.nameLower.indexOf(queryLower) : -1;
      if (nameAt === 0) {
        rank = RANK_NAME_PREFIX;
      } else if (nameAt !== -1 && startsAWordFrom(entry.nameLower, queryLower, nameAt)) {
        rank = RANK_NAME_WORD;
      } else if (
        entry.keywordsLower.length >= queryLen &&
        startsAWord(entry.keywordsLower, queryLower)
      ) {
        const keyword = entry.record.keywords
          ?.split(",")
          .map((value) => value.trim())
          .find((value) => startsAWord(value.toLowerCase(), queryLower));
        // Keywords are a loose mix of former names, city names and plain
        // tags ("Köln" on Cologne Bonn, "restaurant" on a Cape Town strip),
        // so even one typed out in full does not name the airport.
        if (keyword) {
          rank = RANK_KEYWORD_MATCH;
          matchedValue = keyword;
        }
      }
      if (rank !== null) {
        ranked.push({
          rank,
          typeRank: TYPE_RANK[entry.record.type] ?? 99,
          match: {
            record: entry.record,
            kind: rank === RANK_KEYWORD_MATCH ? "keyword" : "name",
            matchedValue,
          },
        });
        seen.add(entry.record.id);
      }
      return ranked.length >= matchLimit;
    };

    if (queryLower.length >= 3) {
      const candidates = byPrefix3.get(
        prefix3Key(queryLower.charCodeAt(0), queryLower.charCodeAt(1), queryLower.charCodeAt(2)),
      );
      if (candidates) {
        for (let i = 0; i < candidates.length; i++) {
          const entryIdx = candidates[i];
          if (entryIdx === undefined) continue;
          const entry = entries[entryIdx];
          if (entry && visitEntry(entry)) break;
        }
      }
    } else if (queryLower.length === 2) {
      const candidates = byPrefix2.get(
        prefix2Key(queryLower.charCodeAt(0), queryLower.charCodeAt(1)),
      );
      if (candidates) {
        for (let i = 0; i < candidates.length; i++) {
          const entryIdx = candidates[i];
          if (entryIdx === undefined) continue;
          const entry = entries[entryIdx];
          if (entry && visitEntry(entry)) break;
        }
      }
    } else {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry && visitEntry(entry)) break;
      }
    }

    if (ranked.length > 1) {
      ranked.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
        return a.match.record.name.localeCompare(b.match.record.name);
      });
    }
    return ranked.slice(0, limit).map(({ match }) => match);
  }

  return {
    byCode(code) {
      const trimmed = code.trim().toUpperCase();
      return byCodeMap.get(trimmed) ?? null;
    },
    query(q, limit = 10) {
      return queryMatches(q, limit).map(({ record }) => record);
    },
    queryMatches,
  };
}
