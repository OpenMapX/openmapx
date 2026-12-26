import { CATEGORY_FILTERS, type CategoryFilter } from "@openmapx/core";
import { canonicalTagSet } from "./matcher";

/**
 * The tag-set a chip stands for, or undefined when it lists several kinds of
 * place. Those that only count for a further tag, such as banks with an ATM,
 * do not change what the chip is.
 */
export function chipTagSet(filters: readonly CategoryFilter[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [index, { key, value, tags }] of filters.entries()) {
    if (index > 0 && tags) continue;
    for (const [k, v] of Object.entries({ [key]: value, ...tags })) {
      if (k in out && out[k] !== v) return undefined;
      out[k] = v;
    }
  }
  return out;
}

/**
 * Build the set of canonical tag-set strings used by the chip-bar `CATEGORY_FILTERS`.
 * Preset matches whose canonical tag-set is in this set are suppressed in /preset-suggest
 * results so the curated chip suggestion wins.
 *
 * Granularity is per-chip (not per-OSM-tag): only presets whose tag-set is *exactly*
 * the union of a chip's filters get suppressed. Single-tag presets remain visible
 * alongside multi-tag chip categories.
 */
export function buildChipOverlapSet(): Set<string> {
  const out = new Set<string>();
  for (const filters of Object.values(CATEGORY_FILTERS)) {
    const tagSet = chipTagSet(filters);
    if (tagSet) out.add(canonicalTagSet(tagSet));
  }
  return out;
}
