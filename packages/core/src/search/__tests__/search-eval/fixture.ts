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

/** Legacy specialist rows were already merged and capped. Replay the remaining merge with the wire bias. */
export function recordedSuggestions(fixture: CaseFixture, c: EvalCase) {
  if ("suggestions" in fixture) return fixture.suggestions;
  return mergeAutocompleteSuggestions(
    [
      ...fixture.aggregate,
      ...fixture.autocomplete,
      ...brandSuggestionRows(fixture.brands, ""),
      ...presetSuggestionRows(fixture.presets, ""),
    ],
    {
      query: c.query.trim(),
      proximity: [Number(c.center[0].toFixed(2)), Number(c.center[1].toFixed(2))],
      zoom: Math.floor(c.zoom),
    },
  ).slice(0, 20);
}
