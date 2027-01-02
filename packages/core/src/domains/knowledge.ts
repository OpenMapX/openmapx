import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";
import type { RequestJsonScope } from "../http/requestJsonScope";
import type { AddressEvidence } from "../types/address";
import type { LngLat } from "../types/geometry";
import type { Ids } from "../types/identified";
import type { AirportInfo, PlaceFact, PlacePhoto, PlaceProvenance } from "../types/place";

export interface KnowledgeResult extends ContributingRecord {
  /** Exact captured suppliers for each scalar or externalIds.<key>. */
  fieldContributors?: FieldContributors;
  photos?: PlacePhoto[];
  description?: string;
  wikipediaExtract?: string;
  /** Integration ID(s) that supplied the Wikipedia extract. */
  wikipediaExtractSource?: string | string[];
  wikipediaUrl?: string;
  facts?: PlaceFact[];
  externalIds?: Record<string, string>;
  /** OurAirports-derived structured airport detail (runways, frequencies, navaids). */
  airport?: AirportInfo;
  /** Brand identity (name + optional Wikidata Q-id). */
  brand?: { name: string; wikidata?: string };
  /** Multilingual name variants keyed by BCP-47 language tag. */
  names?: Record<string, string>;
  /** Contact phone supplied by a source: fills a gap when the base place lacks one. */
  phone?: string;
  /** Contact email supplied by a source: fills a gap when the base place lacks one. */
  email?: string;
  /** Contact website/homepage supplied by a source: fills a gap when the base place lacks one. */
  website?: string;
  /** Social-profile URLs (e.g. Facebook/Instagram) supplied by a source. */
  socials?: string[];
  /** Formatted street address supplied by a source. */
  address?: string;
  addressEvidence?: AddressEvidence;
  city?: string;
  countryCode?: string;
  provenance?: PlaceProvenance[];
}

/**
 * Optional non-tag context passed to `KnowledgeProvider.lookup`. Used by sources
 * that need spatial fallbacks (e.g. matching an airport terminal building to
 * its parent aerodrome when the terminal doesn't carry IATA/ICAO tags itself).
 */
export interface KnowledgeContext {
  coordinates?: LngLat;
  name?: string;
  /** All known external identifiers for the place (used for link-first GERS lookup). */
  ids?: Ids;
  /** Optional card-photo lookup: report transport failures and skip unrelated lookups. */
  cardPhoto?: boolean;
  signal?: AbortSignal;
  /**
   * Request-local acquisition scope owned by the caller for one full place
   * enrichment. A provider may route identical, uncancelled public JSON through
   * it; it never carries source permission, so the provider still passes its own
   * policy and builds its own receipts. Absent for card-photo work. A provider
   * may use it while signalled only when `signal` is the scope's own signal.
   */
  jsonScope?: RequestJsonScope;
}

export interface KnowledgeProvider {
  readonly name: string;
  /**
   * The provider can return a photo of a place from its tags alone. It is then
   * also asked, with `cardPhoto` set, for the cards in result lists.
   */
  readonly cardPhotos?: boolean;
  lookup(
    osmTags: Record<string, string>,
    lang?: string,
    context?: KnowledgeContext,
  ): Promise<KnowledgeResult | null>;
}
