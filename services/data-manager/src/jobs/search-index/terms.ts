export type SearchTermKind =
  "authoritative_code" | "explicit_reference" | "explicit_alias" | "generated_acronym";

export interface SearchTerm {
  normalizedTerm: string;
  displayValue: string;
  kind: SearchTermKind;
  namespace: string | null;
}

export type OsmTags = Record<string, string>;

const ALIAS_KEYS = ["short_name", "alt_name", "official_name", "loc_name"] as const;
const CODE_KEYS = [
  "iata",
  "icao",
  "faa",
  "gps_code",
  "local_code",
  "ref:iata",
  "ref:icao",
  "ref:faa",
  "uic_ref",
  "ref:IFOPT",
  "railway:ref",
  "ref:crs",
  "ref:amtrak",
] as const;
const ADMIN_PLACES = new Set([
  "country",
  "state",
  "region",
  "county",
  "city",
  "town",
  "village",
  "borough",
  "suburb",
  "quarter",
  "neighbourhood",
  "island",
]);
const AEROWAY = new Set(["aerodrome", "terminal", "heliport"]);
const RAILWAY = new Set(["station", "halt", "tram_stop"]);
const NATURAL = new Set(["peak", "volcano", "cave_entrance", "bay", "cape", "spring"]);
const MAN_MADE = new Set(["lighthouse", "tower", "observatory"]);
const ACRONYM_AMENITIES = new Set([
  "school",
  "college",
  "university",
  "hospital",
  "clinic",
  "townhall",
  "courthouse",
  "embassy",
  "police",
  "fire_station",
  "arts_centre",
  "theatre",
]);
const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "for",
  "in",
  "of",
  "on",
  "the",
  "to",
  "am",
  "auf",
  "bei",
  "das",
  "der",
  "die",
  "für",
  "fur",
  "im",
  "und",
  "vom",
  "von",
  "zu",
  "zum",
  "zur",
]);

const ALLOWLIST_TERM_KEYS = [...ALIAS_KEYS, ...CODE_KEYS] as const;
const CATEGORY_KEYS = [
  "place",
  "amenity",
  "shop",
  "tourism",
  "leisure",
  "historic",
  "healthcare",
  "office",
  "craft",
  "aeroway",
  "railway",
  "public_transport",
  "natural",
  "man_made",
] as const;

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function hasNonWhitespace(value: string): boolean {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128) return value.trim().length > 0;
    if (!isAsciiWhitespace(code)) return true;
  }
  return false;
}

function normalizeSearchTermUnicode(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLocaleLowerCase("und")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();
}

export function normalizeSearchTerm(value: string): string {
  const len = value.length;
  if (len === 0) return "";
  let out = "";
  let runStart = -1;
  let needsSpace = false;
  let alreadyNormalized = true;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128) return normalizeSearchTermUnicode(value);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (needsSpace) {
        if (out.length > 0) out += " ";
        needsSpace = false;
      }
      if (runStart === -1) runStart = i;
    } else if (code >= 65 && code <= 90) {
      alreadyNormalized = false;
      if (runStart !== -1) {
        out += value.slice(runStart, i);
        runStart = -1;
      } else if (needsSpace) {
        if (out.length > 0) out += " ";
        needsSpace = false;
      }
      out += String.fromCharCode(code + 32);
    } else {
      if (runStart !== -1) {
        out += value.slice(runStart, i);
        runStart = -1;
      }
      if (code !== 32 || i === 0 || i === len - 1 || needsSpace) {
        alreadyNormalized = false;
      }
      if (out.length > 0) needsSpace = true;
    }
  }
  if (alreadyNormalized) return value;
  if (runStart !== -1) out += value.slice(runStart);
  return out;
}

function splitValues(value: string | undefined): string[] {
  return (value ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

function forEachSemicolonValue(raw: string | undefined, fn: (value: string) => void): void {
  if (!raw) return;
  const firstSemi = raw.indexOf(";");
  if (firstSemi === -1) {
    const part = raw.trim();
    if (part) fn(part);
    return;
  }
  let start = 0;
  while (start <= raw.length) {
    const semi = raw.indexOf(";", start);
    const end = semi === -1 ? raw.length : semi;
    const part = raw.slice(start, end).trim();
    if (part) fn(part);
    if (semi === -1) break;
    start = semi + 1;
  }
}

function hasNonEmptySemicolonValue(value: string | undefined): boolean {
  if (!value) return false;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128) return splitValues(value).length > 0;
    if (code !== 59 && !isAsciiWhitespace(code)) return true;
  }
  return false;
}

