import { CATEGORY_FILTERS } from "../places/osmCategoryFilters";
import type { BrandSuggestResponse } from "../types/brand";
import type { CategoryDefinition } from "../types/category";
import type { AutocompleteResult } from "../types/geocoding";
import type { ChipTranslation, PresetMatch } from "../types/presetMatch";
import type { SearchSuggestionMatch } from "../types/searchSuggestion";
import { exactCategoryAlias } from "./categoryAliases";
import {
  addPhraseForms,
  type PrecomputedCategoryWord,
  type PrecomputedCategoryWords,
  precomputedCategoryWords,
} from "./categoryNames";
import {
  CONFIDENT_TEXT_SCORE,
  comparePreparedScores,
  destinationPlausibility,
  isPlaceRow,
  isSameDestination,
  MIN_SUGGESTION_TEXT_SCORE,
  matchKey,
  normalizeSearchTerm,
  type PreparedQuery,
  prepareQuery,
  prepareScoreContext,
  prominence,
  proximityDistancePrepared,
  queryNamesLocation,
  type SuggestionScoreContext,
  suggestionScorePrepared,
  textMatchScoreForLabel,
  textMatchScorePrepared,
  tripReachPrepared,
  WORD_MATCH_TEXT_SCORE,
} from "./searchSuggestion";

/** Rows the search box may show, gathered from every source before ranking. */
export interface AutocompleteCandidates {
  /** Home, Work and other labelled places; always listed first. */
  saved?: readonly AutocompleteResult[];
  recents?: readonly AutocompleteResult[];
  /** Built-in and integration categories. */
  categories?: readonly AutocompleteResult[];
  /** Ranked, conflated remote rows, including catalog shortcuts. */
  places?: readonly AutocompleteResult[];
}

export interface AutocompleteRowLimits {
  total: number;
  categories: number;
  brands: number;
  recents: number;
}

/**
 * A handful of shortcuts, then places. Without a cap a single letter matched
 * dozens of categories, and eight foreign chains could push every place out
 * of view.
 */
export const DEFAULT_AUTOCOMPLETE_ROW_LIMITS: AutocompleteRowLimits = {
  total: 10,
  categories: 2,
  brands: 2,
  recents: 2,
};

type QuotaKey = Exclude<keyof AutocompleteRowLimits, "total">;

function quotaOf(row: AutocompleteResult): QuotaKey | undefined {
  if (row.type === "category") return "categories";
  if (row.type === "brand") return "brands";
  if (row.type === "recent_search") return "recents";
  return undefined;
}

/** The row of the preset a built-in category mainly lists: `tourism/museum` for museums. */
function mainPresetRow(
  category: AutocompleteResult,
  presetById: ReadonlyMap<string, AutocompleteResult>,
): AutocompleteResult | undefined {
  const main = CATEGORY_FILTERS[category.id.slice("category-".length)]?.[0];
  if (!main) return undefined;
  const presetId = [main.key, main.value, ...Object.values(main.tags ?? {})].join("/");
  return presetById.get(`category-preset:${presetId}`);
}

/** The category standing in for that preset, found by a name of the preset where that fits better. */
function matchedAsPreset(
  category: AutocompleteResult,
  preset: AutocompleteResult | undefined,
  pq: PreparedQuery,
): AutocompleteResult {
  if (preset?.searchMatch?.kind !== "explicit_alias") return category;
  const renamed: AutocompleteResult = { ...category, searchMatch: preset.searchMatch };
  return textMatchScorePrepared(renamed, pq) >= textMatchScorePrepared(category, pq)
    ? renamed
    : category;
}

interface ScoredRow {
  row: AutocompleteResult;
  score: number;
  proximity: number;
}

/**
 * One ordered list for the search box. Every row is scored the same way (text
 * match scaled by locality, see `suggestionScore`), so a nearby café can rank
 * above a chain and a far city above a nearby partial match. Saved places stay
 * first; category, chain and recent-search rows are capped by `limits`.
 */
