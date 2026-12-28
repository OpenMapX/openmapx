/** Tags mappers use side by side for one thing, each with the one that names it here. */
const SYNONYMS: Readonly<Record<string, ReadonlyMap<string, string>>> = {
  cuisine: new Map([
    ["coffee", "coffee_shop"],
    ["dumplings", "dumpling"],
    ["friture", "fries"],
    ["noodles", "noodle"],
    ["oriental", "middle_eastern"],
  ]),
  speciality: new Map([
    ["anaesthesiology", "anaesthetics"],
    ["counselling", "counseling"],
    ["dentist", "dentistry"],
    ["dermatovenereology", "dermatology"],
    ["ear_nose_throat", "otolaryngology"],
    ["family_medicine", "general"],
    ["immunization", "vaccination"],
    ["kinesitherapy", "physiotherapy"],
    ["maternity", "obstetrics"],
    ["nuclear_medicine", "nuclear"],
    ["oriental_medicine", "traditional_chinese_medicine"],
    ["otorhinolaryngology", "otolaryngology"],
    ["palliative_medicine", "palliative"],
    ["psychotherapist", "psychotherapy"],
    ["sports_medicine", "sports"],
    ["stomatology", "dentistry"],
  ]),
  sport: new Map([
    ["dance", "dancing"],
    ["exercise", "fitness"],
  ]),
};

/** Values that say nothing about the place. */
const PLACEHOLDERS: ReadonlySet<string> = new Set([
  "?",
  "fixme",
  "n/a",
  "na",
  "no",
  "none",
  "not_applicable",
  "null",
  "tbd",
  "todo",
  "undefined",
  "unknown",
  "yes",
]);

/**
 * The things a `;`-separated tag names, each once and as the value they are named and
 * filtered under: `("cuisine", "noodles; Soup;unknown")` → ["noodle", "soup"].
 */
export function osmListValues(kind: string, raw: string | undefined): string[] {
  const values = (raw ?? "")
    .split(";")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value && !PLACEHOLDERS.has(value));
  return [...new Set(values.map((value) => SYNONYMS[kind]?.get(value) ?? value))];
}
