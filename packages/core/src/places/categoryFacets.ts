import type { CategoryPlace } from "../types/category";
import { FOOD_FILTER_CATEGORY_IDS, HOURS_FILTER_CATEGORY_IDS } from "../types/category";
import { BRAND_QID_KEYS, firstBrandIdentity } from "./brandFilter";
import { collectOsmListValues, hasMatchingOsmListValue } from "./osmValues";
import { CATEGORY_FILTERS } from "./overpass.service";

export type FacetType = "toggle" | "multi";
export type FacetPlacement = "inline" | "panel";

export interface CategoryFacet {
  /** Stable id; also the i18n key under the `category` namespace. */
  id: string;
  type: FacetType;
  /** "inline" facets render as their own chip; "panel" facets live in the Filters popover. */
  placement: FacetPlacement;
  /** OSM tag (from the result's curated `osmTags`) this facet reads. */
  tag: string;
  /**
   * For `multi` facets whose values can live under more than one OSM key
   * (e.g. brand identity, which may be tagged as `brand:wikidata`,
   * `network:wikidata`, or `operator:wikidata`): the full set of keys to
   * union when filtering. Falls back to `[tag]` when absent. Keeps
   * `applyFacetFilters` generic instead of special-casing a facet id.
   */
  tags?: readonly string[];
  /** Category ids this facet is offered for. Ignored when `allCategories` is set. */
  categoryIds: ReadonlySet<string>;
  /**
   * Offered for every category instead of a fixed set: for facets like
   * `brand` where the same chain can appear under any category. Preferred
   * over enumerating every category id, which would silently go stale as
   * categories are added.
   */
  allCategories?: true;
  /** For `toggle` facets: OSM tag values that count as a match. */
  matchValues?: readonly string[];
  /** Optional grouping for panel layout (e.g. "dietary" renders under a subheading). */
  group?: string;
}

/**
 * Facet filter registry. The OSM tags here must also be present in the
 * Overpass provider's `FILTERABLE_TAG_KEYS` allowlist so the values reach the
 * client. Adding a facet is: allowlist the tag, add an entry here, add an
 * i18n label, and (panel facets) it shows up in the Filters popover.
 */
export const CATEGORY_FACETS: readonly CategoryFacet[] = [
  {
    id: "wheelchairAccessible",
    type: "toggle",
    placement: "panel",
    tag: "wheelchair",
    categoryIds: HOURS_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "designated", "limited"],
  },
  {
    id: "outdoorSeating",
    type: "toggle",
    placement: "panel",
    tag: "outdoor_seating",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    // The value may name the kind of seating.
    matchValues: [
      "yes",
      "only",
      "sidewalk",
      "street",
      "parklet",
      "pedestrian_zone",
      "terrace",
      "patio",
      "veranda",
      "balcony",
      "roof",
      "garden",
      "beach",
    ],
  },
  {
    id: "takeaway",
    type: "toggle",
    placement: "panel",
    tag: "takeaway",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
  },
  {
    id: "delivery",
    type: "toggle",
    placement: "panel",
    tag: "delivery",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
  },
  {
    id: "wifi",
    type: "toggle",
    placement: "panel",
    tag: "internet_access",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["wlan", "wifi", "yes"],
  },
  {
    id: "vegetarian",
    type: "toggle",
    placement: "panel",
    tag: "diet:vegetarian",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
    group: "dietary",
  },
  {
    id: "vegan",
    type: "toggle",
    placement: "panel",
    tag: "diet:vegan",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
    group: "dietary",
  },
  {
    id: "halal",
    type: "toggle",
    placement: "panel",
    tag: "diet:halal",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
    group: "dietary",
  },
  {
    id: "kosher",
    type: "toggle",
    placement: "panel",
    tag: "diet:kosher",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
    group: "dietary",
  },
  {
    id: "glutenFree",
    type: "toggle",
    placement: "panel",
    tag: "diet:gluten_free",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
    matchValues: ["yes", "only"],
    group: "dietary",
  },
  {
    id: "cuisine",
    type: "multi",
    placement: "panel",
    tag: "cuisine",
    categoryIds: FOOD_FILTER_CATEGORY_IDS,
  },
  {
    id: "speciality",
    type: "multi",
    placement: "panel",
    tag: "healthcare:speciality",
    categoryIds: new Set(["doctors", "dentists", "hospitals"]),
  },
  {
    id: "sport",
    type: "multi",
    placement: "panel",
    tag: "sport",
    categoryIds: new Set(["gyms"]),
  },
  {
    id: "brand",
    type: "multi",
    placement: "panel",
    tag: "brand:wikidata",
    // A chip can be generated from a network: or operator: identity (see
    // firstBrandIdentity/brandOptions below), not just brand:wikidata, so
    // filtering has to union all three keys or selecting that chip would
    // filter against a tag the place never carried and return nothing.
    tags: BRAND_QID_KEYS,
    // A chain can appear under any category, so this facet isn't scoped by
    // categoryIds. The panel offers it when there are multiple current brands
    // or a selection must remain removable after panning.
    categoryIds: new Set<string>(),
    allCategories: true,
  },
];

