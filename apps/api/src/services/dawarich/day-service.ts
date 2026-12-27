import type { PersonalTimelineDayV1 } from "@openmapx/core";
import {
  type PersonalTimelineRequestLabels,
  recordPersonalTimelineRequest,
} from "../metrics/index.js";
import {
  DawarichClient,
  DawarichClientError,
  type DawarichClientOptions,
  type DawarichRange,
  type DawarichTracksPage,
} from "./client.js";
import {
  type DecryptedTimelineConnection,
  metricOutcome,
  TimelineConnectionError,
  type TimelineConnectionSnapshot,
  timelineConnectionService,
} from "./connection-service.js";
import type {
  DawarichSettings,
  DawarichTimelineDay,
  DawarichTimelineResponse,
  DawarichTrackFeatureCollection,
} from "./contracts.js";
import { computeDawarichDayRange } from "./day-range.js";
import { DAWARICH_LIMITS } from "./limits.js";
import { normalizeDawarichDay } from "./normalize.js";

type TimelineDayClient = Pick<DawarichClient, "getSettings" | "getTimeline" | "getTracksPage">;
type TimelineDayClientFactory = (options: DawarichClientOptions) => TimelineDayClient;

export interface TimelineDayConnectionService {
  decryptConnectionCredential(userId: string): Promise<DecryptedTimelineConnection>;
  updateReadMetadata(
    userId: string,
    snapshot: TimelineConnectionSnapshot,
    metadata: { timeZone: string; distanceUnit: string | null },
  ): Promise<TimelineConnectionSnapshot | null>;
  recordReadSuccess(userId: string, snapshot: TimelineConnectionSnapshot): Promise<boolean>;
  recordReadFailure(
    userId: string,
    snapshot: TimelineConnectionSnapshot,
    failureKind: "credential_invalid" | "transient",
  ): Promise<void>;
}

export interface TimelineDayServiceOptions {
  connectionService?: TimelineDayConnectionService;
  clientFactory?: TimelineDayClientFactory;
  metricNow?: () => number;
  recordMetric?: (labels: PersonalTimelineRequestLabels, latencyMs: number) => void;
}

function mapRequiredError(error: unknown): TimelineConnectionError {
  if (error instanceof TimelineConnectionError) return error;
  if (!(error instanceof DawarichClientError)) {
    return new TimelineConnectionError("TIMELINE_UPSTREAM_UNAVAILABLE");
  }
  switch (error.kind) {
    case "unauthorized":
      return new TimelineConnectionError("TIMELINE_CREDENTIAL_INVALID");
    case "forbidden":
      return new TimelineConnectionError("TIMELINE_PLAN_RESTRICTED");
    case "unsupported":
      return new TimelineConnectionError("TIMELINE_INSTANCE_UNSUPPORTED");
    case "rate_limited":
      return new TimelineConnectionError("TIMELINE_RATE_LIMITED", error.retryAfterSeconds);
    case "unavailable":
      return new TimelineConnectionError("TIMELINE_UPSTREAM_UNAVAILABLE");
    case "invalid_response":
    case "page_limit":
      return new TimelineConnectionError("TIMELINE_RESPONSE_INVALID");
  }
}

async function throwRequiredError(
  connectionService: TimelineDayConnectionService,
  userId: string,
  snapshot: TimelineConnectionSnapshot,
  error: unknown,
): Promise<never> {
  const mapped = mapRequiredError(error);
  const failureKind =
    mapped.code === "TIMELINE_CREDENTIAL_INVALID"
      ? "credential_invalid"
      : mapped.code === "TIMELINE_UPSTREAM_UNAVAILABLE"
        ? "transient"
        : null;
  if (failureKind) await connectionService.recordReadFailure(userId, snapshot, failureKind);
  throw mapped;
}

function emptyDay(date: string, distanceUnit: string): DawarichTimelineDay {
  return {
    date,
    summary: {
      total_distance: 0,
      distance_unit: distanceUnit,
      places_visited: 0,
      time_moving_minutes: 0,
      time_stationary_minutes: 0,
    },
    entries: [],
  };
}

/** The requested day, or null when Dawarich split the requested interval into other days. */
function selectDay(
  response: DawarichTimelineResponse,
  date: string,
  distanceUnit: string,
): DawarichTimelineDay | null {
  const [day] = response.days;
  if (!day) return emptyDay(date, distanceUnit);
  return response.days.length === 1 && day.date === date ? day : null;
}

