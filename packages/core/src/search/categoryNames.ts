import { categoryAliasKeys } from "./categoryAliases";
import { CATEGORY_WORDS } from "./categoryWords";
import { matchKey, normalizeSearchTerm } from "./searchSuggestion";

/** A category as the search box knows it: `name` is its label in the app's language. */
export interface NamedCategory {
  id: string;
  label: string;
  name?: string;
}

const NAME_PART_SPLIT_RE = /[&/()]/u;

function addNormalizedForms(known: string, value: string, target: Map<string, string>): void {
  if (!known) return;
  if (!target.has(known)) target.set(known, value);
  const plural = `${known}s`;
  if (!target.has(plural)) target.set(plural, value);
  if (known.length > 1 && known.endsWith("s")) {
    const singular = known.slice(0, -1);
    if (!target.has(singular)) target.set(singular, value);
  }
}

/**
 * Adds every normalized phrase form of `raw` (full string plus `&/()` parts,
 * each in exact, +s and -s forms) to `target` without overwriting earlier entries.
 */
export function addPhraseForms(raw: string, value: string, target: Map<string, string>): void {
  if (!raw) return;
  addNormalizedForms(normalizeSearchTerm(raw), value, target);
  if (NAME_PART_SPLIT_RE.test(raw)) {
    const parts = raw.split(NAME_PART_SPLIT_RE);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part) addNormalizedForms(normalizeSearchTerm(part), value, target);
    }
  }
}

export interface PrecomputedCategoryWord {
  readonly raw: string;
  readonly normalized: string;
  readonly labelCache: { labelKey: string; sublabelKey: string };
}

export interface PrecomputedCategoryWords {
  readonly entries: readonly PrecomputedCategoryWord[];
  readonly fullMatchByPhrase: ReadonlyMap<string, string>;
}

const EMPTY_PRECOMPUTED_WORDS: PrecomputedCategoryWords = {
  entries: [],
  fullMatchByPhrase: new Map(),
};

let precomputedWordsTable: Map<string, PrecomputedCategoryWords> | undefined;

function getPrecomputedWordsTable(): Map<string, PrecomputedCategoryWords> {
  if (precomputedWordsTable === undefined) {
    const table = new Map<string, PrecomputedCategoryWords>();
    for (const [categoryKey, words] of Object.entries(CATEGORY_WORDS)) {
      const entries: PrecomputedCategoryWord[] = new Array(words.length);
      const fullMatchByPhrase = new Map<string, string>();
      for (let i = 0; i < words.length; i++) {
        const raw = words[i] ?? "";
        const normalized = normalizeSearchTerm(raw);
        entries[i] = {
          raw,
          normalized,
          labelCache: { labelKey: matchKey(raw), sublabelKey: "" },
        };
        addPhraseForms(raw, raw, fullMatchByPhrase);
      }
      table.set(categoryKey, { entries, fullMatchByPhrase });
    }
    precomputedWordsTable = table;
  }
  return precomputedWordsTable;
}

/** Pre-normalized static `CATEGORY_WORDS` entries and full-match index for a category ID. */
export function precomputedCategoryWords(categoryId: string): PrecomputedCategoryWords {
  const key = categoryId.includes("-") ? categoryId.replaceAll("-", "_") : categoryId;
  return getPrecomputedWordsTable().get(key) ?? EMPTY_PRECOMPUTED_WORDS;
}

/** What people call the places of a category, in every language of the app. */
export function categoryWords(categoryId: string): readonly string[] {
  // Integration ids are kebab-case ("ev-charging"); the words are keyed in snake_case.
  return CATEGORY_WORDS[categoryId.replaceAll("-", "_")] ?? [];
}

interface CachedCategoryLookup {
  readonly ids: string[];
  readonly labels: string[];
  readonly names: (string | undefined)[];
  readonly byPhrase: Map<string, string>;
}

const categoryLookupCache = new WeakMap<readonly NamedCategory[], CachedCategoryLookup>();

function isLookupValid(
  cached: CachedCategoryLookup,
  categories: readonly NamedCategory[],
): boolean {
  const len = categories.length;
  if (cached.ids.length !== len) return false;
  for (let i = 0; i < len; i++) {
    const category = categories[i];
    if (
      category === undefined ||
      category.id !== cached.ids[i] ||
      category.label !== cached.labels[i] ||
      category.name !== cached.names[i]
    ) {
      return false;
    }
  }
  return true;
}

function buildCategoryLookup(categories: readonly NamedCategory[]): CachedCategoryLookup {
  const len = categories.length;
  const ids = new Array<string>(len);
  const labels = new Array<string>(len);
  const names = new Array<string | undefined>(len);
  const byPhrase = new Map<string, string>();

  for (let i = 0; i < len; i++) {
    const category = categories[i];
    if (category === undefined) continue;
    const { id, label, name } = category;
    ids[i] = id;
    labels[i] = label;
    names[i] = name;

    if (name) addPhraseForms(name, id, byPhrase);
    if (label) addPhraseForms(label, id, byPhrase);

    const staticWords = precomputedCategoryWords(id);
    for (const form of staticWords.fullMatchByPhrase.keys()) {
      if (!byPhrase.has(form)) byPhrase.set(form, id);
    }

    const aliasKeys = categoryAliasKeys(id);
    if (aliasKeys) {
      for (const aliasKey of aliasKeys) {
        if (!byPhrase.has(aliasKey)) byPhrase.set(aliasKey, id);
      }
    }
  }

  return { ids, labels, names, byPhrase };
}

/** The category a phrase names in full; a loose tag is not enough. */
export function categoryNamed(
  phrase: string,
  categories: readonly NamedCategory[],
): string | undefined {
  if (!phrase || categories.length === 0) return undefined;
  let cached = categoryLookupCache.get(categories);
  if (!cached || !isLookupValid(cached, categories)) {
    cached = buildCategoryLookup(categories);
    categoryLookupCache.set(categories, cached);
  }
  return cached.byPhrase.get(phrase);
}
