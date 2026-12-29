import { suggestBrands } from "@openmapx/brands";
import {
  isUppercaseAcronymIntent,
  normalizeFilter,
  normalizeSearchTerm,
  type SearchIntent,
} from "@openmapx/core";
import { isPlausibleNlSearch } from "@openmapx/integration-framework";
import type { SemanticCategoryDocument } from "@openmapx/presets";
import type { SemanticCategoryIndex } from "./semantic-category-index.js";
import {
  type SemanticCalibration,
  SemanticEmbeddingError,
  type SemanticResolutionOutcome,
  type SemanticScoreResult,
} from "./semantic-taxonomy-types.js";

export interface SemanticResolutionDecision {
  intent: SearchIntent;
  outcome: SemanticResolutionOutcome;
  applied: boolean;
}

export type SemanticPolicyDecision =
  { kind: "needs-score" } | ({ kind: "decided" } & SemanticResolutionDecision);

export interface SemanticTaxonomyResolver {
  resolve(input: {
    query: string;
    lang?: string;
    intent: SearchIntent;
    signal: AbortSignal;
    shadow: boolean;
  }): Promise<SemanticResolutionDecision>;
}

const GERMAN_REQUEST_CUES = [
  "wo",
  "suche",
  "suchen",
  "finde",
  "finden",
  "brauche",
  "brauchen",
  "möchte",
  "irgendwo",
  "in der nähe",
  "zum",
  "zur",
];

const NORMALIZED_GERMAN_REQUEST_CUES: readonly string[] = Object.freeze(
  GERMAN_REQUEST_CUES.map((cue) => normalizeSearchTerm(cue)),
);

interface CachedGermanCatalogTokens {
  readonly frozen: boolean;
  readonly length: number;
  readonly deLabels: readonly string[];
  readonly documents: readonly string[];
  readonly covered: ReadonlySet<string>;
}

const germanCatalogTokenCache = new WeakMap<
  readonly SemanticCategoryDocument[],
  CachedGermanCatalogTokens
>();

function isOwnDataDescriptor(target: object, key: PropertyKey): PropertyDescriptor | undefined {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (!desc || "get" in desc || "set" in desc) return undefined;
  return desc;
}

function isCatalogImmutable(catalog: readonly SemanticCategoryDocument[]): boolean {
  if (
    !Array.isArray(catalog) ||
    Object.getPrototypeOf(catalog) !== Array.prototype ||
    !Object.isFrozen(catalog)
  ) {
    return false;
  }
  for (let i = 0; i < catalog.length; i++) {
    const elemDesc = isOwnDataDescriptor(catalog, i);
    if (!elemDesc) return false;
    const category = elemDesc.value as unknown;
    if (!category || typeof category !== "object" || !Object.isFrozen(category)) {
      return false;
    }
    const docDesc = isOwnDataDescriptor(category, "document");
    const labelsDesc = isOwnDataDescriptor(category, "labels");
    if (!docDesc || typeof docDesc.value !== "string" || !labelsDesc) {
      return false;
    }
    const labels = labelsDesc.value as unknown;
    if (!labels || typeof labels !== "object" || !Object.isFrozen(labels)) {
      return false;
    }
    const deDesc = isOwnDataDescriptor(labels, "de");
    if (!deDesc || typeof deDesc.value !== "string") {
      return false;
    }
  }
  return true;
}

function getGermanCatalogCoveredTokens(
  catalog: readonly SemanticCategoryDocument[],
): ReadonlySet<string> {
  const cached = germanCatalogTokenCache.get(catalog);
  if (cached) {
    if (cached.frozen) return cached.covered;
    if (cached.length === catalog.length) {
      let match = true;
      for (let i = 0; i < cached.length; i++) {
        const category = catalog[i];
        if (
          !category ||
          category.labels.de !== cached.deLabels[i] ||
          category.document !== cached.documents[i]
        ) {
          match = false;
          break;
        }
      }
      if (match) return cached.covered;
    }
  }

  const covered = new Set<string>();
  const deLabels = new Array<string>(catalog.length);
  const documents = new Array<string>(catalog.length);
  for (let i = 0; i < catalog.length; i++) {
    const category = catalog[i];
    if (!category) continue;
    const deLabel = category.labels.de;
    const doc = category.document;
    deLabels[i] = deLabel;
    documents[i] = doc;
    for (const token of normalizeSearchTerm(deLabel).split(" ")) covered.add(token);
    for (const phrase of doc.split(/[,.\n:]+/)) {
      for (const token of normalizeSearchTerm(phrase).split(" ")) covered.add(token);
    }
  }

  germanCatalogTokenCache.set(catalog, {
    frozen: isCatalogImmutable(catalog),
    length: catalog.length,
    deLabels,
    documents,
    covered,
  });
  return covered;
}

const GERMAN_GENERIC_MODIFIERS = new Set([
  "nah",
  "nahe",
  "näher",
  "nächste",
  "nächster",
  "ruhig",
  "ruhige",
  "günstig",
  "günstige",
  "geöffnet",
  "barrierefrei",
  "barrierefreie",
  "gut",
  "gute",
  "beste",
  "besten",
]);

