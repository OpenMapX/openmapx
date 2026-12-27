import type { PresetIndexEntry, PresetMatch } from "./types";

interface SearchOptions {
  q: string;
  lang: string;
  limit: number;
  /** Set of canonical tag-set strings that should be suppressed (e.g. chip-bar duplicates). */
  suppressTagSets: ReadonlySet<string>;
}

function normalize(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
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

function scoreEntry(entry: PresetIndexEntry, qn: string): ScoredHit | undefined {
  const nameIdx = entry.normalizedName.indexOf(qn);
  if (nameIdx !== -1) {
    if (nameIdx === 0) {
      return {
        entry,
        score: (entry.normalizedName.length === qn.length ? 1000 : 500) * entry.matchScore,
        matchedOn: "name",
        matchedValue: entry.displayName,
      };
    }
    return {
      entry,
      score: 250 * entry.matchScore,
      matchedOn: "name",
      matchedValue: entry.displayName,
    };
  }

  const aliases = entry.normalizedAliases;
  if (aliases.length > 0) {
    let prefixAlias: string | undefined;
    for (const alias of aliases) {
      if (alias === qn) {
        return {
          entry,
          score: 200 * entry.matchScore,
          matchedOn: "alias",
          matchedValue: alias,
        };
      }
      if (prefixAlias === undefined && alias.startsWith(qn)) {
        prefixAlias = alias;
      }
    }
    if (prefixAlias !== undefined) {
      return {
        entry,
        score: 150 * entry.matchScore,
        matchedOn: "alias",
        matchedValue: prefixAlias,
      };
    }
  }

  const terms = entry.normalizedTerms;
  if (terms.length > 0) {
    let partialTerm: string | undefined;
    for (const term of terms) {
      if (term === qn) {
        return {
          entry,
          score: 100 * entry.matchScore,
          matchedOn: "term",
          matchedValue: term,
        };
      }
      if (partialTerm === undefined && term.includes(qn)) {
        partialTerm = term;
      }
    }
    if (partialTerm !== undefined) {
      return {
        entry,
        score: 50 * entry.matchScore,
        matchedOn: "term",
        matchedValue: partialTerm,
      };
    }
  }

  return undefined;
}

export function searchPresets(
  index: ReadonlyMap<string, readonly PresetIndexEntry[]>,
  opts: SearchOptions,
): PresetMatch[] {
  const qn = normalize(opts.q);
  if (qn.length === 0) return [];

  const slice = index.get(opts.lang) ?? index.get("en") ?? [];
  const checkSuppression = opts.suppressTagSets.size > 0;

  const hits: ScoredHit[] = [];
  for (const entry of slice) {
    const hit = scoreEntry(entry, qn);
    if (!hit) continue;
    if (checkSuppression && opts.suppressTagSets.has(canonicalTagSet(entry.tags))) continue;
    hits.push(hit);
  }

  hits.sort((a, b) => b.score - a.score);

  const out: PresetMatch[] = [];
  for (const hit of hits) {
    if (out.length >= opts.limit) break;
    out.push({
      id: hit.entry.presetId,
      name: hit.entry.displayName,
      iconKey: hit.entry.icon,
      tags: hit.entry.tags,
      matchedOn: hit.matchedOn,
      matchedValue: hit.matchedValue,
    });
  }
  return out;
}