export function rankAutocompleteRows(
  candidates: AutocompleteCandidates,
  context: SuggestionScoreContext,
  limits: AutocompleteRowLimits = DEFAULT_AUTOCOMPLETE_ROW_LIMITS,
): AutocompleteResult[] {
  const preparedContext = prepareScoreContext(context);
  const pq = preparedContext.query;
  const places = candidates.places ?? [];

  let exactSupermarket = false;
  const presetById = new Map<string, AutocompleteResult>();
  for (let i = 0; i < places.length; i++) {
    const row = places[i];
    if (!row) continue;
    if (row.id.startsWith("category-preset:")) {
      if (!presetById.has(row.id)) presetById.set(row.id, row);
      // The broader chip also covers convenience shops. Preserve the exact
      // local supermarket preset and its narrower filter when available.
      if (
        !exactSupermarket &&
        row.id === "category-preset:shop/supermarket" &&
        normalizeSearchTerm(row.label) === pq.normalized
      ) {
        exactSupermarket = true;
      }
    }
  }

  const repeated = new Set<AutocompleteResult | undefined>();
  const categories = (candidates.categories ?? [])
    .filter((row) => !exactSupermarket || row.id !== "category-supermarkets")
    .map((row) => {
      const preset = mainPresetRow(row, presetById);
      repeated.add(preset);
      return matchedAsPreset(row, preset, pq);
    });
  const categoryLabels = new Set(categories.map((row) => normalizeSearchTerm(row.label)));
  // A preset repeating a built-in category offers the same search twice: the
  // one for its main tag ("Bäckerei" beside "Bäckereien"), or one with its name
  // or its singular ("Museum" beside "Museums").
  const ordered: ScoredRow[] = [];
  for (let i = 0; i < places.length; i++) {
    const row = places[i];
    if (!row) continue;
    if (row.type === "category") {
      const label = normalizeSearchTerm(row.label);
      if (repeated.has(row) || categoryLabels.has(label) || categoryLabels.has(`${label}s`)) {
        continue;
      }
    }
    ordered.push({ row, score: Number.NaN, proximity: Number.NaN });
  }

  const ensureScored = (entry: ScoredRow): void => {
    if (Number.isNaN(entry.score)) {
      entry.proximity = proximityDistancePrepared(entry.row, preparedContext.proximity);
      entry.score = suggestionScorePrepared(entry.row, preparedContext, undefined, entry.proximity);
    }
  };

  // Insert local shortcuts without reordering or conflating remote results.
  const shortcuts = [...categories, ...(candidates.recents ?? [])];
  for (let i = 0; i < shortcuts.length; i++) {
    const row = shortcuts[i];
    if (!row) continue;
    const textScore = textMatchScorePrepared(row, pq);
    if (textScore < MIN_SUGGESTION_TEXT_SCORE) continue;
    const proximity = proximityDistancePrepared(row, preparedContext.proximity);
    const score = suggestionScorePrepared(row, preparedContext, textScore, proximity);
    let insertAt = ordered.length;
    for (let j = 0; j < ordered.length; j++) {
      const other = ordered[j];
      if (!other) continue;
      ensureScored(other);
      if (
        comparePreparedScores(score, proximity, row, other.score, other.proximity, other.row, pq) <
        0
      ) {
        insertAt = j;
        break;
      }
    }
    ordered.splice(insertAt, 0, { row, score, proximity });
  }

  const rows = [...(candidates.saved ?? [])];
  const used: Record<QuotaKey, number> = { categories: 0, brands: 0, recents: 0 };
  for (let i = 0; i < ordered.length; i++) {
    if (rows.length >= limits.total) break;
    const entry = ordered[i];
    if (!entry) continue;
    const row = entry.row;
    const quota = quotaOf(row);
    if (quota) {
      if (used[quota] >= limits[quota]) continue;
      used[quota] += 1;
    }
    rows.push(row);
  }
  return rows;
}

/**
 * What plain Enter does with the rows shown:
 * - `open` the row, which the text names outright;
 * - `search` the visible area for the text, because it names a kind of place
 *   there (several shops, a word that starts many names) or nothing in
 *   particular (`weak`: no row is named, so a geocoder may still try);
 * - let the user `choose`, because several places far away answer equally.
 */
export type EnterAction =
  | { kind: "open"; row: AutocompleteResult }
  | { kind: "search"; weak: boolean }
  | { kind: "choose" };

/**
 * Below this a place is an obscure namesake far from the map, not a
 * destination: "vegan" from Aachen is not the hamlet of Vegan in Norway.
 * A town anywhere (0.6), a large airport (0.72) or anything within a trip of
 * the map clears it; a hamlet abroad (0.2) does not.
 */