interface TracksResult {
  tracks: DawarichTrackFeatureCollection;
  unavailable: boolean;
  pageLimitReached: boolean;
}

const DAWARICH_TRACK_PAGE_CONCURRENCY = 6;

function pageFeatures(page: DawarichTracksPage): DawarichTrackFeatureCollection["features"] {
  return page.data.features;
}

export class TimelineDayService {
  private readonly connectionService: TimelineDayConnectionService;
  private readonly clientFactory: TimelineDayClientFactory;
  private readonly metricNow: () => number;
  private readonly recordMetric: (labels: PersonalTimelineRequestLabels, latencyMs: number) => void;

  constructor(options: TimelineDayServiceOptions = {}) {
    this.connectionService = options.connectionService ?? timelineConnectionService;
    this.clientFactory =
      options.clientFactory ?? ((clientOptions) => new DawarichClient(clientOptions));
    this.metricNow = options.metricNow ?? (() => performance.now());
    this.recordMetric = options.recordMetric ?? recordPersonalTimelineRequest;
  }

  async getPersonalTimelineDay(userId: string, date: string): Promise<PersonalTimelineDayV1> {
    const startedAt = this.metricNow();
    let mode: "external" | "managed" = "external";
    try {
      const result = await this.getPersonalTimelineDayUnmetered(userId, date, (resolvedMode) => {
        mode = resolvedMode;
      });
      this.recordMetric(
        {
          mode,
          operation: "day",
          outcome: result.warnings.length > 0 ? "partial" : "ok",
        },
        this.metricNow() - startedAt,
      );
      return result;
    } catch (error) {
      this.recordMetric(
        { mode, operation: "day", outcome: metricOutcome(error) },
        this.metricNow() - startedAt,
      );
      throw error;
    }
  }

  private async getPersonalTimelineDayUnmetered(
    userId: string,
    date: string,
    captureMode: (mode: "external" | "managed") => void,
  ): Promise<PersonalTimelineDayV1> {
    const credential = await this.connectionService.decryptConnectionCredential(userId);
    captureMode(credential.mode);
    let snapshot = credential.connectionSnapshot;
    const client = this.clientFactory({
      baseUrl: credential.upstreamBaseUrl,
      apiKey: credential.apiKey,
      allowPrivateHosts: credential.allowPrivateHosts,
    });

    let timeZone = credential.timeZone.trim();
    let distanceUnit = credential.distanceUnit?.trim() || "";
    if (!timeZone || !distanceUnit) {
      ({ timeZone, distanceUnit } = await this.readSettings(client, userId, snapshot));
      snapshot = await this.saveSettings(userId, snapshot, { timeZone, distanceUnit });
    }

    let { range, timeline } = await this.fetchTimeline(client, userId, snapshot, date, timeZone);
    let day = selectDay(timeline, date, distanceUnit);
    if (!day) {
      // Dawarich splits days in its own time zone, which may have changed since it was saved here.
      const current = await this.readSettings(client, userId, snapshot);
      if (current.timeZone !== timeZone) {
        ({ timeZone, distanceUnit } = current);
        ({ range, timeline } = await this.fetchTimeline(client, userId, snapshot, date, timeZone));
        day = selectDay(timeline, date, distanceUnit);
        // Only a time zone that gave a day replaces the saved one.
        if (day) snapshot = await this.saveSettings(userId, snapshot, current);
      }
    }
    if (!day) throw new TimelineConnectionError("TIMELINE_RESPONSE_INVALID");

    const trackResult = await this.fetchTracks(client, range);
    const normalized = normalizeDawarichDay({
      day,
      selectedDate: date,
      timeZone,
      distanceUnit: day.summary.distance_unit,
      tracks: trackResult.tracks,
      trackFetchFailed: trackResult.unavailable,
      acceptedPartialTrackPageLimit: trackResult.pageLimitReached,
    });
    const successRecorded = await this.connectionService.recordReadSuccess(userId, snapshot);
    if (!successRecorded) {
      throw new TimelineConnectionError("TIMELINE_UPSTREAM_UNAVAILABLE");
    }
    return normalized;
  }

  private async readSettings(
    client: TimelineDayClient,
    userId: string,
    snapshot: TimelineConnectionSnapshot,
  ): Promise<{ timeZone: string; distanceUnit: string }> {
    let settings: DawarichSettings["settings"];
    try {
      ({ settings } = await client.getSettings());
    } catch (error) {
      return throwRequiredError(this.connectionService, userId, snapshot, error);
    }
    const timeZone = settings.timezone.trim();
    if (!timeZone) throw new TimelineConnectionError("TIMELINE_RESPONSE_INVALID");
    return { timeZone, distanceUnit: settings.maps?.distance_unit.trim() || "km" };
  }

