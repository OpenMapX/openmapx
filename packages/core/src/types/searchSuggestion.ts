import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { AutocompleteResult } from "./geocoding";
import type { LngLat } from "./geometry";
import type { Ids } from "./identified";

export type SearchMatchKind =
  | "authoritative_code"
  | "explicit_reference"
  | "explicit_alias"
  | "name"
  /**
   * A name spelled close to the text but not as typed: "neuschwanstien" for
   * Neuschwanstein. The value is the name as it should be spelled.
   */
  | "near_name"
  /** A loose tag the source attaches (OurAirports keywords: city names, "restaurant"), not a name. */
  | "keyword"
  | "generated_acronym";

export interface SearchSuggestionMatch {
  kind: SearchMatchKind;
  value: string;
  normalized: string;
  namespace?: string;
}

export interface SearchSuggestion extends AutocompleteResult {
  coordinates: LngLat;
  ids?: Ids;
  searchMatch: SearchSuggestionMatch;
  importance: number;
  provider: string;
  contributingProviders?: string[];
}

export interface SearchSuggestionQuery {
  query: string;
  lang: string;
  proximity?: LngLat;
  zoom?: number;
  /** Known viewport country for brand ranking. */
  country?: string;
  limit: number;
}

export interface SearchSuggestionProviderResult {
  suggestions: SearchSuggestion[];
  attributions: Attribution[];
  /** Geocoder and catalog rows without specialist match or coordinate requirements. */
  autocomplete?: AutocompleteResult[];
  freshnessSeconds: number;
}

export interface SearchSuggestionsResponse {
  suggestions: AutocompleteResult[];
  attributions: Attribution[];
  partial: boolean;
}
