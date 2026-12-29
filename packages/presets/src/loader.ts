import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { freezeCatalogueSlice } from "./matcher";
import type { PresetIndexEntry, RawPreset, RawTranslation } from "./types";

const require = createRequire(import.meta.url);

/** Languages whose translations we ship in the API. Extend when adding UI locales. */
export const ENABLED_LANGS = ["en", "de"] as const;
export type EnabledLang = (typeof ENABLED_LANGS)[number];

export function resolveLang(lang: string | undefined): EnabledLang {
  return lang && (ENABLED_LANGS as readonly string[]).includes(lang) ? (lang as EnabledLang) : "en";
}

function readJson<T>(specifier: string): T {
  const path = require.resolve(specifier);
  // A soft hyphen left in a translation ("The\u00ADa\u00ADter") would hide the word from the search.
  return JSON.parse(readFileSync(path, "utf8").replaceAll("\u00AD", "")) as T;
}

function normalize(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function normalizeAliases(aliases: string[] | string | undefined): string[] {
  if (!aliases) return [];
  // The schema's translation files store `aliases` as a newline-separated string,
  // not an array: accept both shapes defensively.
  const list = Array.isArray(aliases) ? aliases : aliases.split("\n");
  // Whole, not word by word: a "Mountain Hostel" is no hostel.
  return list.map((alias) => normalize(alias)).filter(Boolean);
}

function tokenizeTerms(terms: string[] | string | undefined): string[] {
  if (!terms) return [];
  const list = Array.isArray(terms) ? terms : terms.split(",");
  return list.map((t) => normalize(t)).filter(Boolean);
}

let cachedRawPresets: Record<string, RawPreset> | undefined;
/** The schema's presets by id. */
export function getRawPresets(): Record<string, RawPreset> {
  if (!cachedRawPresets) {
    cachedRawPresets = readJson<Record<string, RawPreset>>(
      "@openstreetmap/id-tagging-schema/dist/presets.min.json",
    );
  }
  return cachedRawPresets;
}

const cachedTranslations = new Map<string, Record<string, RawTranslation>>();
/**
 * The schema's names, aliases and terms by preset id; empty for a language it
 * lacks. The language becomes part of a path: resolve a caller's first.
 */
export function getTranslations(lang: string): Record<string, RawTranslation> {
  const cached = cachedTranslations.get(lang);
  if (cached) return cached;
  try {
    const file = readJson<{
      [lang: string]: { presets: { presets: Record<string, RawTranslation> } };
    }>(`@openstreetmap/id-tagging-schema/dist/translations/${lang}.json`);
    const map = file[lang]?.presets?.presets ?? {};
    cachedTranslations.set(lang, map);
    return map;
  } catch {
    cachedTranslations.set(lang, {});
    return {};
  }
}

/**
 * What fast food of a cuisine serves: "Pizza Fast Food" is "Pizza", and
 * "Chinesisches Fast Food" is "Chinesisch". The search looks for the dish
 * wherever it is served, since a pizzeria may be tagged as either kind.
 */
export function servedDish(presetId: string, name: string): string | undefined {
  if (!presetId.startsWith("amenity/fast_food/")) return undefined;
  return name.replace(/(?:es)? fast food$/iu, "");
}

function buildLangIndex(
  lang: string,
  enFallback: Record<string, RawTranslation>,
): PresetIndexEntry[] {
  const presets = getRawPresets();
  const langTranslations = lang === "en" ? enFallback : getTranslations(lang);

  const out: PresetIndexEntry[] = [];
  for (const [presetId, raw] of Object.entries(presets)) {
    if (raw.searchable === false) continue;
    const t = langTranslations[presetId] ?? {};
    const tEn = enFallback[presetId] ?? {};
    const nameSrc = t.name ?? tEn.name ?? presetId;
    const aliasesSrc = t.aliases ?? tEn.aliases ?? [];
    const termsSrc = t.terms ?? tEn.terms ?? "";
    const dish = servedDish(presetId, nameSrc);
    const { cuisine } = raw.tags;
    out.push({
      presetId,
      displayName: dish ?? nameSrc,
      normalizedName: normalize(dish ?? nameSrc),
      normalizedAliases: normalizeAliases(aliasesSrc),
      normalizedTerms: tokenizeTerms(termsSrc),
      tags: dish && cuisine ? { cuisine } : raw.tags,
      icon: raw.icon,
      matchScore: raw.matchScore ?? 1,
    });
  }
  return out;
}

/**
 * Build the full preset index for the given languages. English is always loaded
 * as the source-locale fallback; languages that lack a translation file produce
 * an index identical to English.
 */
export function loadPresetIndex(
  langs: readonly string[],
): Map<string, readonly PresetIndexEntry[]> {
  const enFallback = getTranslations("en");
  const index = new Map<string, readonly PresetIndexEntry[]>();
  for (const lang of langs) {
    index.set(lang, freezeCatalogueSlice(buildLangIndex(lang, enFallback)));
  }
  return index;
}
