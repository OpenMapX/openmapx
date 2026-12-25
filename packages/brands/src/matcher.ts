import type { BrandPresence } from "@openmapx/core";
import {
  captureFieldContributors,
  contributorsForFields,
} from "@openmapx/mobility-core/contributors";
import type { BrandIndex } from "./loader";
import { normalize } from "./normalize";
import type { BrandEntry, BrandKind, BrandMatch } from "./types";

export interface BrandSearchOptions {
  q: string;
  /** Lowercase ISO 3166-1 alpha-2 code of the current viewport, when known. */
  country?: string;
  limit: number;
  /** Keep only identities catalogued with this role (e.g. chains, not operators). */
  kind?: BrandKind;
}

/** NSI's locationSet code for "the whole world". */
const WORLDWIDE = "001";

function presenceOf(entry: BrandEntry, country: string | undefined): BrandPresence {
  if (entry.countries.length === 0) return "unknown";
  if (country && entry.countries.includes(country.toLowerCase())) return "here";
  if (entry.countries.includes(WORLDWIDE)) return "global";
  return country ? "elsewhere" : "unknown";
}

/**
 * Country relevance as a sort key rather than a score multiplier.
 *
 * A multiplier scheme has to keep its spread strictly below the smallest
 * adjacent text-tier ratio forever, which is a constraint nobody remembers
 * the next time a base score changes. Ranking on it instead makes "a
 * stronger textual match always wins" true by construction: country and
 * `itemCount` only ever break ties within the same text score.
 *
 * A brand with no country data is global or simply unscoped in NSI; it ranks
 * between "present here" and "present somewhere else" rather than being
 * punished for missing metadata.
 */
const PRESENCE_RANK: Record<BrandPresence, number> = {
  here: 2,
  global: 2,
  unknown: 1,
  elsewhere: 0,
};

interface ScoredHit {
  entry: BrandEntry;
  score: number;
  matchedOn: BrandMatch["matchedOn"];
  matchedValue: string;
}

/** True when `qn` starts one of the words of `name` after the first. */
function startsLaterWord(name: string, qn: string): boolean {
  let space = name.indexOf(" ");
  while (space !== -1) {
    if (name.startsWith(qn, space + 1)) return true;
    space = name.indexOf(" ", space + 1);
  }
  return false;
}

/** An entry's names as they are matched, normalized once per catalog. */
interface SearchNames {
  canonical: string;
  candidates: readonly string[];
}

interface SearchIndex {
  names: readonly SearchNames[];
  /**
   * Positions in `BrandIndex.entries`, ascending, of the entries with a word
   * starting with a given one- or two-character prefix.
   */
  byWordStart: ReadonlyMap<string, readonly number[]>;
}

const WORD_START_LENGTH = 2;

// Built once per catalog, so a keystroke scores the few entries that can match
// instead of normalizing and scanning every catalogued name.
const searchIndexes = new WeakMap<BrandIndex, SearchIndex>();

/** The search lookup for `index`, built once and reused. */
export function brandSearchIndex(index: BrandIndex): SearchIndex {
  const cached = searchIndexes.get(index);
  if (cached) return cached;

  const byWordStart = new Map<string, number[]>();
  const names = index.entries.map((entry, position): SearchNames => {
    // `entry.matchNames` is generated in plain alphabetical order (see
    // `generate.ts`), not canonical-name-first, and is not guaranteed to hold
    // the display name at all, so that is added as its own candidate.
    const canonical = normalize(entry.name);
    const candidates = entry.matchNames.includes(canonical)
      ? entry.matchNames
      : [canonical, ...entry.matchNames];
    for (const name of candidates) {
      for (let start = 0; ; ) {
        for (let length = 1; length <= WORD_START_LENGTH; length += 1) {
          const prefix = name.slice(start, start + length);
          if (prefix.length < length) break;
          const positions = byWordStart.get(prefix);
          if (!positions) byWordStart.set(prefix, [position]);
          else if (positions.at(-1) !== position) positions.push(position);
        }
        const space = name.indexOf(" ", start);
        if (space === -1) break;
        start = space + 1;
      }
    }
    return { canonical, candidates };
  });
  const built = { names, byWordStart };
  searchIndexes.set(index, built);
  return built;
}

/**
 * Scores `entry` against the normalized query `qn`.
 *
 * Only word starts count: a query inside a word ("rewe" in "brewery") is a
 * coincidence of spelling, not a reference to the chain.
 */
function scoreEntry(
  entry: BrandEntry,
  { canonical, candidates }: SearchNames,
  qn: string,
): ScoredHit | undefined {
  let best: ScoredHit | undefined;
  for (const name of candidates) {
    let base: number;
    if (name === qn) base = 1000;
    else if (name.startsWith(qn)) base = 500;
    else if (startsLaterWord(name, qn)) base = 300;
    else continue;

    const matchedOn: BrandMatch["matchedOn"] = name === canonical ? "name" : "alias";
    // An alias hit is worth slightly less than the same hit on the display name.
    const score = matchedOn === "name" ? base : base * 0.9;
    if (!best || score > best.score)
      best = { entry, score, matchedOn, matchedValue: matchedOn === "name" ? entry.name : name };
  }
  return best;
}

export function searchBrands(index: BrandIndex, opts: BrandSearchOptions): BrandMatch[] {
  const qn = normalize(opts.q);
  if (qn.length === 0) return [];

  const { names, byWordStart } = brandSearchIndex(index);
  const hits: (ScoredHit & { presence: BrandPresence })[] = [];
  for (const position of byWordStart.get(qn.slice(0, WORD_START_LENGTH)) ?? []) {
    const entry = index.entries[position];
    const searchNames = names[position];
    if (!entry || !searchNames) continue;
    if (opts.kind && !entry.kind.includes(opts.kind)) continue;
    const hit = scoreEntry(entry, searchNames, qn);
    if (!hit) continue;
    hits.push({ ...hit, presence: presenceOf(entry, opts.country) });
  }

  // Text score decides first; country and itemCount only break ties within
  // the same score, so a weaker textual match can never outrank a stronger
  // one just for being in the right country.
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      PRESENCE_RANK[b.presence] - PRESENCE_RANK[a.presence] ||
      b.entry.itemCount - a.entry.itemCount,
  );

  const out: BrandMatch[] = [];
  for (const hit of hits) {
    if (out.length >= opts.limit) break;
    const match: BrandMatch = {
      qid: hit.entry.qid,
      name: hit.entry.name,
      kind: hit.entry.kind,
      matchedOn: hit.matchedOn,
      matchedValue: hit.matchedValue,
      presence: hit.presence,
    };
    if (hit.entry.description) match.description = hit.entry.description;
    if (hit.entry.logoFile) match.logoFile = hit.entry.logoFile;
    match.fieldContributors = {
      ...Object.fromEntries(
        Object.keys(match)
          .filter((field) => !["matchedOn", "matchedValue", "presence"].includes(field))
          .flatMap((field) => Object.entries(captureFieldContributors(hit.entry, field))),
      ),
      ...captureFieldContributors(
        hit.entry,
        hit.matchedOn === "name" ? "name" : "matchNames",
        "matchedValue",
      ),
      ...captureFieldContributors(hit.entry, "countries", "presence"),
    };
    match.contributors = contributorsForFields(
      match.fieldContributors,
      Object.keys(match.fieldContributors),
    );
    out.push(match);
  }
  return out;
}
