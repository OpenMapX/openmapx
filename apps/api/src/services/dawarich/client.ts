import {
  SafeFetchHttpError,
  type SafeFetchJsonOptions,
  type SafeJsonResponse,
  safeFetchJsonResponse,
} from "@openmapx/core/server";
import { ZodError, type z } from "zod";
import {
  currentUserSchema,
  type DawarichCurrentUser,
  type DawarichSettings,
  type DawarichTimelineResponse,
  type DawarichTrackFeatureCollection,
  settingsSchema,
  timelineResponseSchema,
  tracksFeatureCollectionSchema,
} from "./contracts";
import { DAWARICH_LIMITS, type DawarichLimits } from "./limits";

export type FetchJsonResponse = <T>(
  url: string,
  options: SafeFetchJsonOptions,
) => Promise<SafeJsonResponse<T>>;

export type DawarichRange = { startAt: string; endAt: string };
export type DawarichErrorKind =
  | "unauthorized"
  | "forbidden"
  | "unsupported"
  | "rate_limited"
  | "unavailable"
  | "invalid_response"
  | "page_limit";

export class DawarichClientError extends Error {
  readonly kind: DawarichErrorKind;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    kind: DawarichErrorKind,
    status: number | null = null,
    retryAfterSeconds: number | null = null,
  ) {
    super(`Dawarich request failed: ${kind}`);
    this.name = "DawarichClientError";
    this.kind = kind;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface DawarichClientOptions {
  baseUrl: string;
  apiKey: string;
  allowPrivateHosts?: string[];
  limits?: Partial<DawarichLimits>;
  fetchJsonResponse?: FetchJsonResponse;
}

export interface DawarichTracksPage {
  data: DawarichTrackFeatureCollection;
  pagination: { currentPage: number; totalPages: number; totalCount: number };
}

export interface DawarichTracksPageOptions {
  /**
   * The Plan 018 default rejects aggregate totals beyond the configured day
   * caps. The day assembler opts into validated current pages so it can retain
   * a bounded partial result and stop at its own page/feature limits.
   */
  overflowMode?: "reject" | "bounded-partial";
}

function normalizeBaseUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DawarichClientError("invalid_response");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new DawarichClientError("invalid_response");
  }
  return new URL(parsed.origin);
}

function mapHttpError(error: SafeFetchHttpError): DawarichClientError {
  const kind: DawarichErrorKind =
    error.status === 401
      ? "unauthorized"
      : error.status === 403
        ? "forbidden"
        : error.status === 404
          ? "unsupported"
          : error.status === 429
            ? "rate_limited"
            : error.status >= 500
              ? "unavailable"
              : "invalid_response";
  return new DawarichClientError(kind, error.status, error.retryAfterSeconds);
}

