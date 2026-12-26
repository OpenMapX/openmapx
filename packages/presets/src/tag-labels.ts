import { CATEGORY_FILTERS, POI_CATEGORY_KEYS } from "@openmapx/core";
import { capitalizeWords } from "@openmapx/mobility-core/capitalize-words";
import { getRawPresets, getTranslations, resolveLang } from "./loader";

/**
 * The schema names things for map editors. What only they need is left out:
 * "Hospital Grounds", "Train Station (Halt / Request)".
 */
const EDITOR_NOTES = / Grounds$| Counter$| \/ (?:-k|C)omplex$| \([^()]*\)$/u;

/** German names that describe the mapped area or its use rather than the place. */
const GERMAN_PLACE_NAMES: Record<string, string | undefined> = {
  "Bank-Filiale": "Bank",
  "Car Sharing Station": "Carsharing-Station",
  "Eisenbahn-Station": "Bahnhof",
  Gefängnisanlage: "Gefängnis",
  Hochschulgelände: "Hochschule",
  Kindergartengelände: "Kindergarten",
  Klostergelände: "Kloster",
  Kraftwerksgelände: "Kraftwerk",
  Parken: "Parkplatz",
  Schulgelände: "Schule",
  Universitätsgelände: "Universität",
};

/** What the places of a preset are, in the given language or English. */
export function getPresetLabel(presetId: string, lang?: string): string | undefined {
  const known = resolveLang(lang);
  const name = (getTranslations(known)[presetId] ?? getTranslations("en")[presetId])?.name;
  const label = name?.replace(EDITOR_NOTES, "");
  return label && ((known === "de" && GERMAN_PLACE_NAMES[label]) || label);
}

/** What an OSM tag says a place is, in the given language or English. */
export function getTagLabel(key: string, value: string, lang?: string): string {
  // "yes" says no more than the key, which has a name of its own.
  const [presetId, raw] = value === "yes" ? [key, key] : [`${key}/${value}`, value];
  return getPresetLabel(presetId, lang) ?? capitalizeWords(raw.replace(/_/g, " "));
}

/**
 * The same as exactly as the place's other tags allow: the pitch of a certain
 * sport, what a vending machine sells, or the tag that is named after the kind,
 * as `information=guidepost` is for `tourism=information`.
 */
export function getExactTagLabel(
  key: string,
  value: string,
  osmTags: Readonly<Record<string, string>>,
  lang?: string,
): string {
  const exact = [osmTags[value], osmTags.sport, osmTags.vending].find((detail) => {
    const preset = getRawPresets()[`${key}/${value}/${detail}`];
    return preset && Object.entries(preset.tags).every(([k, v]) => osmTags[k] === v);
  });
  return getTagLabel(key, exact ? `${value}/${exact}` : value, lang);
}

/**
 * The same for the category of a search result: the value of one of its OSM
 * tags, or the id of one of our own categories, which stands for its main tag.
 * Undefined for a category from elsewhere.
 */
export function getCategoryLabel(
  category: string,
  osmTags: Readonly<Record<string, string>> | undefined,
  lang?: string,
): string | undefined {
  const key = POI_CATEGORY_KEYS.find((candidate) => osmTags?.[candidate] === category);
  if (key && osmTags) return getExactTagLabel(key, category, osmTags, lang);
  const main = CATEGORY_FILTERS[category]?.[0];
  return main && getTagLabel(main.key, main.value, lang);
}