function hasAllowlistedTerm(tags: OsmTags): boolean {
  for (let i = 0; i < ALLOWLIST_TERM_KEYS.length; i++) {
    const key = ALLOWLIST_TERM_KEYS[i];
    if (key !== undefined && hasNonEmptySemicolonValue(tags[key])) return true;
  }
  return false;
}

function stringProperty(props: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(props, key) || !Object.prototype.propertyIsEnumerable.call(props, key))
    return undefined;
  const value = props[key];
  return typeof value === "string" ? value : undefined;
}

function hasAllowlistedTermInProperties(props: Record<string, unknown>): boolean {
  for (let i = 0; i < ALLOWLIST_TERM_KEYS.length; i++) {
    const key = ALLOWLIST_TERM_KEYS[i];
    if (key !== undefined && hasNonEmptySemicolonValue(stringProperty(props, key))) return true;
  }
  return false;
}

function permitsGenericRef(tags: OsmTags): boolean {
  return (
    (tags.place !== undefined && ADMIN_PLACES.has(tags.place)) ||
    (tags.aeroway !== undefined && AEROWAY.has(tags.aeroway)) ||
    (tags.railway !== undefined && RAILWAY.has(tags.railway)) ||
    tags.public_transport === "station"
  );
}

export function isSearchableFeature(tags: OsmTags): boolean {
  const name = tags.name;
  if (!name || !hasNonWhitespace(name)) return false;
  if (
    tags.place ||
    tags.amenity ||
    tags.shop ||
    tags.tourism ||
    tags.leisure ||
    tags.historic ||
    tags.healthcare ||
    tags.office ||
    tags.craft
  ) {
    return true;
  }
  if (
    (tags.aeroway !== undefined && AEROWAY.has(tags.aeroway)) ||
    (tags.railway !== undefined && RAILWAY.has(tags.railway)) ||
    tags.public_transport === "station" ||
    (tags.natural !== undefined && NATURAL.has(tags.natural)) ||
    (tags.man_made !== undefined && MAN_MADE.has(tags.man_made))
  ) {
    return true;
  }
  return hasAllowlistedTerm(tags);
}

export function isSearchableProperties(props: Record<string, unknown>): boolean {
  const name = stringProperty(props, "name");
  if (!name || !hasNonWhitespace(name)) return false;
  if (
    stringProperty(props, "place") ||
    stringProperty(props, "amenity") ||
    stringProperty(props, "shop") ||
    stringProperty(props, "tourism") ||
    stringProperty(props, "leisure") ||
    stringProperty(props, "historic") ||
    stringProperty(props, "healthcare") ||
    stringProperty(props, "office") ||
    stringProperty(props, "craft")
  ) {
    return true;
  }
  const aeroway = stringProperty(props, "aeroway");
  const railway = stringProperty(props, "railway");
  const natural = stringProperty(props, "natural");
  const manMade = stringProperty(props, "man_made");
  if (
    (aeroway !== undefined && AEROWAY.has(aeroway)) ||
    (railway !== undefined && RAILWAY.has(railway)) ||
    stringProperty(props, "public_transport") === "station" ||
    (natural !== undefined && NATURAL.has(natural)) ||
    (manMade !== undefined && MAN_MADE.has(manMade))
  ) {
    return true;
  }
  return hasAllowlistedTermInProperties(props);
}

function permitsGeneratedAcronym(tags: OsmTags): boolean {
  return (
    (tags.amenity !== undefined && ACRONYM_AMENITIES.has(tags.amenity)) ||
    Boolean(tags.healthcare) ||
    tags.office === "government" ||
    tags.tourism === "museum" ||
    tags.tourism === "gallery" ||
    tags.leisure === "stadium" ||
    (tags.aeroway !== undefined && AEROWAY.has(tags.aeroway)) ||
    (tags.railway !== undefined && RAILWAY.has(tags.railway)) ||
    tags.public_transport === "station" ||
    (tags.place !== undefined && ADMIN_PLACES.has(tags.place)) ||
    Boolean(tags.wikidata || tags.wikipedia || tags.short_name)
  );
}

function generateAcronymUnicode(name: string, preserveEnglishOf: boolean): string | null {
  const words = name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .match(/[\p{Letter}\p{Number}]+/gu)
    ?.filter((word) => {
      const normalized = word.toLocaleLowerCase("und");
      return !STOPWORDS.has(normalized) || (preserveEnglishOf && normalized === "of");
    });
  if (!words || words.length < 2) return null;
  const acronym = words
    .map((word) => Array.from(word)[0])
    .join("")
    .toLocaleUpperCase("und");
  return /^[\p{Letter}\p{Number}]{2,8}$/u.test(acronym) ? acronym : null;
}