const MIN_DESTINATION_PLAUSIBILITY = 0.3;
/**
 * Two places answering the text equally well are a toss-up unless one leads by
 * this much: about the lead of a place on the map over one a district away.
 */
const RIVAL_SCORE_MARGIN = 0.35;
/** A place this far within a trip of the map is in the area being searched. */
const IN_AREA_REACH = 0.5;
/**
 * A place this much more famous than a namesake is the one meant: Big Ben in
 * London (fame 0.8) over the volcano on Heard Island (0.5), a museum over a
 * bar, but not one city over another of its rank.
 */
const RIVAL_FAME_GAP = 0.25;

/** Group comparable destinations when weighing similarly scored suggestions. */
function placeKind(row: AutocompleteResult): "area" | "address" | "place" {
  if (row.type === "region") return "area";
  if (row.type === "address" || row.type === "street") return "address";
  return "place";
}

/**
 * Whether `place` may be opened for the text without being picked, as far as
 * where it is goes: the text says where (a house number, "… berlin"), or the
 * place is famous enough or close enough to be the one meant.
 */
export function isPlausibleDestination(
  place: AutocompleteResult,
  context: SuggestionScoreContext,
): boolean {
  return (
    queryNamesLocation(place, context.query) ||
    destinationPlausibility(place, context) >= MIN_DESTINATION_PLAUSIBILITY
  );
}

/**
 * Decides what Enter does with `rows` (ranked, without the area-search row).
 * Enter opens a place only when it is plainly the one meant: named by the
 * text, plausibly a destination, and not one of several equal answers. A
 * chain's branches or a word many names start with ("aldi", "döner", "vegan")
 * search the area; a chain row the text names exactly opens that chain.
 */
export function enterAction(
  rows: readonly AutocompleteResult[],
  context: SuggestionScoreContext,
): EnterAction {
  const top = rows[0];
  if (!top || top.type === "text_search" || top.type === "nlp_search") {
    return { kind: "search", weak: true };
  }
  const preparedContext = prepareScoreContext(context);
  const textCache = new Map<AutocompleteResult, number>();
  const text = (row: AutocompleteResult) => {
    let score = textCache.get(row);
    if (score === undefined) {
      score = textMatchScorePrepared(row, preparedContext.query);
      textCache.set(row, score);
    }
    return score;
  };
  const topText = text(top);
  if (topText < CONFIDENT_TEXT_SCORE) return { kind: "search", weak: true };
  if (!isPlaceRow(top)) return { kind: "open", row: top };

  const places = rows.filter(isPlaceRow);
  // Whether the area has places the text matches; a search of it then finds something.
  const inArea = places.some(
    (row) =>
      text(row) >= WORD_MATCH_TEXT_SCORE &&
      tripReachPrepared(row, preparedContext) >= IN_AREA_REACH,
  );
  // Only a chain with shops in the map's country: "springfield" from Berlin is
  // not the Spanish fashion chain.
  const exactChain = rows.find(
    (row) => row.type === "brand" && row.brandPresence === "here" && text(row) >= 1,
  );
  const undecided = (): EnterAction =>
    exactChain
      ? { kind: "open", row: exactChain }
      : inArea
        ? { kind: "search", weak: false }
        : { kind: "choose" };

  if (!isPlausibleDestination(top, context)) return undecided();

  const scoreOf = (row: AutocompleteResult) =>
    suggestionScorePrepared(row, preparedContext, text(row));
  const topScore = scoreOf(top);
  const topFame = prominence(top);

  // Nearness can put a local business ahead of a city with the exact same
  // name. Far from the map, it can also put a replica just inside trip reach
  // and the original just outside. Let the user pick from the existing rows.
  const name = top.type === "poi" && !exactChain ? matchKey(top.label) : undefined;
  if (name && name === matchKey(context.query)) {
    const distant = tripReachPrepared(top, preparedContext) < IN_AREA_REACH;
    const namesake = places.some((row) => {
      if (
        row === top ||
        matchKey(row.label) !== name ||
        isSameDestination(row, top) ||
        topScore - scoreOf(row) >= RIVAL_SCORE_MARGIN
      )
        return false;
      if (row.type === "region") return prominence(row) - topFame >= RIVAL_FAME_GAP;
      return distant && row.type === "poi" && topFame - prominence(row) < RIVAL_FAME_GAP;
    });
    if (namesake) return { kind: "choose" };
  }

  // Otherwise compare destinations of the same kind. A city is not rivalled
  // by its own airport, nor the Louvre by a much less famous bar.
  const rivalled = places.some(
    (row) =>
      row !== top &&
      placeKind(row) === placeKind(top) &&
      text(row) >= topText &&
      !isSameDestination(row, top) &&
      isPlausibleDestination(row, context) &&
      topFame - prominence(row) < RIVAL_FAME_GAP &&
      topScore - scoreOf(row) < RIVAL_SCORE_MARGIN,
  );
  return rivalled ? undecided() : { kind: "open", row: top };
}

