import type { SafeJsonResponse } from "@openmapx/core/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  journeyEntryFixture,
  timelineDayFixture,
  timelineResponseFixture,
} from "../__fixtures__/timeline-day.js";
import { trackFeatureFixture, tracksPageFixture } from "../__fixtures__/tracks-page.js";
import {
  DawarichClient,
  DawarichClientError,
  type DawarichTracksPage,
  type FetchJsonResponse,
} from "../client.js";
import { TimelineConnectionError, type TimelineConnectionSnapshot } from "../connection-service.js";
import { TimelineDayService } from "../day-service.js";

const USER_ID = "user-day";
const SNAPSHOT: TimelineConnectionSnapshot = {
  id: "connection-day",
  credentialGeneration: "opaque-ciphertext-generation-a",
  timeZone: "Etc/UTC",
};
const REFRESHED_SNAPSHOT: TimelineConnectionSnapshot = {
  id: "connection-day",
  credentialGeneration: "opaque-ciphertext-generation-a",
  timeZone: "Europe/Berlin",
};

function credential(overrides: Record<string, unknown> = {}) {
  return {
    mode: "external" as const,
    publicOrigin: "https://timeline.example.test",
    upstreamBaseUrl: "https://timeline.example.test",
    hostname: "timeline.example.test",
    apiKey: "fixture-secret-key",
    timeZone: "Etc/UTC",
    distanceUnit: "km",
    allowPrivateHosts: [] as string[],
    connectionSnapshot: SNAPSHOT,
    ...overrides,
  };
}

function emptyTracksPage(): DawarichTracksPage {
  return {
    data: { type: "FeatureCollection" as const, features: [] },
    pagination: { currentPage: 1, totalPages: 0, totalCount: 0 },
  };
}

function trackFeatures(count: number, prefix: string) {
  return Array.from({ length: count }, (_, index) => ({
    ...trackFeatureFixture,
    properties: { id: `${prefix}-${index}` },
  }));
}

function trackIds(count: number, prefix: string) {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
}

function timelineWithTrackIds(ids: string[]) {
  return {
    days: [
      {
        ...timelineDayFixture,
        entries: ids.map((trackId) => ({ ...journeyEntryFixture, track_id: trackId })),
      },
    ],
  };
}

/** A one-day timeline over the given track ids, dated `date`. */
function datedTimelineWithTrackIds(ids: string[], date: string) {
  return { days: timelineWithTrackIds(ids).days.map((day) => ({ ...day, date })) };
}

function transportResponse<T>(data: T, headers: Record<string, string> = {}): SafeJsonResponse<T> {
  return {
    data,
    text: JSON.stringify(data),
    status: 200,
    headers: new Headers(headers),
    finalUrl: "https://timeline.example.test/api?mask_privacy_zones=true",
  };
}

