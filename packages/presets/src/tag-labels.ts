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
  "Christliche Kirche": "Kirche",
  "Eisenbahn-Station": "Bahnhof",
  Gefängnisanlage: "Gefängnis",
  Hochschulgelände: "Hochschule",
  Kindergartengelände: "Kindergarten",
  Klostergelände: "Kloster",
  "Jüdische Synagoge": "Synagoge",
  Kraftwerksgelände: "Kraftwerk",
  "Muslimische Moschee": "Moschee",
  Parken: "Parkplatz",
  Schulgelände: "Schule",
  Universitätsgelände: "Universität",
};

/** What the schema says twice: "Muslim Mosque". */
const EDITOR_PREFIX = /^Christian (?=Church$)|^Jewish (?=Synagogue$)|^Muslim (?=Mosque$)/u;

/** What the places of a preset are, in the given language or English. */
export function getPresetLabel(presetId: string, lang?: string): string | undefined {
  const known = resolveLang(lang);
  const name = (getTranslations(known)[presetId] ?? getTranslations("en")[presetId])?.name;
  const label = name?.replace(EDITOR_NOTES, "").replace(EDITOR_PREFIX, "");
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
 * sport, what a vending machine sells, who worships at a place, whether
 * recycling means a centre or a container, or the tag that is named after the
 * kind, as `information=guidepost` is for `tourism=information`.
 */
export function getExactTagLabel(
  key: string,
  value: string,
  osmTags: Readonly<Record<string, string>>,
  lang?: string,
): string {
  const details = [osmTags[value], osmTags.sport, osmTags.vending, osmTags.religion];
  const kinds = [
    ...details.map((detail) => `${value}/${detail}`),
    `${value}_${osmTags.recycling_type}`,
  ];
  const exact = kinds.find((kind) => {
    const preset = getRawPresets()[`${key}/${kind}`];
    return preset && Object.entries(preset.tags).every(([k, v]) => osmTags[k] === v);
  });
  return getTagLabel(key, exact ?? value, lang);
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
  if (!main) return undefined;
  return getExactTagLabel(main.key, main.value, { [main.key]: main.value, ...main.tags }, lang);
}