/** Floor for a category name or term to count as meant: every word typed starts one of its words. */
const CATEGORY_MATCH_FLOOR = 0.7;

/**
 * Least share of a search term the query must cover to match it by its start.
 * A term is a synonym, not the category's name: "coff" means coffee, but
 * "bio" means organic, not the fuel category's "biodiesel".
 */
const MIN_TERM_PREFIX_SHARE = 0.5;

interface PrecomputedTextEntry {
  readonly raw: string;
  readonly normalized: string;
  readonly labelCache: { labelKey: string; sublabelKey: string };
  readonly labelWords: readonly string[];
  readonly firstWordC0: number;
  readonly firstWordC1: number;
}

interface CachedChipTranslation {
  readonly name: string;
  readonly nameEntry: PrecomputedTextEntry | undefined;
  readonly nameFullMatchByPhrase: ReadonlyMap<string, string> | undefined;
  readonly termsRef: readonly string[];
  readonly termsSnapshot: readonly string[];
  readonly termEntries: readonly PrecomputedTextEntry[];
  readonly termsFullMatchByPhrase: ReadonlyMap<string, string>;
}

type SearchCategoryItem = (CategoryDefinition & { name?: string }) | IntegrationSearchCategory;

interface CachedCategoryEntry {
  readonly id: string;
  readonly snakeId: string;
  readonly hasHyphen: boolean;
  readonly rowId: string;
  readonly label: string;
  readonly name: string | undefined;
  readonly nameEntry: PrecomputedTextEntry | undefined;
  readonly nameFullMatchByPhrase: ReadonlyMap<string, string> | undefined;
  readonly labelEntry: PrecomputedTextEntry | undefined;
  readonly labelFullMatchByPhrase: ReadonlyMap<string, string> | undefined;
  readonly staticWords: PrecomputedCategoryWords;
}

const ASCII_DIGIT_RE = /\d/;
const chipTranslationCache = new WeakMap<ChipTranslation, CachedChipTranslation>();
const categoryEntryCache = new WeakMap<SearchCategoryItem, CachedCategoryEntry>();

function makePrecomputedTextEntry(raw: string): PrecomputedTextEntry {
  const labelKey = matchKey(raw);
  const labelWords = labelKey.length === 0 ? [] : labelKey.split(" ");
  const firstWord = labelWords[0];
  return {
    raw,
    normalized: normalizeSearchTerm(raw),
    labelCache: { labelKey, sublabelKey: "" },
    labelWords,
    firstWordC0: firstWord !== undefined && firstWord.length > 0 ? firstWord.charCodeAt(0) : -1,
    firstWordC1: firstWord !== undefined && firstWord.length > 1 ? firstWord.charCodeAt(1) : -1,
  };
}

/**
 * Fast necessary-condition filter for `textMatchScoreForLabel("category", ..., undefined, pq) >= 0.7`.
 * Exact, prefix and word-prefix matches require some word in `labelWords` to start with
 * `firstToken[0]`; 1-edit fuzzy matches on `labelWords[0]` require at least one of its first two
 * characters to overlap with the first two characters of `firstToken`.
 */
function couldMeetCategoryFloor(
  entry: PrecomputedTextEntry,
  a0: number,
  a1: number,
  canFuzzyFirst: boolean,
): boolean {
  if (a0 < 0) return true;
  if (entry.firstWordC0 === a0) return true;
  if (
    canFuzzyFirst &&
    (entry.firstWordC1 === a1 || entry.firstWordC0 === a1 || entry.firstWordC1 === a0)
  ) {
    return true;
  }
  const labelWords = entry.labelWords;
  for (let i = 1; i < labelWords.length; i++) {
    const word = labelWords[i];
    if (word !== undefined && word.charCodeAt(0) === a0) return true;
  }
  return false;
}

function buildSingleNameFullMatchMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  addPhraseForms(raw, raw, map);
  return map;
}

function isCachedTranslationValid(
  cached: CachedChipTranslation,
  translation: ChipTranslation,
): boolean {
  if (cached.name !== translation.name || cached.termsRef !== translation.terms) return false;
  const terms = translation.terms;
  const snapshot = cached.termsSnapshot;
  if (terms.length !== snapshot.length) return false;
  for (let i = 0; i < terms.length; i++) {
    if (terms[i] !== snapshot[i]) return false;
  }
  return true;
}

function getCachedChipTranslation(translation: ChipTranslation): CachedChipTranslation {
  let cached = chipTranslationCache.get(translation);
  if (cached && isCachedTranslationValid(cached, translation)) return cached;

  const name = translation.name;
  const nameEntry = name ? makePrecomputedTextEntry(name) : undefined;
  const nameFullMatchByPhrase = name ? buildSingleNameFullMatchMap(name) : undefined;
  const terms = translation.terms;
  const termsSnapshot = terms.slice();
  const termEntries: PrecomputedTextEntry[] = new Array(terms.length);
  const termsFullMatchByPhrase = new Map<string, string>();
  for (let i = 0; i < terms.length; i++) {
    const raw = terms[i] ?? "";
    termEntries[i] = makePrecomputedTextEntry(raw);
    if (raw) addPhraseForms(raw, raw, termsFullMatchByPhrase);
  }
  cached = {
    name,
    nameEntry,
    nameFullMatchByPhrase,
    termsRef: terms,
    termsSnapshot,
    termEntries,
    termsFullMatchByPhrase,
  };
  chipTranslationCache.set(translation, cached);
  return cached;
}

function getCachedCategoryEntry(category: SearchCategoryItem): CachedCategoryEntry {
  let cached = categoryEntryCache.get(category);
  if (
    cached &&
    cached.id === category.id &&
    cached.label === category.label &&
    cached.name === category.name
  ) {
    return cached;
  }
  const { id, label, name } = category;
  const hasHyphen = id.includes("-");
  const snakeId = hasHyphen ? id.replaceAll("-", "_") : id;
  cached = {
    id,
    snakeId,
    hasHyphen,
    rowId: `category-${id}`,
    label,
    name,
    nameEntry: name ? makePrecomputedTextEntry(name) : undefined,
    nameFullMatchByPhrase: name ? buildSingleNameFullMatchMap(name) : undefined,
    labelEntry: label ? makePrecomputedTextEntry(label) : undefined,
    labelFullMatchByPhrase: label ? buildSingleNameFullMatchMap(label) : undefined,
    staticWords: precomputedCategoryWords(snakeId),
  };
  categoryEntryCache.set(category, cached);
  return cached;
}

interface QueryFloorFilter {
  readonly a0: number;
  readonly a1: number;
  readonly canFuzzyFirst: boolean;
  readonly normFirstChar: number;
}

function makeQueryFloorFilter(pq: PreparedQuery): QueryFloorFilter {
  if (pq.key === undefined) pq.key = matchKey(pq.raw);
  const qKey = pq.key;
  const firstSpace = qKey.indexOf(" ");
  const firstToken = firstSpace < 0 ? qKey : qKey.slice(0, firstSpace);
  return {
    a0: firstToken.length > 0 ? firstToken.charCodeAt(0) : -1,
    a1: firstToken.length > 1 ? firstToken.charCodeAt(1) : -1,
    canFuzzyFirst: firstToken.length >= 4 && !ASCII_DIGIT_RE.test(firstToken),
    normFirstChar: pq.normalized.charCodeAt(0),
  };
}