const TOGGLE_MATCH_SETS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  CATEGORY_FACETS.filter((f) => f.type === "toggle" && f.matchValues).map((f) => [
    f.id,
    new Set(f.matchValues),
  ]),
);

/** Facets offered for a given category, in registry order. */
export function facetsForCategory(categoryId: string | null | undefined): CategoryFacet[] {
  if (!categoryId) return [];
  return CATEGORY_FACETS.filter((f) => f.allCategories || f.categoryIds.has(categoryId));
}

/** True when the facet's selection is active. */
function isActive(selection: string[] | undefined): boolean {
  return (selection?.length ?? 0) > 0;
}

/**
 * True when the facet's choices are values of its OSM tag, named by its id. A
 * `brand` choice is a Wikidata id instead, named by {@link brandOptions}.
 */
export function isTagValueFacet(facet: Pick<CategoryFacet, "id" | "type">): boolean {
  return facet.type === "multi" && facet.id !== "brand";
}

function hasMatchingRawToken(raw: string, allowed: ReadonlySet<string>): boolean {
  if (!raw.includes(";")) {
    const trimmed = raw.trim();
    return trimmed.length > 0 && allowed.has(trimmed);
  }
  let start = 0;
  while (start <= raw.length) {
    const sep = raw.indexOf(";", start);
    const trimmed = (sep < 0 ? raw.slice(start) : raw.slice(start, sep)).trim();
    if (trimmed.length > 0 && allowed.has(trimmed)) return true;
    if (sep < 0) break;
    start = sep + 1;
  }
  return false;
}

type ActiveFacetMatcher =
  | {
      readonly kind: "toggle";
      readonly tag: string;
      readonly matchSet: ReadonlySet<string> | undefined;
    }
  | {
      readonly kind: "multi";
      readonly id: string;
      readonly isTagValue: boolean;
      readonly tag: string;
      readonly tags: readonly string[] | undefined;
      readonly selectedSet: ReadonlySet<string>;
    };

/**
 * Filters results against the active facet selections. A `toggle` facet keeps
 * places with one of its `matchValues` in the tag; a `multi` facet keeps
 * places whose (`;`-separated) tag values intersect the selected values. Multiple
 * active facets are ANDed together.
 */
export function applyFacetFilters(
  results: CategoryPlace[],
  selections: Record<string, string[]>,
): CategoryPlace[] {
  const active: ActiveFacetMatcher[] = [];
  for (const f of CATEGORY_FACETS) {
    const selected = selections[f.id];
    if (!isActive(selected)) continue;
    if (f.type === "toggle") {
      active.push({
        kind: "toggle",
        tag: f.tag,
        matchSet: TOGGLE_MATCH_SETS.get(f.id),
      });
    } else {
      active.push({
        kind: "multi",
        id: f.id,
        isTagValue: isTagValueFacet(f),
        tag: f.tag,
        tags: f.tags,
        selectedSet: new Set(selected),
      });
    }
  }
  if (active.length === 0) return results;

  const filtered: CategoryPlace[] = [];
  for (let i = 0; i < results.length; i++) {
    const place = results[i];
    if (!place) continue;
    const osmTags = place.osmTags;
    if (!osmTags) continue;
    let matched = true;
    for (let j = 0; j < active.length; j++) {
      const matcher = active[j];
      if (!matcher) continue;
      if (matcher.kind === "toggle") {
        const raw = osmTags[matcher.tag];
        if (!raw || !matcher.matchSet || !hasMatchingRawToken(raw, matcher.matchSet)) {
          matched = false;
          break;
        }
      } else if (!matcher.tags) {
        const raw = osmTags[matcher.tag];
        if (
          !raw ||
          !(matcher.isTagValue
            ? hasMatchingOsmListValue(matcher.id, raw, matcher.selectedSet)
            : hasMatchingRawToken(raw, matcher.selectedSet))
        ) {
          matched = false;
          break;
        }
      } else {
        let keyMatched = false;
        for (let k = 0; k < matcher.tags.length; k++) {
          const tagKey = matcher.tags[k];
          if (!tagKey) continue;
          const raw = osmTags[tagKey];
          if (!raw) continue;
          if (
            matcher.isTagValue
              ? hasMatchingOsmListValue(matcher.id, raw, matcher.selectedSet)
              : hasMatchingRawToken(raw, matcher.selectedSet)
          ) {
            keyMatched = true;
            break;
          }
        }
        if (!keyMatched) {
          matched = false;
          break;
        }
      }
    }
    if (matched) filtered.push(place);
  }
  return filtered;
}

