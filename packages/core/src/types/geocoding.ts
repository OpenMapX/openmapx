import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import type { AddressEvidence, DirectOsmReference } from "./address";
import type { BrandPresence, BrandSummary } from "./brand";
import type { BBox, LngLat } from "./geometry";
import type { Ids } from "./identified";
import type { SearchIntent } from "./search";
import type { SearchSuggestionMatch } from "./searchSuggestion";

export interface SearchResult extends ContributingRecord {
  /** Address matching addressEvidence, separate from the search display label. */
  address?: string;
  ids?: Ids;
  addressEvidence?: AddressEvidence;
  directOsmReference?: DirectOsmReference;
  fieldContributors?: FieldContributors;
  id: string;
  label: string;
  /** Primary place name without address or administrative context, when available. */
  name?: string;
  /** Provider-reported matched names, distinct from the primary name. */
  aliases?: string[];
  /** Settlement names containing the place; excludes broad administrative regions. */
  localities?: string[];
  coordinates: LngLat;
  /** [west, south, east, north] extent of the place, when the geocoder knows it. */
  boundingBox?: BBox;
  type: "address" | "poi" | "street" | "region";
  confidence: number;
  /** Raw category string from the geocoding provider (e.g. "transit_station", "railway/station"). */
  rawCategory?: string;
  /**
   * Integration ID of the geocoder that actually produced this result (e.g.
   * "geocoding-maptiler"). Tagged by the orchestrator so attribution can credit
   * the served provider rather than every geocoder in the configured chain.
   * See `integrations/geocoding/orchestrator.ts`.
   */
  provider?: string;
  /**
   * Manifest `sourceId`s of the backend that answered, set by a provider that
   * can talk to several (e.g. self-hosted Photon vs Komoot's public instance)
   * so attribution credits only that one. Absent otherwise.
   */
  sourceIds?: string[];
}

export interface ReverseGeocodingResult extends ContributingRecord {
  addressEvidence?: AddressEvidence;
  sourceIds?: string[];
  address: string;
  city: string;
  /** Integration ID of the geocoder that produced this result (see `SearchResult.provider`). */
  provider?: string;
}

export interface AutocompleteResult extends ContributingRecord {
  /** Address matching addressEvidence, separate from the search display label. */
  address?: string;
  addressEvidence?: AddressEvidence;
  directOsmReference?: DirectOsmReference;
  fieldContributors?: FieldContributors;
  id: string;
  /**
   * The place id a row opens when it is not the row's own id: a labelled
   * place's stored place id, or its `label:` handle when it has none.
   */
  placeId?: string;
  label: string;
  sublabel?: string;
  coordinates?: LngLat;
  /** [west, south, east, north] extent of the place, when the geocoder knows it. */
  boundingBox?: BBox;
  type:
    | "address"
    | "poi"
    | "street"
    | "region"
    | "category"
    | "transit_stop"
    | "labeled_place"
    | "nlp_search"
    | "brand"
    | "recent_search"
    | "text_search";
  /** SVG path `d` attribute for the icon (used for category suggestions). */
  iconPath?: string;
  /** iD preset icon key (e.g. "maki-ice-cream", "temaki-helicopter").
   *  When present, render via PresetIcon instead of iconPath. */
  presetIconKey?: string;
  /** Catalogued chain behind this suggestion (only when type is "brand"). */
  brand?: BrandSummary;
  /** Whether the chain operates in the map's country (only when type is "brand"). */
  brandPresence?: BrandPresence;
  /** Full transit stop data (only when type is "transit_stop"). */
  transitStop?: TransitStop;
  /** Raw category string from the geocoding provider (e.g. "railway/station", "highway/bus_stop"). */
  rawCategory?: string;
  /** Label key for labeled places (e.g. "home", "work", or custom). */
  labelKey?: string;
  /** Parsed intent, present only when type is "nlp_search". */
  nlpIntent?: SearchIntent;
  /** External identities used to conflate the same place across providers. */
  ids?: Ids;
  /** Evidence explaining why this suggestion matched the current query. */
  searchMatch?: SearchSuggestionMatch;
  /** Provider-normalized prominence in the inclusive range 0–1. */
  importance?: number;
  /**
   * How widely known the place is, 0–1, from evidence beyond the provider's
   * own ranking: how many Wikipedia language editions cover it, or OSM's
   * `importance` and World Heritage tags. Unlike `importance`, which some
   * providers set by category alone, ranking takes it at face value.
   */
  fame?: number;
  /** All providers retained when equivalent suggestions are conflated. */
  contributingProviders?: string[];
  /**
   * Manifest `sourceId`s of the backend that answered, set by a provider that
   * can talk to several (e.g. self-hosted Photon vs Komoot's public instance)
   * so attribution credits only that one; unioned when suggestions are
   * conflated. Absent otherwise.
   */
  sourceIds?: string[];
  /**
   * Integration ID of the geocoder that actually produced this suggestion (e.g.
   * "geocoding-photon"). Tagged by the orchestrator so attribution can credit
   * the served provider rather than every geocoder in the configured chain.
   * See `integrations/geocoding/orchestrator.ts`.
   */
  provider?: string;
}
