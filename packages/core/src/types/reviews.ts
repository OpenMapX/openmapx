import type { Attribution } from "@openmapx/mobility-core/attribution";

export interface ReviewSubject {
  /** Latitude, WGS84. */
  lat: number;
  /** Longitude, WGS84. */
  lng: number;
  /** Canonical place name — used in the Mangrove geo-URI query string. */
  name: string;
  /** Optional stable OSM reference (e.g. "node/12345") — passed to providers as metadata. */
  osmId?: string;
}

export interface ReviewAggregate {
  /** Exact supplier receipts captured when this aggregate was acquired. [] is authoritative. */
  contributors?: readonly Attribution[];
  /** Total number of reviews (including opinion-only and edits). */
  count: number;
  /** Reviews with a numeric rating; absent when a provider cannot report this sample size. */
  ratedCount?: number;
  /** How many reviews include opinion text. */
  opinionCount: number;
  /** Reviews with rating >= 50 (recommend). */
  positiveCount: number;
  /** Reviews confirmed by other users (positive maresi replies). */
  confirmedCount: number;
  /** Aggregate quality score, 0..100 (Mangrove's normalized rating). */
  quality: number;
  /** Mean of the reviews' stars (up to 5); 0 when no review has a rating. */
  stars: number;
  /**
   * `ReviewProvider.id` (= manifest `sourceId`, e.g. "mangrove") of the provider
   * that produced this aggregate. Tagged by the orchestrator so the UI credits
   * only the review source whose data is shown, not every installed provider.
   */
  source?: string;
}

export interface ReviewAuthor {
  /** Stable public-key identifier (PEM of the ECDSA P-256 key). */
  kid: string;
  /** Optional self-reported nickname. */
  nickname?: string;
}

export interface ReviewImage {
  src: string;
  label?: string;
}

export type ReviewAction = "edit" | "delete" | "report_abuse" | "equivalence";

export interface ReviewMetadata {
  /** OSM element reference (e.g. "way/1234" or "node/56/7"). */
  osmId?: string;
  /** URL/ID of the client app that produced the review. */
  clientId?: string;
  /** One of "business" | "family" | "couple" | "friends" | "solo". */
  experienceContext?: string;
  /** Affiliation disclosure. */
  isAffiliated?: boolean;
  /** SPDX license for the review content. */
  license?: "CC-BY-4.0" | "CC-BY-SA-4.0";
}

export interface Review {
  /** Exact supplier receipts captured when this review was acquired. [] is authoritative. */
  contributors?: readonly Attribution[];
  /** Unique id = the review's JWT signature segment. */
  id: string;
  subject: ReviewSubject;
  /** Raw rating as stored (0..100). UI should prefer `stars`. */
  rating?: number;
  /** Rating in stars (up to 5; one star is a stored rating of 0). */
  stars?: number;
  /** Free-form text (max 1000 chars). */
  opinion?: string;
  images?: ReviewImage[];
  author: ReviewAuthor;
  /** ISO timestamp derived from payload.iat. */
  createdAt: string;
  /** Non-null when this review is an edit/delete/report of another. */
  action?: ReviewAction;
  /** If `action` targets another review, that review's id (= signature). */
  targetId?: string;
  metadata?: ReviewMetadata;
  /**
   * `ReviewProvider.id` (= manifest `sourceId`, e.g. "mangrove") of the provider
   * that returned this review. Tagged by the orchestrator so the UI credits only
   * the review source(s) whose data is shown, not every installed provider.
   */
  source?: string;
}

/** A pluggable review source. */
export interface ReviewProvider {
  readonly id: string;
  readonly name: string;
  /**
   * The aggregate is computed from the reviews (a mean rating, counts) rather
   * than read from the source, so its credit says the data was derived.
   */
  readonly aggregateComputed?: boolean;
  getReviews(
    subject: ReviewSubject,
    options?: { signal?: AbortSignal; strict?: boolean },
  ): Promise<Review[]>;
  getAggregate(
    subject: ReviewSubject,
    options?: { signal?: AbortSignal; strict?: boolean },
  ): Promise<ReviewAggregate>;
  /** Forwards a pre-signed JWT to the upstream review store. */
  submit?(signedJwt: string): Promise<{ id: string }>;
  /** Uploads an image and returns an absolute URL referencing it. */
  uploadImage?(file: Blob, filename: string): Promise<{ src: string }>;
}