/** The facet's distinct values in the result set, sorted (for the multi-select). */
export function facetOptions(
  facet: Pick<CategoryFacet, "id" | "type" | "tag">,
  results: readonly CategoryPlace[],
): string[] {
  const values = new Set<string>();
  const tag = facet.tag;
  const tagValue = isTagValueFacet(facet);
  for (let i = 0; i < results.length; i++) {
    const raw = results[i]?.osmTags?.[tag];
    if (!raw) continue;
    if (tagValue) {
      collectOsmListValues(facet.id, raw, values);
    } else if (!raw.includes(";")) {
      const trimmed = raw.trim();
      if (trimmed) values.add(trimmed);
    } else {
      let start = 0;
      while (start <= raw.length) {
        const sep = raw.indexOf(";", start);
        const trimmed = (sep < 0 ? raw.slice(start) : raw.slice(start, sep)).trim();
        if (trimmed) values.add(trimmed);
        if (sep < 0) break;
        start = sep + 1;
      }
    }
  }
  return [...values].sort();
}

/**
 * Distinct brands in the result set with their counts, most common first.
 *
 * Walks the same {@link firstBrandIdentity} precedence chain the map markers
 * use (`brand:wikidata` > `network:wikidata` > `operator:wikidata`), so a
 * chain that only tags `network:wikidata` or `operator:wikidata` (as EV
 * charging networks typically do) still gets a chip.
 *
 * The display name prefers `osmTags.brand`, then `osmTags.operator`: whichever
 * matched key produced the QID, the plain-text field closest to what a user
 * typed is the more recognisable label than a bare "Q…" id.
 */
export function brandOptions(
  results: readonly CategoryPlace[],
): { qid: string; name: string; count: number }[] {
  const byQid = new Map<string, { name: string; count: number }>();
  for (const place of results) {
    const identity = firstBrandIdentity(place.osmTags);
    if (!identity) continue;
    const existing = byQid.get(identity.qid);
    if (existing) {
      existing.count += 1;
    } else {
      const name = place.osmTags?.brand ?? place.osmTags?.operator ?? identity.qid;
      byQid.set(identity.qid, { name, count: 1 });
    }
  }
  return [...byQid.entries()]
    .map(([qid, v]) => ({ qid, name: v.name, count: v.count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// Reverse lookup: OSM tag value (e.g. "fast_food") → the first category id whose
// CATEGORY_FILTERS list claims it. Lets a free-text search reuse a category's
// facet config. Built once at module load.
const VALUE_TO_CATEGORY: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [categoryId, filters] of Object.entries(CATEGORY_FILTERS)) {
    for (const { value, tags } of filters) {
      // A bank with an ATM is still a bank.
      if (!tags && !(value in map)) map[value] = categoryId;
    }
  }
  return map;
})();

/**
 * Infer the dominant category of a result set by majority of OSM category
 * values, so a free-text search can reuse that category's facet filters (e.g.
 * "McDonald's" → mostly fast_food → "restaurants"). Returns null when no
 * results map to a known category.
 */
export function detectDominantCategory(results: readonly CategoryPlace[]): string | null {
  const counts = new Map<string, number>();
  for (const p of results) {
    const id = p.category ? VALUE_TO_CATEGORY[p.category] : undefined;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      best = id;
    }
  }
  return best;
}
