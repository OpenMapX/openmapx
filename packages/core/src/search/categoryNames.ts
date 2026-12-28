import { exactCategoryAlias } from "./categoryAliases";
import { CATEGORY_WORDS } from "./categoryWords";
import { nameInFull } from "./searchSuggestion";

/** A category as the search box knows it: `name` is its label in the app's language. */
export interface NamedCategory {
  id: string;
  label: string;
  name?: string;
}

/** What people call the places of a category, in every language of the app. */
export function categoryWords(categoryId: string): readonly string[] {
  // Integration ids are kebab-case ("ev-charging"); the words are keyed in snake_case.
  return CATEGORY_WORDS[categoryId.replaceAll("-", "_")] ?? [];
}

/** The category a phrase names in full; a loose tag is not enough. */
export function categoryNamed(
  phrase: string,
  categories: readonly NamedCategory[],
): string | undefined {
  return categories.find(
    ({ id, label, name }) =>
      nameInFull(phrase, [name, label, ...categoryWords(id)]) !== undefined ||
      exactCategoryAlias(id, phrase) !== undefined,
  )?.id;
}