function bestCategoryMatchPrepared(
  translationName: PrecomputedTextEntry | undefined,
  categoryName: PrecomputedTextEntry | undefined,
  categoryLabel: PrecomputedTextEntry | undefined,
  termEntries: readonly PrecomputedTextEntry[] | undefined,
  staticWords: readonly PrecomputedCategoryWord[],
  pq: PreparedQuery,
  filter: QueryFloorFilter,
): { value: string; score: number; normalized: string } | undefined {
  let bestValue: string | undefined;
  let bestScore = -1;
  let bestNormalized = "";
  const normalizedQuery = pq.normalized;
  const queryLength = normalizedQuery.length;
  const { a0, a1, canFuzzyFirst, normFirstChar } = filter;

  const considerName = (entry: PrecomputedTextEntry | undefined) => {
    if (!entry || !couldMeetCategoryFloor(entry, a0, a1, canFuzzyFirst)) return;
    const score = textMatchScoreForLabel("category", entry.raw, undefined, pq, entry.labelCache);
    if (score >= CATEGORY_MATCH_FLOOR && score > bestScore) {
      bestValue = entry.raw;
      bestScore = score;
      bestNormalized = entry.normalized;
    }
  };

  considerName(translationName);
  considerName(categoryName);
  considerName(categoryLabel);

  if (termEntries) {
    for (let i = 0; i < termEntries.length; i++) {
      const entry = termEntries[i];
      if (!entry) continue;
      if (
        queryLength < entry.normalized.length * MIN_TERM_PREFIX_SHARE ||
        !couldMeetCategoryFloor(entry, a0, a1, canFuzzyFirst)
      ) {
        continue;
      }
      const score = textMatchScoreForLabel("category", entry.raw, undefined, pq, entry.labelCache);
      if (score >= CATEGORY_MATCH_FLOOR && score > bestScore) {
        bestValue = entry.raw;
        bestScore = score;
        bestNormalized = entry.normalized;
      }
    }
  }

  // The words are in every language, so a slip of one is mostly another word.
  for (let i = 0; i < staticWords.length; i++) {
    const entry = staticWords[i];
    if (!entry) continue;
    if (
      entry.normalized.charCodeAt(0) !== normFirstChar ||
      queryLength < entry.normalized.length * MIN_TERM_PREFIX_SHARE ||
      !entry.normalized.startsWith(normalizedQuery)
    ) {
      continue;
    }
    const score = textMatchScoreForLabel("category", entry.raw, undefined, pq, entry.labelCache);
    if (score >= CATEGORY_MATCH_FLOOR && score > bestScore) {
      bestValue = entry.raw;
      bestScore = score;
      bestNormalized = entry.normalized;
    }
  }

  return bestValue === undefined
    ? undefined
    : { value: bestValue, score: bestScore, normalized: bestNormalized };
}

export interface IntegrationSearchCategory {
  id: string;
  label: string;
  /** `label` in the app's language. */
  name?: string;
  iconPath?: string;
}

export interface CategoryMatchInput {
  query: string;
  categories: readonly (CategoryDefinition & { name?: string })[];
  /** Categories that integrations register for search (parking, charging…). */
  integrationCategories?: readonly IntegrationSearchCategory[];
  chipTranslations?: Readonly<Record<string, ChipTranslation>>;
  /** Secondary line shown under every category row. */
  sublabel: string;
}

/**
 * Category rows whose English label, localized name, everyday word or localized
 * search term starts with what was typed ("coffee" → Cafes via the term
 * "coffee"). The matched name travels as `searchMatch`, so ranking scores the
 * row on the word the user meant rather than on the display label.
 */