function language(input: string | undefined): "en" | "de" {
  return input?.toLowerCase().split("-")[0] === "de" ? "de" : "en";
}

function looksLikeUrl(query: string): boolean {
  return /^(?:https?:\/\/|www\.)/i.test(query.trim());
}

export function looksLikeAddressOrCodeIntent(query: string): boolean {
  const value = query.trim();
  if (/^[+-]?\d{1,2}(?:\.\d+)?\s*[, ]\s*[+-]?\d{1,3}(?:\.\d+)?$/.test(value)) {
    return true;
  }
  if (/^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}(?:\s+\p{L}.*)?$/iu.test(value)) {
    return true;
  }
  if (/^\d{4,6}\s+\p{L}[\p{L}\p{M} .'-]+$/u.test(value)) return true;
  if (
    /^(?:\d+[A-Za-z]?\s+)?[\p{L}\p{M}.'-]+(?:straße|strasse|street|road|avenue|lane|platz|weg)\s+\d+[A-Za-z]?$/iu.test(
      value,
    )
  ) {
    return true;
  }
  if (
    /^\d+[A-Za-z]?\s+[\p{L}\p{M}.' -]+(?:street|road|avenue|lane|straße|strasse|weg)$/iu.test(value)
  ) {
    return true;
  }
  return /^(?:[A-Z]\d+|[A-Z]\d{1,3})\s+(?:exit|ausfahrt)\s+\d+$/i.test(value);
}

/** Words that say what is searched rather than what it is called. */
const DESCRIPTIVE_WORDS = new RegExp(
  `\\b(?:${[
    "coffee|cafe|café|espresso|latte",
    "restaurant|food|eat|dinner|lunch|dining",
    "bar|pub|beer|wine|drinks?",
    "pharmacy|chemist|drugstore",
    "hotel|hostel|motel|accommodation",
    "museum|gallery|hospital|emergency room|er|park|garden",
    "supermarket|grocery|groceries|atm|cash machine",
    "fuel|petrol|gas station|gasoline",
    "charging|ev charger|charge my (?:car|ev)|parking|car park",
    "outdoor|terrace|patio|outside seating|wifi|wi-fi|internet",
    "wheelchair|accessible|step.?free",
    "vegan|vegetarian|halal|takeaway|take.?out|delivery",
  ].join("|")})\\b`,
  "g",
);

// Generic nouns that commonly appear in category phrases; Title-case versions of these
// do NOT indicate a proper name (e.g. "Coffee Shop", "Gas Station").
const GENERIC_NOUNS = new Set([
  "shop",
  "store",
  "station",
  "market",
  "hall",
  "house",
  "lot",
  "centre",
  "center",
  "court",
  "square",
  "park",
  "bar",
  "pub",
  "club",
  "place",
  "spot",
  "area",
  "point",
]);

// Common function words that add no name-signal.
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "near",
  "nearest",
  "closest",
  "by",
  "with",
  "and",
  "or",
  "in",
  "on",
  "at",
  "me",
  "my",
  "open",
  "now",
  "to",
  "of",
  "for",
  "around",
  "close",
]);

/**
 * Returns true when the query looks like a proper name (e.g. "Cafe Central", "Hotel Adlon")
 * rather than a generic category phrase (e.g. "Coffee Shop", "Gas Station").
 *
 * A query is treated as a proper name only when, after excluding tokens whose
 * positions are covered by a keyword match in the full query, or whose
 * lowercased form is a generic noun or stopword, at least one Title-case token
 * remains unaccounted for. Single-word queries are never suppressed.
 */
function looksLikeProperName(originalQuery: string): boolean {
  const q = originalQuery.trim();
  const tokens = q
    .split(/\s+/)
    .map((w) => w.replace(/^\p{P}+|\p{P}+$/gu, ""))
    .filter(Boolean);

  if (tokens.length < 2) return false;

  const titleCaseTokens = tokens.filter((w) => /^\p{Lu}/u.test(w));
  if (titleCaseTokens.length === 0) return false;

  const lower = q.toLowerCase();
  const covered = [...lower.matchAll(DESCRIPTIVE_WORDS)].map(
    ({ index, 0: words }) => [index, index + words.length] as const,
  );

  const unrecognized = titleCaseTokens.filter((w) => {
    const wLower = w.toLowerCase();
    if (STOPWORDS.has(wLower) || GENERIC_NOUNS.has(wLower)) return false;
    const idx = lower.indexOf(wLower);
    if (idx !== -1 && covered.some(([s, e]) => idx >= s && idx + wLower.length <= e)) return false;
    return true;
  });

  return unrecognized.length > 0;
}

export function looksLikeGermanProperName(
  query: string,
  catalog: readonly SemanticCategoryDocument[],
): boolean {
  const trimmed = query.trim();
  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.replace(/^\p{P}+|\p{P}+$/gu, ""))
    .filter(Boolean);
  if (tokens.length < 2) return false;
  const normalized = normalizeSearchTerm(trimmed);
  if (NORMALIZED_GERMAN_REQUEST_CUES.some((cue) => normalized.includes(cue))) return false;
  if (!tokens.some((token) => /^\p{Lu}/u.test(token))) return false;
  const covered = getGermanCatalogCoveredTokens(catalog);
  return tokens.some((token) => {
    if (!/^\p{Lu}/u.test(token)) return false;
    const normalizedToken = normalizeSearchTerm(token);
    return !covered.has(normalizedToken) && !GERMAN_GENERIC_MODIFIERS.has(normalizedToken);
  });
}

