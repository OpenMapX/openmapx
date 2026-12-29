import { normalizeSearchTerm } from "@openmapx/core";
import { buildChipOverlapSet } from "./chip-overlap";
import { buildChipTranslations, type ChipTranslation } from "./chip-translations";
import { ENABLED_LANGS, type EnabledLang, loadPresetIndex, resolveLang } from "./loader";
import { canonicalTagSet, searchPresets } from "./matcher";
import { presetNamed } from "./named-presets";
import type { PresetIndexEntry, PresetMatch } from "./types";

let cachedIndex: ReturnType<typeof loadPresetIndex> | undefined;
let cachedPresetMap: Map<string, PresetIndexEntry> | undefined;
let cachedSuppress: Set<string> | undefined;

function getIndex() {
  if (!cachedIndex) cachedIndex = loadPresetIndex(ENABLED_LANGS);
  return cachedIndex;
}

function getPresetMap(): Map<string, PresetIndexEntry> {
  if (!cachedPresetMap) {
    const enSlice = getIndex().get("en") ?? [];
    cachedPresetMap = new Map(enSlice.map((e) => [e.presetId, e]));
  }
  return cachedPresetMap;
}

function getSuppress() {
  if (!cachedSuppress) cachedSuppress = buildChipOverlapSet();
  return cachedSuppress;
}

/**
 * The presets a text may mean, best first. One it names in full, in either
 * language and by an everyday word as well, comes before those it only starts.
 */
export function suggestPresets(q: string, lang: string | undefined, limit: number): PresetMatch[] {
  const max = Math.min(Math.max(limit, 1), 20);
  const matches = searchPresets(getIndex(), {
    q,
    lang: resolveLang(lang),
    limit: max,
    suppressTagSets: getSuppress(),
  });
  const named = namedMatch(q, resolveLang(lang));
  if (!named) return matches;
  return [named, ...matches.filter(({ id }) => id !== named.id)].slice(0, max);
}

function namedMatch(q: string, lang: EnabledLang): PresetMatch | undefined {
  const id = presetNamed(normalizeSearchTerm(q));
  const preset = getIndex()
    .get(lang)
    ?.find(({ presetId }) => presetId === id);
  if (!preset || getSuppress().has(canonicalTagSet(preset.tags))) return undefined;
  return {
    id: preset.presetId,
    name: preset.displayName,
    iconKey: preset.icon,
    tags: { ...preset.tags },
    matchedOn: "alias",
    matchedValue: q.trim(),
  };
}

export function getPresetById(presetId: string): { tags: Record<string, string> } | undefined {
  const entry = getPresetMap().get(presetId);
  return entry ? { tags: { ...entry.tags } } : undefined;
}

// Bounded by ENABLED_LANGS: keys are the narrowed `EnabledLang` type, so the
// cache cannot grow unbounded even if upstream callers pass arbitrary strings.
const cachedChipTranslations = new Map<EnabledLang, Record<string, ChipTranslation>>();

export function getChipTranslations(lang: string | undefined): Record<string, ChipTranslation> {
  const lookupLang = resolveLang(lang);
  const cached = cachedChipTranslations.get(lookupLang);
  if (cached) return cached;
  const slice = getIndex().get(lookupLang) ?? getIndex().get("en") ?? [];
  const result = buildChipTranslations(slice);
  cachedChipTranslations.set(lookupLang, result);
  return result;
}

export type { ChipTranslation } from "./chip-translations";
// Curated OSM editor policy. Kept deliberately separate from the search API
// above: an editor safety rule must never move a place-search result.
export {
  EDITOR_FIELD_IDS,
  EDITOR_LANGS,
  loadEditorIndex,
  resolveEditorLang,
} from "./editor-loader";
export {
  ADDRESS_COMPONENT_KEYS,
  buildEditableFieldModel,
  CURATED_FIELD_KEYS,
  getEditablePreset,
  inferEditableWayGeometry,
  matchEditablePreset,
  previewCategoryTransition,
  suggestEditablePresets,
} from "./editor-policy";
export type {
  CategoryTagChange,
  CategoryTagReplacement,
  CategoryTransition,
  CategoryTransitionRejection,
  EditableAddressComponent,
  EditableAddressEntry,
  EditableAddressField,
  EditableCategoryField,
  EditableChoiceField,
  EditableFieldDescriptor,
  EditableFieldDisabledReason,
  EditableFieldModel,
  EditableFieldName,
  EditablePresetMatch,
  EditablePresetSummary,
  EditablePresetUnsupportedReason,
  EditableTextField,
  EditorFieldEntry,
  EditorIndex,
  EditorLang,
  EditorPresetEntry,
  EditorPresetText,
  OsmEditorGeometry,
} from "./editor-types";
export { cuisineNamed, presetNamed } from "./named-presets";
export type {
  SemanticCategoryDocument,
  SemanticCategoryLanguage,
} from "./semantic-category-catalog";
export { buildSemanticCategoryCatalog } from "./semantic-category-catalog";
export { getCategoryLabel, getExactTagLabel, getPresetLabel, getTagLabel } from "./tag-labels";
export type { PresetMatch } from "./types";