export function matchCategorySuggestions({
  query,
  categories,
  integrationCategories = [],
  chipTranslations = {},
  sublabel,
}: CategoryMatchInput): AutocompleteResult[] {
  const pq = prepareQuery(query);
  const normalizedQuery = pq.normalized;
  if (!normalizedQuery) return [];

  const filter = makeQueryFloorFilter(pq);
  const rows: AutocompleteResult[] = [];
  const seenRowIds = new Set<string>();

  const processList = (list: readonly SearchCategoryItem[]) => {
    for (let i = 0; i < list.length; i++) {
      const category = list[i];
      if (!category) continue;
      const meta = getCachedCategoryEntry(category);
      if (seenRowIds.has(meta.rowId)) continue;
      // Integration ids are kebab-case ("ev-charging"); chip ids are snake_case.
      const translation =
        chipTranslations[meta.id] ?? (meta.hasHyphen ? chipTranslations[meta.snakeId] : undefined);
      const cachedTranslation = translation ? getCachedChipTranslation(translation) : undefined;

      const named =
        cachedTranslation?.nameFullMatchByPhrase?.get(normalizedQuery) ??
        meta.nameFullMatchByPhrase?.get(normalizedQuery) ??
        meta.labelFullMatchByPhrase?.get(normalizedQuery) ??
        cachedTranslation?.termsFullMatchByPhrase.get(normalizedQuery) ??
        exactCategoryAlias(meta.id, normalizedQuery);
      const inFull = named ?? meta.staticWords.fullMatchByPhrase.get(normalizedQuery);
      const best = inFull
        ? undefined
        : bestCategoryMatchPrepared(
            cachedTranslation?.nameEntry,
            meta.nameEntry,
            meta.labelEntry,
            cachedTranslation?.termEntries,
            meta.staticWords.entries,
            pq,
            filter,
          );
      const value = inFull ?? best?.value;
      if (!value) continue;
      seenRowIds.add(meta.rowId);
      rows.push({
        id: meta.rowId,
        label: translation?.name || category.name || category.label,
        sublabel,
        type: "category",
        iconPath: category.iconPath,
        searchMatch: {
          // Names and search terms in the app's language are curated aliases of
          // the category, so typing one out in full is as explicit as a place
          // alias. Its other words may be foreign: Strand is a street in London.
          kind: named ? "explicit_alias" : "name",
          value,
          normalized: inFull ? normalizedQuery : (best?.normalized ?? normalizeSearchTerm(value)),
        },
      });
    }
  };

  // An integration can own the same category ID as the built-in POI list
  // (parking does); selection already routes that ID to the integration.
  // Localized names and terms are keyed by category ID, so they apply to
  // integration categories too ("Tankstelle" finds fuel).
  processList(integrationCategories);
  processList(categories);
  return rows;
}

/** Relevance travels with the winning candidate while the row keeps its canonical label. */
function shortcutMatch(matchedOn: "name" | "alias" | "term", value: string): SearchSuggestionMatch {
  return {
    kind: matchedOn === "alias" ? "explicit_alias" : matchedOn === "term" ? "keyword" : "name",
    value,
    normalized: normalizeSearchTerm(value),
  };
}

/** Chain rows from a brand-suggest response; `fallbackSublabel` stands in for a missing description. */
export function brandSuggestionRows(
  matches: BrandSuggestResponse["matches"],
  fallbackSublabel: string,
): AutocompleteResult[] {
  return matches.map((brand) => ({
    id: `brand:${brand.qid}`,
    label: brand.name,
    sublabel: brand.description ?? fallbackSublabel,
    type: "brand",
    brand,
    contributors: brand.contributors,
    brandPresence: brand.presence,
    searchMatch: shortcutMatch(brand.matchedOn, brand.matchedValue),
  }));
}

/**
 * Category rows for tagging-schema presets from a preset-suggest response.
 * The name of a kind of place is as explicit as another word for it.
 */
export function presetSuggestionRows(
  matches: readonly PresetMatch[],
  sublabel: string,
): AutocompleteResult[] {
  return matches.map((preset) => ({
    id: `category-preset:${preset.id}`,
    label: preset.name,
    sublabel,
    type: "category",
    presetIconKey: preset.iconKey,
    searchMatch: shortcutMatch(
      preset.matchedOn === "name" ? "alias" : preset.matchedOn,
      preset.matchedValue,
    ),
  }));
}

/**
 * Past searches that the typed text starts a word of, most recent first. The
 * query itself is left out: repeating it offers nothing new.
 */
export function matchRecentSearches(
  recents: readonly string[],
  query: string,
): AutocompleteResult[] {
  const pq = prepareQuery(query);
  const normalizedQuery = pq.normalized;
  if (!normalizedQuery) return [];
  const rows: AutocompleteResult[] = [];
  for (let i = 0; i < recents.length; i++) {
    const recent = recents[i];
    if (recent === undefined) continue;
    const normalized = normalizeSearchTerm(recent);
    if (
      normalized !== normalizedQuery &&
      textMatchScoreForLabel("recent_search", recent, undefined, pq) >= CATEGORY_MATCH_FLOOR
    ) {
      rows.push({
        id: `recent:${normalized}`,
        label: recent,
        type: "recent_search",
      });
    }
  }
  return rows;
}
