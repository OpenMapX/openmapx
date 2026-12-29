import { normalizeSearchTerm } from "./searchSuggestion";

/**
 * Reviewed names from @openstreetmap/id-tagging-schema 7.3.0
 * (amenity/pharmacy, shop/supermarket and amenity/cafe). カフェ is a
 * Japanese search term. Leave Cafetería to the distinct cafeteria preset.
 *
 * Copyright (c) iD Contributors
 *
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
 * REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
 * AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
 * INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
 * LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
 * OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
 * PERFORMANCE OF THIS SOFTWARE.
 */
const names = {
  pharmacies: ["Pharmacie", "Farmacia", "Apteka", "Φαρμακείο"],
  supermarkets: [
    "Supermarché",
    "Supermercado",
    "Supermercato",
    "Σουπερμάρκετ",
    "スーパーマーケット",
  ],
  cafes: ["Caffè", "Kawiarnia", "Καφέ", "喫茶店", "カフェ"],
};
const aliases = new Map(
  Object.entries(names).map(([id, values]) => [
    id,
    new Map(values.map((value) => [normalizeSearchTerm(value), value])),
  ]),
);

/** Never use foreign prefixes to infer a category or a language. */
export function exactCategoryAlias(
  categoryId: string,
  normalizedQuery: string,
): string | undefined {
  return aliases.get(categoryId)?.get(normalizedQuery);
}

/** Normalized alias keys for a category, used when building lookup indexes. */
export function categoryAliasKeys(categoryId: string): Iterable<string> | undefined {
  return aliases.get(categoryId)?.keys();
}