function harness(
  connectionOverrides: Record<string, unknown> = {},
  serviceOverrides: Record<string, unknown> = {},
) {
  const connection = {
    decryptConnectionCredential: vi.fn(async () => credential()),
    updateReadMetadata: vi.fn(async () => REFRESHED_SNAPSHOT),
    recordReadSuccess: vi.fn(async () => true),
    recordReadFailure: vi.fn(async () => {}),
    ...connectionOverrides,
  };
  const client = {
    getSettings: vi.fn(async () => ({
      settings: { timezone: "Etc/UTC", maps: { distance_unit: "km" } },
      status: "success",
    })),
    getTimeline: vi.fn(async () => timelineResponseFixture),
    getTracksPage: vi.fn(
      async (
        _range: { startAt: string; endAt: string },
        _page: number,
      ): Promise<DawarichTracksPage> => emptyTracksPage(),
    ),
  };
  const clientOptions: unknown[] = [];
  const service = new TimelineDayService({
    connectionService: connection,
    clientFactory: (options) => {
      clientOptions.push(options);
      return client;
    },
    ...serviceOverrides,
  });
  return { service, connection, client, clientOptions };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("TimelineDayService", () => {
  it("records one aggregate partial outcome without date, user, host or credential labels", async () => {
    const recordMetric = vi.fn();
    const metricNow = vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(34);
    const { service, client } = harness({}, { recordMetric, metricNow });
    const partialTimeline = datedTimelineWithTrackIds(["fixture-partial-0"], "2026-03-29");
    client.getTimeline.mockResolvedValueOnce(partialTimeline);
    client.getTracksPage.mockRejectedValueOnce(new DawarichClientError("unavailable", 503));

    await service.getPersonalTimelineDay(USER_ID, "2026-03-29");

    expect(recordMetric).toHaveBeenCalledOnce();
    expect(recordMetric).toHaveBeenCalledWith(
      { mode: "external", operation: "day", outcome: "partial" },
      24,
    );
    const serialized = JSON.stringify(recordMetric.mock.calls);
    expect(serialized).not.toContain(USER_ID);
    expect(serialized).not.toContain("2026-03-29");
    expect(serialized).not.toContain("fixture-secret-key");
    expect(serialized).not.toContain("timeline.example.test");
  });

  it.each(["TIMELINE_NOT_CONNECTED", "TIMELINE_MANAGED_DISABLED"] as const)(
    "preserves connection error %s without creating an upstream client",
    async (code) => {
      const clientFactory = vi.fn();
      const connection = {
        decryptConnectionCredential: vi.fn(async () => {
          throw new TimelineConnectionError(code);
        }),
        updateReadMetadata: vi.fn(),
        recordReadSuccess: vi.fn(),
        recordReadFailure: vi.fn(),
      };
      const service = new TimelineDayService({ connectionService: connection, clientFactory });

      await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
        code,
      });
      expect(clientFactory).not.toHaveBeenCalled();
      expect(connection.recordReadSuccess).not.toHaveBeenCalled();
    },
  );

  it("uses exact timezone instants and records success against the connection snapshot", async () => {
    const { service, connection, client, clientOptions } = harness();

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(clientOptions).toEqual([
      {
        baseUrl: "https://timeline.example.test",
        apiKey: "fixture-secret-key",
        allowPrivateHosts: [],
      },
    ]);
    expect(client.getTimeline).toHaveBeenCalledWith({
      startAt: "2026-01-02T00:00:00Z",
      endAt: "2026-01-02T23:59:59.999999999Z",
    });
    expect(day).toMatchObject({ version: 1, date: "2026-01-02", timeZone: "Etc/UTC" });
    expect(connection.recordReadSuccess).toHaveBeenCalledWith(USER_ID, SNAPSHOT);
    expect(connection.recordReadFailure).not.toHaveBeenCalled();
  });

  it("refreshes missing settings once and carries the refreshed snapshot into success", async () => {
    const { service, connection, client } = harness({
      decryptConnectionCredential: vi.fn(async () =>
        credential({ timeZone: "", distanceUnit: null }),
      ),
    });
    client.getSettings.mockResolvedValueOnce({
      settings: { timezone: "Europe/Berlin", maps: { distance_unit: "mi" } },
      status: "success",
    });
    client.getTimeline.mockResolvedValueOnce({
      days: [
        {
          ...timelineDayFixture,
          date: "2026-03-29",
          summary: { ...timelineDayFixture.summary, distance_unit: "mi" },
        },
      ],
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-03-29");

    expect(client.getSettings).toHaveBeenCalledOnce();
    expect(connection.updateReadMetadata).toHaveBeenCalledWith(USER_ID, SNAPSHOT, {
      timeZone: "Europe/Berlin",
      distanceUnit: "mi",
    });
    expect(client.getTimeline).toHaveBeenCalledWith({
      startAt: "2026-03-28T23:00:00Z",
      endAt: "2026-03-29T21:59:59.999999999Z",
    });
    expect(day).toMatchObject({ timeZone: "Europe/Berlin", distanceUnit: "mi" });
    expect(connection.recordReadSuccess).toHaveBeenCalledWith(USER_ID, REFRESHED_SNAPSHOT);
  });

  it("aborts before reading old-source data when the connection switches during metadata refresh", async () => {
    const { service, connection, client } = harness({
      decryptConnectionCredential: vi.fn(async () =>
        credential({ timeZone: "", distanceUnit: null }),
      ),
      updateReadMetadata: vi.fn(async () => null),
    });

    await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
      code: "TIMELINE_UPSTREAM_UNAVAILABLE",
    });
    expect(connection.updateReadMetadata).toHaveBeenCalledWith(USER_ID, SNAPSHOT, {
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });
    expect(client.getTimeline).not.toHaveBeenCalled();
    expect(connection.recordReadSuccess).not.toHaveBeenCalled();
  });

  it("discards old-source data when the connection disconnects before final success CAS", async () => {
    const { service, connection, client } = harness({
      recordReadSuccess: vi.fn(async () => false),
    });

    await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
      code: "TIMELINE_UPSTREAM_UNAVAILABLE",
    });
    expect(client.getTimeline).toHaveBeenCalledOnce();
    expect(connection.recordReadSuccess).toHaveBeenCalledWith(USER_ID, SNAPSHOT);
  });

  it.each([
    { kind: "unauthorized", code: "TIMELINE_CREDENTIAL_INVALID", failure: "credential_invalid" },
    { kind: "unavailable", code: "TIMELINE_UPSTREAM_UNAVAILABLE", failure: "transient" },
  ] as const)(
    "records required settings $kind failures against the credential generation",
    async (testCase) => {
      const { service, connection, client } = harness({
        decryptConnectionCredential: vi.fn(async () => credential({ distanceUnit: null })),
      });
      client.getSettings.mockRejectedValueOnce(new DawarichClientError(testCase.kind));

      await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
        code: testCase.code,
      });
      expect(connection.recordReadFailure).toHaveBeenCalledWith(
        USER_ID,
        SNAPSHOT,
        testCase.failure,
      );
      expect(connection.recordReadSuccess).not.toHaveBeenCalled();
      expect(client.getTimeline).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "unauthorized", code: "TIMELINE_CREDENTIAL_INVALID", failure: "credential_invalid" },
    { kind: "forbidden", code: "TIMELINE_PLAN_RESTRICTED", failure: null },
    { kind: "unsupported", code: "TIMELINE_INSTANCE_UNSUPPORTED", failure: null },
    { kind: "rate_limited", code: "TIMELINE_RATE_LIMITED", failure: null, retry: 17 },
    { kind: "unavailable", code: "TIMELINE_UPSTREAM_UNAVAILABLE", failure: "transient" },
    { kind: "invalid_response", code: "TIMELINE_RESPONSE_INVALID", failure: null },
    { kind: "page_limit", code: "TIMELINE_RESPONSE_INVALID", failure: null },
  ] as const)("maps required timeline $kind failures to $code", async (testCase) => {
    const { service, connection, client } = harness();
    client.getTimeline.mockRejectedValueOnce(
      new DawarichClientError(testCase.kind, null, testCase.retry ?? null),
    );

    await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
      code: testCase.code,
      retryAfterSeconds: testCase.retry ?? null,
    });
    expect(connection.recordReadSuccess).not.toHaveBeenCalled();
    if (testCase.failure) {
      expect(connection.recordReadFailure).toHaveBeenCalledWith(
        USER_ID,
        SNAPSHOT,
        testCase.failure,
      );
    } else {
      expect(connection.recordReadFailure).not.toHaveBeenCalled();
    }
  });

  it("returns a normalized empty day when the required endpoint has no day", async () => {
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce({ days: [] });

    await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).resolves.toEqual({
      version: 1,
      date: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      summary: { totalDistance: 0, placesVisited: 0, movingMinutes: 0, stationaryMinutes: 0 },
      bounds: null,
      entries: [],
      map: {
        tracks: { type: "FeatureCollection", features: [] },
        visits: { type: "FeatureCollection", features: [] },
      },
      capabilities: { trackGeometry: false, elevation: false },
      warnings: [],
    });
  });

  it("combines every bounded tracks page with the required timeline", async () => {
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(
      timelineWithTrackIds([...trackIds(500, "fixture-page-1"), ...trackIds(1, "fixture-page-2")]),
    );
    client.getTracksPage
      .mockResolvedValueOnce({
        data: { ...tracksPageFixture, features: trackFeatures(500, "fixture-page-1") },
        pagination: { currentPage: 1, totalPages: 2, totalCount: 501 },
      })
      .mockResolvedValueOnce({
        data: { ...tracksPageFixture, features: trackFeatures(1, "fixture-page-2") },
        pagination: { currentPage: 2, totalPages: 2, totalCount: 501 },
      });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(client.getTracksPage).toHaveBeenCalledTimes(2);
    expect(day.map.tracks.features).toHaveLength(501);
    expect(day.capabilities.trackGeometry).toBe(true);
    expect(day.warnings).toEqual([]);
  });

  it("keeps validated geometry and warns when a later tracks page fails", async () => {
    const { service, connection, client } = harness();
    client.getTimeline.mockResolvedValueOnce(
      timelineWithTrackIds(trackIds(500, "fixture-partial")),
    );
    client.getTracksPage
      .mockResolvedValueOnce({
        data: { ...tracksPageFixture, features: trackFeatures(500, "fixture-partial") },
        pagination: { currentPage: 1, totalPages: 2, totalCount: 501 },
      })
      .mockRejectedValueOnce(new DawarichClientError("unavailable", 503));

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(day.map.tracks.features).toHaveLength(500);
    expect(day.warnings).toEqual(["TRACK_GEOMETRY_UNAVAILABLE"]);
    expect(connection.recordReadSuccess).toHaveBeenCalledWith(USER_ID, SNAPSHOT);
    expect(connection.recordReadFailure).not.toHaveBeenCalled();
  });

  it("keeps accepted pages and warns when the client reports the page cap", async () => {
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(timelineWithTrackIds(trackIds(500, "fixture-capped")));
    client.getTracksPage
      .mockResolvedValueOnce({
        data: { ...tracksPageFixture, features: trackFeatures(500, "fixture-capped") },
        pagination: { currentPage: 1, totalPages: 2, totalCount: 501 },
      })
      .mockRejectedValueOnce(new DawarichClientError("page_limit"));

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(day.map.tracks.features).toHaveLength(500);
    expect(day.warnings).toEqual(["PARTIAL_TRACK_PAGE_LIMIT"]);
  });

  it("retains 20 validated pages from the real client when aggregate totals exceed the cap", async () => {
    const ids = Array.from({ length: 20 }, (_, pageIndex) =>
      trackIds(500, `fixture-real-page-${pageIndex + 1}`),
    ).flat();
    const fetchJsonResponse = vi.fn(async (urlValue: string) => {
      const url = new URL(urlValue);
      if (url.pathname === "/api/v1/timeline") {
        return transportResponse(timelineWithTrackIds(ids));
      }
      if (url.pathname === "/api/v1/tracks") {
        const page = Number(url.searchParams.get("page"));
        return transportResponse(
          {
            type: "FeatureCollection" as const,
            features: trackFeatures(500, `fixture-real-page-${page}`),
          },
          {
            "x-current-page": String(page),
            "x-total-pages": "21",
            "x-total-count": "10001",
          },
        );
      }
      throw new Error("Unexpected request in fixture transport");
    }) as unknown as FetchJsonResponse;
    const connection = harness().connection;
    const service = new TimelineDayService({
      connectionService: connection,
      clientFactory: (options) => new DawarichClient({ ...options, fetchJsonResponse }),
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(day.map.tracks.features).toHaveLength(10_000);
    expect(day.warnings).toEqual(["PARTIAL_TRACK_PAGE_LIMIT"]);
    const trackUrls = vi
      .mocked(fetchJsonResponse)
      .mock.calls.map(([url]) => url)
      .filter((url) => new URL(url).pathname === "/api/v1/tracks");
    expect(trackUrls).toHaveLength(20);
    expect(trackUrls.at(-1)).toContain("page=20");
    expect(trackUrls.some((url) => url.includes("page=21"))).toBe(false);
  });

  it("fetches multi-page tracks in bounded concurrent waves and preserves ascending page order", async () => {
    const totalPages = 14;
    const allIds = Array.from({ length: totalPages }, (_, index) =>
      trackIds(2, `wave-page-${index + 1}`),
    ).flat();
    let inFlight = 0;
    let peakInFlight = 0;
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(timelineWithTrackIds(allIds));
    client.getTracksPage.mockImplementation(async (_range, page) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      // Resolve higher pages slightly earlier to prove ascending page-order assembly.
      await new Promise((resolve) => setTimeout(resolve, ((totalPages - page) % 6) * 5 + 5));
      inFlight -= 1;
      return {
        data: { ...tracksPageFixture, features: trackFeatures(2, `wave-page-${page}`) },
        pagination: { currentPage: page, totalPages, totalCount: totalPages * 2 },
      };
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(peakInFlight).toBe(6);
    expect(client.getTracksPage).toHaveBeenCalledTimes(totalPages);
    expect(day.warnings).toEqual([]);
    expect(day.map.tracks.features.map((f) => f.properties.id)).toEqual(
      allIds.map((id) => `journey-${id}`),
    );
  });

  it("retains only the validated prefix before the first failing page in a wave", async () => {
    const totalPages = 10;
    const allIds = Array.from({ length: totalPages }, (_, index) =>
      trackIds(2, `prefix-page-${index + 1}`),
    ).flat();
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(timelineWithTrackIds(allIds));
    client.getTracksPage.mockImplementation(async (_range, page) => {
      if (page === 4) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        throw new DawarichClientError("unavailable", 503);
      }
      if (page === 5) {
        throw new DawarichClientError("page_limit");
      }
      return {
        data: { ...tracksPageFixture, features: trackFeatures(2, `prefix-page-${page}`) },
        pagination: { currentPage: page, totalPages, totalCount: totalPages * 2 },
      };
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    // Wave 2 (pages 8..10) must never be requested after page 4 fails in wave 1.
    expect(client.getTracksPage).toHaveBeenCalledTimes(7);
    expect(day.warnings).toEqual(["TRACK_GEOMETRY_UNAVAILABLE"]);
    expect(day.map.tracks.features.map((f) => f.properties.id)).toEqual(
      [
        ...trackIds(2, "prefix-page-1"),
        ...trackIds(2, "prefix-page-2"),
        ...trackIds(2, "prefix-page-3"),
      ].map((id) => `journey-${id}`),
    );
  });

  it("stops between waves once the per-day feature cap is exceeded", async () => {
    const totalPages = 12;
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(
      timelineWithTrackIds([
        ...trackIds(2500, "cap-page-1"),
        ...trackIds(2500, "cap-page-2"),
        ...trackIds(2500, "cap-page-3"),
        ...trackIds(2500, "cap-page-4"),
        ...trackIds(500, "cap-page-5"),
      ]),
    );
    client.getTracksPage.mockImplementation(async (_range, page) => ({
      data: { ...tracksPageFixture, features: trackFeatures(2500, `cap-page-${page}`) },
      pagination: { currentPage: page, totalPages, totalCount: totalPages * 2500 },
    }));

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    // Page 5 exceeds 10_000 inside wave 1 ([2..7]), so wave 2 ([8..12]) must not run.
    expect(client.getTracksPage).toHaveBeenCalledTimes(7);
    expect(day.map.tracks.features).toHaveLength(10_000);
    expect(day.warnings).toEqual(["PARTIAL_TRACK_PAGE_LIMIT"]);
  });

  it("handles synchronous client throws inside a wave without leaking unhandled rejections", async () => {
    const totalPages = 5;
    const allIds = Array.from({ length: totalPages }, (_, index) =>
      trackIds(2, `sync-throw-page-${index + 1}`),
    ).flat();
    const { service, client } = harness();
    client.getTimeline.mockResolvedValueOnce(timelineWithTrackIds(allIds));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      client.getTracksPage.mockImplementation((_range, page) => {
        if (page === 1) {
          return Promise.resolve({
            data: { ...tracksPageFixture, features: trackFeatures(2, "sync-throw-page-1") },
            pagination: { currentPage: 1, totalPages, totalCount: totalPages * 2 },
          });
        }
        if (page === 2) {
          return new Promise((_resolve, reject) =>
            setTimeout(() => reject(new DawarichClientError("unavailable", 503)), 10),
          );
        }
        if (page === 3) {
          throw new DawarichClientError("unavailable", 500);
        }
        return Promise.resolve({
          data: { ...tracksPageFixture, features: trackFeatures(2, `sync-throw-page-${page}`) },
          pagination: { currentPage: page, totalPages, totalCount: totalPages * 2 },
        });
      });

      const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(unhandled).toEqual([]);
      expect(day.warnings).toEqual(["TRACK_GEOMETRY_UNAVAILABLE"]);
      expect(day.map.tracks.features.map((f) => f.properties.id)).toEqual(
        trackIds(2, "sync-throw-page-1").map((id) => `journey-${id}`),
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("degrades a real tracks page without an identifier instead of exposing its properties", async () => {
    const fetchJsonResponse = vi.fn(async (urlValue: string) => {
      const url = new URL(urlValue);
      if (url.pathname === "/api/v1/timeline") {
        return transportResponse(timelineResponseFixture);
      }
      if (url.pathname === "/api/v1/tracks") {
        return transportResponse(
          {
            type: "FeatureCollection" as const,
            features: [
              {
                ...trackFeatureFixture,
                properties: { device_id: "private-device" },
              },
            ],
          },
          { "x-current-page": "1", "x-total-pages": "1", "x-total-count": "1" },
        );
      }
      throw new Error("Unexpected request in fixture transport");
    }) as unknown as FetchJsonResponse;
    const connection = harness().connection;
    const service = new TimelineDayService({
      connectionService: connection,
      clientFactory: (options) => new DawarichClient({ ...options, fetchJsonResponse }),
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(day.map.tracks.features).toEqual([]);
    expect(day.warnings).toEqual(["TRACK_GEOMETRY_UNAVAILABLE"]);
    expect(JSON.stringify(day)).not.toContain("private-device");
  });

  describe("after the time zone changed in Dawarich", () => {
    const splitDay = {
      days: ["2026-01-02", "2026-01-03"].map((date) => ({ ...timelineDayFixture, date })),
    };

    it("reads the settings again, saves them and asks for the day once more", async () => {
      const { service, connection, client } = harness();
      client.getSettings.mockResolvedValueOnce({
        settings: { timezone: "Europe/Berlin", maps: { distance_unit: "mi" } },
        status: "success",
      });
      client.getTimeline.mockResolvedValueOnce(splitDay);

      const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

      expect(day).toMatchObject({ date: "2026-01-02", timeZone: "Europe/Berlin" });
      const range = { startAt: "2026-01-01T23:00:00Z", endAt: "2026-01-02T22:59:59.999999999Z" };
      expect(client.getTimeline).toHaveBeenCalledTimes(2);
      expect(client.getTimeline).toHaveBeenLastCalledWith(range);
      expect(client.getTracksPage).toHaveBeenCalledExactlyOnceWith(range, 1, expect.anything());
      expect(connection.updateReadMetadata).toHaveBeenCalledExactlyOnceWith(USER_ID, SNAPSHOT, {
        timeZone: "Europe/Berlin",
        distanceUnit: "mi",
      });
      expect(connection.recordReadSuccess).toHaveBeenCalledWith(USER_ID, REFRESHED_SNAPSHOT);
    });

    it.each([
      ["the day still does not match", "Europe/Berlin", 2],
      ["it is a name only Rails knows", "Pacific Time (US & Canada)", 1],
    ])("keeps the saved time zone when %s", async (_, timezone, requests) => {
      const { service, connection, client } = harness();
      client.getSettings.mockResolvedValueOnce({
        settings: { timezone, maps: { distance_unit: "km" } },
        status: "success",
      });
      client.getTimeline.mockResolvedValue(splitDay);

      await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
        code: "TIMELINE_RESPONSE_INVALID",
      });
      expect(client.getSettings).toHaveBeenCalledOnce();
      expect(client.getTimeline).toHaveBeenCalledTimes(requests);
      expect(connection.updateReadMetadata).not.toHaveBeenCalled();
      expect(connection.recordReadSuccess).not.toHaveBeenCalled();
    });

    it("reports why the settings could not be read", async () => {
      const { service, connection, client } = harness();
      client.getTimeline.mockResolvedValueOnce(splitDay);
      client.getSettings.mockRejectedValueOnce(new DawarichClientError("unavailable", 503));

      await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
        code: "TIMELINE_UPSTREAM_UNAVAILABLE",
      });
      expect(connection.updateReadMetadata).not.toHaveBeenCalled();
      expect(connection.recordReadFailure).toHaveBeenCalledWith(USER_ID, SNAPSHOT, "transient");
    });
  });

  it("shows distances in the unit Dawarich answers with", async () => {
    const { service, connection, client } = harness();
    client.getTimeline.mockResolvedValueOnce({
      days: [
        {
          ...timelineDayFixture,
          summary: { ...timelineDayFixture.summary, distance_unit: "mi" },
        },
      ],
    });

    const day = await service.getPersonalTimelineDay(USER_ID, "2026-01-02");

    expect(day.distanceUnit).toBe("mi");
    expect(client.getSettings).not.toHaveBeenCalled();
    expect(connection.updateReadMetadata).not.toHaveBeenCalled();
  });

  it("treats a mismatched required day as an invalid response without recording success", async () => {
    const { service, connection, client } = harness();
    client.getTimeline.mockResolvedValueOnce({
      days: [{ ...timelineDayFixture, date: "2026-01-03" }],
    });

    await expect(service.getPersonalTimelineDay(USER_ID, "2026-01-02")).rejects.toMatchObject({
      code: "TIMELINE_RESPONSE_INVALID",
    });
    expect(client.getTimeline).toHaveBeenCalledOnce();
    expect(connection.updateReadMetadata).not.toHaveBeenCalled();
    expect(connection.recordReadSuccess).not.toHaveBeenCalled();
  });
});
