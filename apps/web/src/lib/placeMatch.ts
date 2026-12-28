import type { SearchResult } from "@openmapx/provider-kit/geocoding";

// Connectors/articles that must not count toward query coverage (EN + DE).
const STOPWORDS = new Set([
  "in",
  "im",
  "at",
  "of",
  "on",
  "the",
  "a",
  "an",
  "der",
  "die",
  "das",
  "den",
  "dem",
  "des",
  "mit",
  "with",
  "near",
  "nearby",
  "around",
  "ohne",
  "without",
  "and",
  "or",
  "und",
  "oder",
  "meiner",
  "meine",
  "mein",
  "my",
  "me",
  "zur",
  "zum",
  "la",
  "le",
]);

const CONFIDENT_COVERAGE = 0.6;

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "") // strip diacritics (ä → a, ö → o, …)
    .replace(/[^\p{L}\p{N}\s]/gu, " "); // punctuation → space
}

function significantTokens(s: string): string[] {
  return wordsOf(s).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function wordsOf(s: string): string[] {
  return normalize(s).split(/\s+/).filter(Boolean);
}

/** The numbers in a text. House numbers are often one digit, which `significantTokens` drops. */
function numberTokens(s: string): string[] {
  return wordsOf(s).filter((token) => /\d/u.test(token));
}

/**
 * Whether an address can have the numbers typed. Either side may leave some
 * out, such as the postal code, but "Torstraße 1" is not "Torstraße 3". The
 * letter of a house number may differ, since maps often lack it.
 */
function numbersAgree(query: string, label: string): boolean {
  const [typed, shown] = [query, label].map((text) =>
    numberTokens(text).map((token) => token.replace(/\p{L}+$/u, "")),
  ) as [string[], string[]];
  return (
    typed.every((number) => shown.includes(number)) ||
    shown.every((number) => typed.includes(number))
  );
}

/**
 * Whether a geocode result confidently answers the query — i.e. its label
 * accounts for most of what the user typed, so navigating straight to it is
 * safe. Provider-agnostic and language-agnostic: `SearchResult.confidence` is
 * unreliable (Photon hardcodes 1, Nominatim reports popularity), so we measure
 * query→label token coverage with substring matching (covers German compounds
 * like "Hauptbahnhof" ⊇ "bahnhof"). A single-word query must name the whole
 * place, a region query must cover its primary name with no unsupported
 * qualifier, and an address must not have another number. Used to gate auto-navigation on submit; a low-coverage match
 * (e.g. "Glen Park, Indiana" for "Park mit See in Aachen") is rejected so
 * the search falls back to NL instead of teleporting.
 */
export function isConfidentPlaceMatch(query: string, result: SearchResult): boolean {
  const qTokens = significantTokens(query);
  if (qTokens.length === 0) return false;
  const primaryName = normalize(result.label.replace(/,[\s\S]*/, "")).trim();
  const primaryTokens = significantTokens(primaryName);
  // A single word is otherwise enough to auto-select any place whose name
  // starts with it ("coffee" → Coffee County, "hotel" → Hotel California).
  if (qTokens.length === 1 && primaryName !== normalize(query).trim()) return false;
  // For regions, the complete locality name must be in the query. Qualifiers
  // such as "Georgia" may follow it and still be checked against the label.
  if (
    result.type === "region" &&
    !primaryTokens.every((token) => qTokens.some((queryToken) => token.includes(queryToken)))
  ) {
    return false;
  }
  if (result.type === "address" && !numbersAgree(query, result.label)) return false;
  const haystack = normalize(`${result.label} ${result.rawCategory ?? ""}`);
  if (result.type === "region") return qTokens.every((token) => haystack.includes(token));
  const covered = qTokens.filter((t) => haystack.includes(t)).length;
  return covered / qTokens.length >= CONFIDENT_COVERAGE;
}

/**
 * The part of a geocoder label that is the address typed, when the query holds
 * a house number and that number stands in the label beside the street:
 * "unter den linden 77" in "Adlon Kempinski, Unter den Linden 77, Berlin" is
 * "Unter den Linden 77". Undefined when the query has no number, or the label
 * shows it in no part that carries the query's words. The number beside the
 * town is the postcode of everything there.
 */
export function typedAddressIn(
  query: string,
  { label, localities = [] }: Pick<SearchResult, "label" | "localities">,
): string | undefined {
  const numbers = numberTokens(query);
  if (numbers.length === 0) return undefined;
  const words = significantTokens(query).filter((token) => !/\d/u.test(token));
  const parts = label.split(",").map((part) => part.trim());
  const townLine = parts.findLast((part) => {
    const tokens = wordsOf(part);
    return (
      numberTokens(part).length > 0 &&
      localities.some((town) => wordsOf(town).every((word) => tokens.includes(word)))
    );
  });
  return parts.find((part) => {
    const tokens = wordsOf(part);
    return (
      part !== townLine &&
      numbers.every((number) => tokens.includes(number)) &&
      words.some((word) => tokens.some((token) => token.includes(word)))
    );
  });
}