export function generateAcronym(name: string, tags: OsmTags): string | null {
  if (!permitsGeneratedAcronym(tags)) return null;
  const preserveEnglishOf = tags.tourism === "museum" || tags.tourism === "gallery";
  const len = name.length;
  let acronym = "";
  let wordStart = -1;
  for (let i = 0; i <= len; i++) {
    const code = i < len ? name.charCodeAt(i) : 32;
    if (code >= 128) return generateAcronymUnicode(name, preserveEnglishOf);
    const isAlnum =
      (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      if (wordStart === -1) wordStart = i;
    } else if (wordStart !== -1) {
      const wordLen = i - wordStart;
      let skip = false;
      if (wordLen <= 3) {
        const lower = name.slice(wordStart, i).toLowerCase();
        if (STOPWORDS.has(lower) && !(preserveEnglishOf && lower === "of")) {
          skip = true;
        }
      }
      if (!skip && acronym.length < 9) {
        const first = name.charCodeAt(wordStart);
        acronym += String.fromCharCode(first >= 97 && first <= 122 ? first - 32 : first);
      }
      wordStart = -1;
    }
  }
  return acronym.length >= 2 && acronym.length <= 8 ? acronym : null;
}

export function extractTerms(tags: OsmTags): SearchTerm[] {
  const terms: SearchTerm[] = [];
  let seen: Set<string> | undefined;
  const add = (displayValue: string, kind: SearchTermKind, namespace: string | null): void => {
    const normalizedTerm = normalizeSearchTerm(displayValue);
    if (!normalizedTerm) return;
    if (terms.length > 0) {
      if (!seen) {
        seen = new Set<string>();
        const first = terms[0];
        if (first) seen.add(`${first.kind}:${first.namespace ?? ""}:${first.normalizedTerm}`);
      }
      const key = `${kind}:${namespace ?? ""}:${normalizedTerm}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    terms.push({ normalizedTerm, displayValue, kind, namespace });
  };

  for (let i = 0; i < ALIAS_KEYS.length; i++) {
    const key = ALIAS_KEYS[i];
    if (key === undefined) continue;
    const raw = tags[key];
    if (raw) forEachSemicolonValue(raw, (value) => add(value, "explicit_alias", key));
  }
  for (let i = 0; i < CODE_KEYS.length; i++) {
    const key = CODE_KEYS[i];
    if (key === undefined) continue;
    const raw = tags[key];
    if (raw) forEachSemicolonValue(raw, (value) => add(value, "authoritative_code", key));
  }
  const explicitCount = terms.length;
  if (tags.ref && permitsGenericRef(tags)) {
    forEachSemicolonValue(tags.ref, (value) => add(value, "explicit_reference", "ref"));
  }

  const acronym = generateAcronym(tags.name ?? "", tags);
  if (acronym) {
    const normalizedAcronym = normalizeSearchTerm(acronym);
    let collides = false;
    for (let i = 0; i < explicitCount; i++) {
      if (terms[i]?.normalizedTerm === normalizedAcronym) {
        collides = true;
        break;
      }
    }
    if (!collides && tags.name) {
      forEachSemicolonValue(tags.name, (part) => {
        if (!collides && normalizeSearchTerm(part) === normalizedAcronym) {
          collides = true;
        }
      });
    }
    if (!collides) {
      add(acronym, "generated_acronym", null);
    }
  }
  return terms;
}

export function deriveImportance(tags: OsmTags): number {
  const isLargeAirport = tags.aeroway === "aerodrome" && Boolean(tags.iata || tags.icao);
  const place = tags.place;
  const tourism = tags.tourism;
  const base =
    place === "country" ||
    place === "state" ||
    place === "city" ||
    tags.capital === "yes" ||
    isLargeAirport
      ? 0.9
      : tags.amenity === "university" ||
          tags.amenity === "hospital" ||
          tags.office === "government" ||
          tourism === "museum" ||
          tourism === "gallery" ||
          tags.leisure === "stadium" ||
          (tags.railway !== undefined && RAILWAY.has(tags.railway)) ||
          tags.public_transport === "station"
        ? 0.7
        : 0.5;
  return Math.min(1, base + (tags.wikidata || tags.wikipedia ? 0.1 : 0));
}

export function deriveCategory(tags: OsmTags): string | null {
  for (let i = 0; i < CATEGORY_KEYS.length; i++) {
    const key = CATEGORY_KEYS[i];
    if (key === undefined) continue;
    const value = tags[key];
    if (value) return `${key}/${value}`;
  }
  return null;
}
