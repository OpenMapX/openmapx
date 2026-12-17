import type { BrandSuggestResponse } from "../../../types/brand";
import type { AutocompleteResult } from "../../../types/geocoding";
import type { PresetMatch } from "../../../types/presetMatch";
import { mergeAutocompleteSuggestions } from "../../searchSuggestion";
import { brandSuggestionRows, presetSuggestionRows } from "../../suggestionRanking";
import type { EvalCase } from "./cases";

export type CaseFixture =
  | { suggestions: AutocompleteResult[] }
  | {
      autocomplete: AutocompleteResult[];
      aggregate: AutocompleteResult[];
      brands: BrandSuggestResponse["matches"];
      presets: PresetMatch[];
    };

/** Replay older split recordings at the server boundary. New captures are already merged. */
export function recordedSuggestions(fixture: CaseFixture, c: EvalCase) {
  if ("suggestions" in fixture) return fixture.suggestions;
  return mergeAutocompleteSuggestions(
    [
      ...fixture.aggregate,
      ...fixture.autocomplete,
      ...brandSuggestionRows(fixture.brands, ""),
      ...presetSuggestionRows(fixture.presets, ""),
    ],
    { query: c.query, proximity: c.center, zoom: c.zoom },
  ).slice(0, 20);
}
