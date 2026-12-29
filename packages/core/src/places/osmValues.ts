/** Tags mappers use side by side for one thing, each with the one that names it here. */
const SYNONYMS: Readonly<Record<string, ReadonlyMap<string, string>>> = {
  cuisine: new Map([
    ["coffee", "coffee_shop"],
    ["dumplings", "dumpling"],
    ["friture", "fries"],
    ["noodles", "noodle"],
    ["oriental", "middle_eastern"],
  ]),
  speciality: new Map([
    ["anaesthesiology", "anaesthetics"],
    ["counselling", "counseling"],
    ["dentist", "dentistry"],
    ["dermatovenereology", "dermatology"],
    ["ear_nose_throat", "otolaryngology"],
    ["family_medicine", "general"],
    ["immunization", "vaccination"],
    ["kinesitherapy", "physiotherapy"],
    ["maternity", "obstetrics"],
    ["nuclear_medicine", "nuclear"],
    ["oriental_medicine", "traditional_chinese_medicine"],
    ["otorhinolaryngology", "otolaryngology"],
    ["palliative_medicine", "palliative"],
    ["psychotherapist", "psychotherapy"],
    ["sports_medicine", "sports"],
    ["stomatology", "dentistry"],
  ]),
  sport: new Map([
    ["dance", "dancing"],
    ["exercise", "fitness"],
  ]),
};

/** Values that say nothing about the place. */
const PLACEHOLDERS: ReadonlySet<string> = new Set([
  "?",
  "fixme",
  "n/a",
  "na",
  "no",
  "none",
  "not_applicable",
  "null",
  "tbd",
  "todo",
  "undefined",
  "unknown",
  "yes",
]);

function synonymsFor(kind: string): ReadonlyMap<string, string> | undefined {
  return Object.hasOwn(SYNONYMS, kind) ? SYNONYMS[kind] : undefined;
}

function normalizeOsmListToken(
  token: string,
  synonyms: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const value = token.trim().toLowerCase();
  if (!value || PLACEHOLDERS.has(value)) return undefined;
  return synonyms?.get(value) ?? value;
}

/**
 * The things a `;`-separated tag names, each once and as the value they are named and
 * filtered under: `("cuisine", "noodles; Soup;unknown")` -> ["noodle", "soup"].
 */
export function osmListValues(kind: string, raw: string | undefined): string[] {
  if (!raw) return [];
  const synonyms = synonymsFor(kind);
  if (!raw.includes(";")) {
    const normalized = normalizeOsmListToken(raw, synonyms);
    return normalized === undefined ? [] : [normalized];
  }
  const out: string[] = [];
  let seen: Set<string> | undefined;
  let start = 0;
  while (start <= raw.length) {
    const sep = raw.indexOf(";", start);
    const part = sep < 0 ? raw.slice(start) : raw.slice(start, sep);
    const normalized = normalizeOsmListToken(part, synonyms);
    if (normalized !== undefined) {
      if (out.length === 0) {
        out.push(normalized);
      } else if (out.length === 1) {
        if (out[0] !== normalized) out.push(normalized);
      } else {
        if (seen === undefined) seen = new Set(out);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          out.push(normalized);
        }
      }
    }
    if (sep < 0) break;
    start = sep + 1;
  }
  return out;
}

/** Internal fast path: test whether any normalized token in `raw` belongs to `allowed`. */
export function hasMatchingOsmListValue(
  kind: string,
  raw: string,
  allowed: ReadonlySet<string>,
): boolean {
  const synonyms = synonymsFor(kind);
  if (!raw.includes(";")) {
    const normalized = normalizeOsmListToken(raw, synonyms);
    return normalized !== undefined && allowed.has(normalized);
  }
  let start = 0;
  while (start <= raw.length) {
    const sep = raw.indexOf(";", start);
    const part = sep < 0 ? raw.slice(start) : raw.slice(start, sep);
    const normalized = normalizeOsmListToken(part, synonyms);
    if (normalized !== undefined && allowed.has(normalized)) return true;
    if (sep < 0) break;
    start = sep + 1;
  }
  return false;
}

/** Internal fast path: add all normalized tokens from `raw` directly into `target`. */
export function collectOsmListValues(kind: string, raw: string, target: Set<string>): void {
  const synonyms = synonymsFor(kind);
  if (!raw.includes(";")) {
    const normalized = normalizeOsmListToken(raw, synonyms);
    if (normalized !== undefined) target.add(normalized);
    return;
  }
  let start = 0;
  while (start <= raw.length) {
    const sep = raw.indexOf(";", start);
    const part = sep < 0 ? raw.slice(start) : raw.slice(start, sep);
    const normalized = normalizeOsmListToken(part, synonyms);
    if (normalized !== undefined) target.add(normalized);
    if (sep < 0) break;
    start = sep + 1;
  }
}