  private async saveSettings(
    userId: string,
    snapshot: TimelineConnectionSnapshot,
    settings: { timeZone: string; distanceUnit: string },
  ): Promise<TimelineConnectionSnapshot> {
    const updated = await this.connectionService.updateReadMetadata(userId, snapshot, settings);
    if (!updated) throw new TimelineConnectionError("TIMELINE_UPSTREAM_UNAVAILABLE");
    return updated;
  }

  private async fetchTimeline(
    client: TimelineDayClient,
    userId: string,
    snapshot: TimelineConnectionSnapshot,
    date: string,
    timeZone: string,
  ): Promise<{ range: DawarichRange; timeline: DawarichTimelineResponse }> {
    let range: DawarichRange;
    try {
      const { startAt, endAt } = computeDawarichDayRange(date, timeZone);
      range = { startAt, endAt };
    } catch {
      throw new TimelineConnectionError("TIMELINE_RESPONSE_INVALID");
    }
    try {
      return { range, timeline: await client.getTimeline(range) };
    } catch (error) {
      return throwRequiredError(this.connectionService, userId, snapshot, error);
    }
  }

  private async fetchTracks(
    client: TimelineDayClient,
    range: DawarichRange,
  ): Promise<TracksResult> {
    const features: DawarichTrackFeatureCollection["features"] = [];
    if (DAWARICH_LIMITS.maxTrackPages < 1) {
      return {
        tracks: { type: "FeatureCollection", features },
        unavailable: false,
        pageLimitReached: true,
      };
    }

    const applyPage = (result: DawarichTracksPage): TracksResult | null => {
      const pageItems = pageFeatures(result);
      const remaining = DAWARICH_LIMITS.maxTrackFeaturesPerDay - features.length;
      const accepted = pageItems.slice(0, Math.max(0, remaining));
      features.push(...accepted);
      if (accepted.length < pageItems.length) {
        return {
          tracks: { type: "FeatureCollection", features },
          unavailable: false,
          pageLimitReached: true,
        };
      }
      if (
        result.pagination.totalPages === 0 ||
        result.pagination.currentPage >= result.pagination.totalPages
      ) {
        return {
          tracks: { type: "FeatureCollection", features },
          unavailable: false,
          pageLimitReached: false,
        };
      }
      return null;
    };

    const pageErrorResult = (error: unknown): TracksResult => ({
      tracks: { type: "FeatureCollection", features },
      unavailable: !(error instanceof DawarichClientError && error.kind === "page_limit"),
      pageLimitReached: error instanceof DawarichClientError && error.kind === "page_limit",
    });

    let firstPage: DawarichTracksPage;
    try {
      firstPage = await client.getTracksPage(range, 1, { overflowMode: "bounded-partial" });
    } catch (error) {
      return pageErrorResult(error);
    }

    const firstDone = applyPage(firstPage);
    if (firstDone) return firstDone;

    let targetEndPage = Math.min(firstPage.pagination.totalPages, DAWARICH_LIMITS.maxTrackPages);
    let nextPage = 2;

    while (nextPage <= targetEndPage) {
      const waveEnd = Math.min(nextPage + DAWARICH_TRACK_PAGE_CONCURRENCY - 1, targetEndPage);
      const wavePages: number[] = [];
      for (let page = nextPage; page <= waveEnd; page += 1) {
        wavePages.push(page);
      }

      const settled = await Promise.allSettled(
        wavePages.map(async (page) =>
          client.getTracksPage(range, page, { overflowMode: "bounded-partial" }),
        ),
      );

      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          return pageErrorResult(outcome.reason);
        }
        const done = applyPage(outcome.value);
        if (done) return done;
        targetEndPage = Math.min(
          outcome.value.pagination.totalPages,
          DAWARICH_LIMITS.maxTrackPages,
        );
      }

      nextPage = waveEnd + 1;
    }

    return {
      tracks: { type: "FeatureCollection", features },
      unavailable: false,
      pageLimitReached: true,
    };
  }
}

export const timelineDayService = new TimelineDayService();

export function getPersonalTimelineDay(
  userId: string,
  date: string,
): Promise<PersonalTimelineDayV1> {
  return timelineDayService.getPersonalTimelineDay(userId, date);
}
