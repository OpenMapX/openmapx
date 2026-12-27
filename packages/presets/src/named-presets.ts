import { normalizeSearchTerm } from "@openmapx/core";
import { EDITOR_LANGS, loadEditorIndex } from "./editor-loader";
import { getTranslations, servedDish } from "./loader";

/**
 * Everyday words for kinds of place the schema names otherwise: it calls an
 * Eisdiele "Eisgeschäft". Its search terms do not help, since they are loose
 * hints that mostly name something else, such as "book" for libraries.
 */
const EVERYDAY_WORDS: Readonly<Record<string, readonly string[]>> = {
  // Not the shop for beans, which the schema calls a "Coffee Store".
  "amenity/cafe": ["coffee shop"],
  "amenity/car_wash": ["Waschanlage", "Waschstraße"],
  "amenity/fast_food": ["Imbiss"],
  "amenity/fast_food/fish_and_chips": ["fish and chips"],
  "amenity/fast_food/kebab": ["Döner", "Kebap"],
  "amenity/ice_cream": ["Eisdiele", "Eiscafé", "ice cream"],
  "amenity/restaurant/greek": ["Grieche"],
  "amenity/restaurant/indian": ["Inder"],
  "amenity/restaurant/italian": ["Italiener"],
  "amenity/restaurant/japanese": ["Japaner"],
  "amenity/restaurant/mexican": ["Mexikaner"],
  "amenity/theatre": ["theatre"],
  "craft/brewery": ["Brauerei", "brewery"],
  "landuse/cemetery": ["Friedhof"],
  "railway/station": ["Bahnhof"],
  "healthcare/physiotherapist": ["Physiotherapie", "physiotherapy"],
  "healthcare/psychotherapist": ["Psychologe", "Psychologin", "psychologist"],
  "leisure/miniature_golf": ["Minigolf", "mini golf"],
  "leisure/playground": ["Kinderspielplatz"],
  "leisure/pitch/soccer": ["Bolzplatz", "football pitch"],
  "leisure/pitch/table_tennis": ["Tischtennis", "table tennis"],
  "shop/butcher": ["Metzger", "Fleischerei"],
  "shop/clothes": ["Klamottenladen", "clothes shop"],
  "shop/doityourself": ["Baumarkt"],
  "shop/dry_cleaning": ["Reinigung", "dry cleaning"],
  "shop/electronics": ["Elektronikmarkt", "Elektromarkt"],
  "shop/florist": ["Blumenladen", "flower shop"],
  "shop/greengrocer": ["Gemüseladen"],
  "shop/massage": ["Massage"],
  "shop/mobile_phone": ["Handyladen"],
  "shop/shoes": ["Schuhladen"],
  "shop/stationery": ["Schreibwaren", "Schreibwarenladen"],
  "shop/tattoo": ["Tattoostudio", "tattoo studio"],
  "shop/toys": ["Spielzeugladen"],
  "tourism/attraction": ["Attraktion", "Sehenswürdigkeit", "attraction", "sight"],
  "tourism/information/office": ["Touristeninfo", "tourist information"],
};

/** Dishes people look for that name no restaurant preset. */
const DISHES: Readonly<Record<string, string>> = {
  burger: "burger",
  doner: "kebab",
  falafel: "falafel",
  kebab: "kebab",
  kebap: "kebab",
  tapas: "tapas",
};

/** Presets of places people go to, rather than of roads, rooms or fences. */
const PLACE_PRESET =
  /^(?:amenity|club|craft|emergency|healthcare|historic|leisure|man_made|natural|office|shop|tourism)\/|^(?:landuse\/cemetery|railway\/station)$/u;

/** Endings of plurals and of inflected adjectives. Umlauts are gone already: "Spielplätze". */
const ENDINGS = ["s", "es", "e", "n", "en", "er", "em", "nen"];
/** What is left of a shorter word is another word: "barn" is no bar. */
const MIN_STEM_LENGTH = 4;

interface NamedPresets {
  /** Preset ID by name. */
  presets: ReadonlyMap<string, string>;
  /** OSM cuisine by the word restaurants are named by. */
  cuisines: ReadonlyMap<string, string>;
}

let cached: NamedPresets | undefined;
function namedPresets(): NamedPresets {
  if (cached) return cached;
  const presets = new Map<string, string>();
  const cuisines = new Map(Object.entries(DISHES));
  const add = (presetId: string, text: string) => {
    const key = normalizeSearchTerm(text);
    for (const name of [key, key.replace(/ store$/u, " shop")])
      if (name && !presets.has(name)) presets.set(name, presetId);
  };
  for (const [presetId, words] of Object.entries(EVERYDAY_WORDS))
    for (const word of words) add(presetId, word);
  for (const [presetId, preset] of loadEditorIndex().presets) {
    const { searchable, deprecated, lifecycle, hasWildcardTags, geometry, tags } = preset;
    if (!PLACE_PRESET.test(presetId)) continue;
    if (!searchable || deprecated || lifecycle || hasWildcardTags) continue;
    if (!geometry.includes("point") && !geometry.includes("area")) continue;
    for (const lang of EDITOR_LANGS) {
      const { name = "", aliases = [] } = getTranslations(lang)[presetId] ?? {};
      add(presetId, servedDish(presetId, name) ?? "");
      for (const text of [name, ...(typeof aliases === "string" ? aliases.split("\n") : aliases)]) {
        add(presetId, text);
        // "Rathaus, Gemeindeamt" goes by either name, but "Fensterbauer/in" not by "in".
        for (const part of text.replace(/\(.*\)/u, "").split(/\s*[/,]\s*/u))
          if (/^\p{Lu}.*[^-]$/u.test(part)) add(presetId, part.trim());
      }
      // "Italienisches Restaurant" says what Italian food is called.
      const cuisine = /^(.+?)(?:es)? restaurant$/u.exec(normalizeSearchTerm(name))?.[1];
      if (cuisine && tags.cuisine) cuisines.set(cuisine, tags.cuisine);
    }
  }
  cached = { presets, cuisines };
  return cached;
}

function lookUp(names: ReadonlyMap<string, string>, phrase: string): string | undefined {
  const stems = ENDINGS.filter(
    (ending) => phrase.endsWith(ending) && phrase.length - ending.length >= MIN_STEM_LENGTH,
  ).map((ending) => phrase.slice(0, -ending.length));
  const forms = [phrase, phrase.replace(/s$/u, ""), phrase.replace(/ies$/u, "y"), ...stems];
  return forms.flatMap((form) => names.get(form) ?? [])[0];
}

/**
 * The preset a phrase names in full, in English or German, singular or plural:
 * "playground", "Spielplätze". The phrase is written as `normalizeSearchTerm`
 * leaves it.
 */
export function presetNamed(phrase: string): string | undefined {
  return lookUp(namedPresets().presets, phrase);
}

/** The OSM cuisine a word names: "italian" and "italienische" are `italian`, "Döner" is `kebab`. */
export function cuisineNamed(word: string): string | undefined {
  return lookUp(namedPresets().cuisines, word);
}