function exactBrand(query: string): boolean {
  const normalized = normalizeSearchTerm(query);
  const [top] = suggestBrands(query, undefined, 1);
  return top !== undefined && normalizeSearchTerm(top.name) === normalized;
}

function selectorSignature(intent: SearchIntent): string {
  return JSON.stringify(normalizeFilter({ selectors: intent.filter.selectors }).selectors);
}

function categorySignature(category: SemanticCategoryDocument): string {
  return JSON.stringify(normalizeFilter({ selectors: category.filter.selectors }).selectors);
}

function decided(
  intent: SearchIntent,
  outcome: SemanticResolutionOutcome,
  applied = false,
): SemanticPolicyDecision {
  return { kind: "decided", intent, outcome, applied };
}

export function planSemanticResolution(input: {
  query: string;
  lang?: string;
  intent: SearchIntent;
  calibration: SemanticCalibration;
  catalog: readonly SemanticCategoryDocument[];
  score?: SemanticScoreResult;
  shadow: boolean;
}): SemanticPolicyDecision {
  const query = input.query.trim();
  if (!query || query.length > 160 || !/\p{L}/u.test(query)) {
    return decided(input.intent, { status: "abstained", reason: "not-eligible" });
  }
  if (
    looksLikeUrl(query) ||
    looksLikeAddressOrCodeIntent(query) ||
    isUppercaseAcronymIntent(query)
  ) {
    return decided(input.intent, { status: "abstained", reason: "address-code" });
  }
  if (exactBrand(query)) {
    return decided(input.intent, { status: "abstained", reason: "brand" });
  }
  const lang = language(input.lang);
  const properName =
    lang === "de" ? looksLikeGermanProperName(query, input.catalog) : looksLikeProperName(query);
  if (properName) {
    return decided(input.intent, { status: "abstained", reason: "proper-name" });
  }
  if (!input.shadow && isPlausibleNlSearch(input.intent)) {
    return decided(input.intent, { status: "abstained", reason: "already-plausible" });
  }
  if (!input.score) return { kind: "needs-score" };
  if (input.score.top.score < input.calibration.minimumScore) {
    return decided(input.intent, { status: "abstained", reason: "below-score" });
  }
  if (input.score.margin < input.calibration.minimumMargin) {
    return decided(input.intent, { status: "abstained", reason: "below-margin" });
  }
  const category = input.catalog.find(
    ({ categoryId }) => categoryId === input.score?.top.categoryId,
  );
  if (!category) {
    return decided(input.intent, { status: "unavailable", reason: "invalid-response" });
  }
  const outcome: SemanticResolutionOutcome = {
    status: "matched",
    categoryId: category.categoryId,
    score: input.score.top.score,
    margin: input.score.margin,
  };
  if (input.shadow) return decided(input.intent, outcome);

  const currentSelectors = input.intent.filter.selectors;
  if (
    currentSelectors.length > 0 &&
    selectorSignature(input.intent) !== categorySignature(category)
  ) {
    return decided(input.intent, { status: "abstained", reason: "selector-conflict" });
  }
  const explanation =
    lang === "de" ? `Suche nach ${category.labels.de}` : `Search for ${category.labels.en}`;
  const nextIntent: SearchIntent = {
    ...input.intent,
    filter: {
      ...input.intent.filter,
      selectors:
        currentSelectors.length === 0
          ? category.filter.selectors.map((selector) => ({
              tags: selector.tags.map((predicate) => ({ ...predicate })),
            }))
          : currentSelectors,
    },
    confidence: Math.max(input.intent.confidence, input.calibration.activationConfidence),
    explanation,
  };
  return decided(nextIntent, outcome, true);
}

export function createSemanticTaxonomyResolver(options: {
  index: SemanticCategoryIndex;
  calibration: SemanticCalibration;
  catalog: readonly SemanticCategoryDocument[];
}): SemanticTaxonomyResolver {
  return {
    async resolve(input) {
      const preflight = planSemanticResolution({
        ...input,
        calibration: options.calibration,
        catalog: options.catalog,
      });
      if (preflight.kind === "decided") return preflight;
      try {
        const score = await options.index.score(input.query, input.signal);
        const result = planSemanticResolution({
          ...input,
          calibration: options.calibration,
          catalog: options.catalog,
          score,
        });
        if (result.kind === "needs-score") {
          throw new SemanticEmbeddingError(
            "invalid-response",
            "Policy requested a duplicate score",
          );
        }
        return result;
      } catch (error) {
        if (error instanceof SemanticEmbeddingError) {
          return {
            intent: input.intent,
            outcome: { status: "unavailable", reason: error.reason },
            applied: false,
          };
        }
        throw error;
      }
    },
  };
}
