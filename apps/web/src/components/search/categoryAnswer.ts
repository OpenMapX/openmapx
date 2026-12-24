import type { AutocompleteResult, FoundWhere, LngLat } from "@openmapx/core";
import { normalizeSearchTerm } from "@openmapx/core";
import type { SearchArea } from "@/lib/launchExplore";

/** The area a category row searches, when it is not the one on the map. */
export const searchArea = Symbol("searchArea");
export type CategoryAnswerRow = AutocompleteResult & { [searchArea]?: SearchArea };

/** Half the width of the map that a phone still shows beside the results. */
const VISIBLE_HALF_PIXELS = 80;

/**
 * The radius to search in, kept so small that the map is at least at
 * `minZoom` when it shows all of it. Data sources answer nothing below theirs:
 * parking spaces are only listed from zoom 12, a whole city is not.
 */
function radiusAtZoom(radiusMetres: number, [, lat]: LngLat, minZoom = 0): number {
  const metresPerPixel = (78_271.5 * Math.cos((lat * Math.PI) / 180)) / 2 ** minZoom;
  return Math.min(radiusMetres, VISIBLE_HALF_PIXELS * metresPerPixel);
}

/** The address of a place without its name, which the row it stands in already shows. */
function addressBeyondName({ label, sublabel }: AutocompleteResult): string | undefined {
  return sublabel?.startsWith(`${label}, `) ? sublabel.slice(label.length + 2) : sublabel;
}

/**
 * The row for "Apotheke in Köln": the category, searched at the place. It
 * counts as named by the text in full, since every word typed is accounted for.
 */
export function categoryAnswerRow({
  query,
  category,
  found,
  label,
  sublabel,
}: {
  query: string;
  category: { id: string; iconPath?: string; minZoom?: number };
  /** The place to search at; the area on the map without one. */
  found: FoundWhere | null;
  label: string;
  sublabel: string;
}): CategoryAnswerRow {
  const place = found?.row;
  return {
    id: `category-${category.id}`,
    type: "category",
    label,
    sublabel: (place && addressBeyondName(place)) ?? sublabel,
    iconPath: category.iconPath,
    searchMatch: { kind: "explicit_alias", value: label, normalized: normalizeSearchTerm(query) },
    ...(found && place?.coordinates
      ? {
          [searchArea]: {
            coordinates: place.coordinates,
            radiusMetres: radiusAtZoom(found.radiusMetres, place.coordinates, category.minZoom),
          },
          // The row shows where the place is, so it credits who said so.
          provider: place.provider,
          contributors: place.contributors,
          sourceIds: place.sourceIds,
        }
      : {}),
  };
}