function parseIntegerHeader(headers: Headers, name: string): number | null {
  const value = headers.get(name);
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Dawarich leaves out what lies in a user's privacy zones only for clients that ask. */
const PRIVACY_ZONES = { mask_privacy_zones: "true" };

export class DawarichClient {
  private readonly baseUrl: URL;
  private readonly apiKey: string;
  private readonly allowPrivateHosts: string[];
  private readonly limits: DawarichLimits;
  private readonly fetchJsonResponse: FetchJsonResponse;

  constructor(options: DawarichClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.allowPrivateHosts = options.allowPrivateHosts ?? [];
    this.limits = { ...DAWARICH_LIMITS, ...options.limits };
    this.fetchJsonResponse = options.fetchJsonResponse ?? safeFetchJsonResponse;
  }

  async getCurrentUser(): Promise<DawarichCurrentUser> {
    return this.request(
      "/api/v1/users/me",
      currentUserSchema,
      this.limits.timelineOrSettingsMaxBytes,
    );
  }

  async getSettings(): Promise<DawarichSettings> {
    return this.request("/api/v1/settings", settingsSchema, this.limits.timelineOrSettingsMaxBytes);
  }

  /** Dawarich answers in the user's current distance unit and names it in each day's summary. */
  async getTimeline(range: DawarichRange): Promise<DawarichTimelineResponse> {
    return this.request(
      "/api/v1/timeline",
      timelineResponseSchema,
      this.limits.timelineOrSettingsMaxBytes,
      {
        start_at: range.startAt,
        end_at: range.endAt,
        ...PRIVACY_ZONES,
      },
    );
  }

  async getTracksPage(
    range: DawarichRange,
    page: number,
    options: DawarichTracksPageOptions = {},
  ): Promise<DawarichTracksPage> {
    if (!Number.isInteger(page) || page < 1 || page > this.limits.maxTrackPages) {
      throw new DawarichClientError("page_limit");
    }
    const result = await this.requestWithResponse(
      "/api/v1/tracks",
      tracksFeatureCollectionSchema,
      this.limits.tracksPageMaxBytes,
      ["application/json", "application/geo+json"],
      {
        start_at: range.startAt,
        end_at: range.endAt,
        page: String(page),
        per_page: String(this.limits.tracksPerPage),
        ...PRIVACY_ZONES,
      },
    );
    const currentPage = parseIntegerHeader(result.headers, "x-current-page");
    const totalPages = parseIntegerHeader(result.headers, "x-total-pages");
    const totalCount = parseIntegerHeader(result.headers, "x-total-count");
    if (currentPage === null || totalPages === null || totalCount === null) {
      throw new DawarichClientError("invalid_response");
    }
    const featureCount = result.data.features.length;
    if (totalCount === 0) {
      if (currentPage !== 1 || page !== 1 || totalPages !== 0 || featureCount !== 0) {
        throw new DawarichClientError("invalid_response");
      }
      return { data: result.data, pagination: { currentPage, totalPages, totalCount } };
    }
    const expectedTotalPages = Math.ceil(totalCount / this.limits.tracksPerPage);
    if (
      currentPage !== page ||
      currentPage < 1 ||
      currentPage > totalPages ||
      totalPages !== expectedTotalPages
    ) {
      throw new DawarichClientError("invalid_response");
    }
    if (
      options.overflowMode !== "bounded-partial" &&
      (totalPages > this.limits.maxTrackPages || totalCount > this.limits.maxTrackFeaturesPerDay)
    ) {
      throw new DawarichClientError("page_limit");
    }
    const expectedFeatureCount =
      page === expectedTotalPages
        ? totalCount - this.limits.tracksPerPage * (expectedTotalPages - 1)
        : this.limits.tracksPerPage;
    // The total also counts the tracks that lie wholly inside a privacy zone and are left out.
    if (featureCount > expectedFeatureCount) {
      throw new DawarichClientError("invalid_response");
    }
    return { data: result.data, pagination: { currentPage, totalPages, totalCount } };
  }

  private request<T extends z.ZodType>(
    path: string,
    schema: T,
    maxBytes: number,
    query?: Record<string, string>,
  ): Promise<z.infer<T>> {
    return this.requestWithResponse(path, schema, maxBytes, ["application/json"], query).then(
      (result) => result.data,
    );
  }

  private async requestWithResponse<T extends z.ZodType>(
    path: string,
    schema: T,
    maxBytes: number,
    acceptedContentTypes: string[],
    query?: Record<string, string>,
  ): Promise<SafeJsonResponse<z.infer<T>>> {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const options: SafeFetchJsonOptions = {
      headers: { Accept: "application/json", Authorization: `Bearer ${this.apiKey}` },
      allowPrivateHosts: this.allowPrivateHosts,
      allowedRedirectHosts: [this.baseUrl.hostname],
      allowedRedirectOrigin: this.baseUrl.origin,
      maxRedirects: this.limits.maxRedirects,
      timeoutMs: this.limits.requestTimeoutMs,
      maxBytes,
      acceptedContentTypes,
    };
    try {
      const response = await this.fetchJsonResponse<unknown>(url.toString(), options);
      // After a redirect that dropped the parameter or added another value, the answer can hold
      // what it should leave out.
      if (
        url.searchParams.has("mask_privacy_zones") &&
        new URL(response.finalUrl).searchParams.getAll("mask_privacy_zones").join() !== "true"
      )
        throw new DawarichClientError("invalid_response");
      return { ...response, data: schema.parse(response.data) };
    } catch (error) {
      if (error instanceof DawarichClientError) throw error;
      if (error instanceof SafeFetchHttpError) throw mapHttpError(error);
      if (error instanceof ZodError) throw new DawarichClientError("invalid_response");
      throw new DawarichClientError("unavailable");
    }
  }
}
