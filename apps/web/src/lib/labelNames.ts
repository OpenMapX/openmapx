/**
 * Ordered tile property keys to check when picking a feature's primary label name.
 * `name:latin` precedes underscore `name_<lang>` keys because OpenMapTiles servers
 * pre-populate `name_de`/`name_en` with the raw local `name` when no translation
 * exists, which would otherwise mask the Latin transliteration. Underscore keys
 * stay in the chain for sources (such as ambient places) that only publish them.
 */
export function labelNameKeys(locale: string): string[] {
  const base = locale.split("-")[0] || locale;
  const colonLanguages = base !== locale ? [locale, base] : [locale];
  const keys = [
    ...colonLanguages.map((language) => `name:${language}`),
    "name:latin",
    `name_${base}`,
    "name",
  ];
  return [...new Set(keys)];
}

/** The name in the local script, which the map shows beneath the primary one, or alone without one. */
export const LOCAL_SCRIPT_NAME_KEY = "name:nonlatin";

/** Resolve a feature's displayed primary name using the same fallback order as map labels. */
export function resolveLabelName(
  properties: Record<string, unknown> | null | undefined,
  locale?: string,
): string | null {
  if (!properties) return null;
  if (locale) {
    for (const key of labelNameKeys(locale)) {
      const value = properties[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
    return null;
  }
  const name = properties.name;
  return typeof name === "string" && name.length > 0 ? name : null;
}
