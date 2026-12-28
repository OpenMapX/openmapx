import { personalTimelineDayV1Schema } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import {
  journeyEntryFixture,
  timelineDayFixture,
  visitEntryFixture,
} from "../__fixtures__/timeline-day";
import { trackFeatureFixture, tracksPageFixture } from "../__fixtures__/tracks-page";
import { timelineResponseSchema } from "../contracts";
import { DAWARICH_LIMITS } from "../limits";
import { normalizeDawarichDay } from "../normalize";

describe("normalizeDawarichDay", () => {
  it.each([
    {},
    { trackFetchFailed: true },
    { tracks: tracksPageFixture, acceptedPartialTrackPageLimit: true },
    { tracks: tracksPageFixture },
  ])("produces application-wire data accepted without changing partial geometry", (options) => {
    const output = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      ...options,
    });
    expect(personalTimelineDayV1Schema.parse(output)).toEqual(output);
  });

  it("preserves optional signed metrics and elevation dimensions", () => {
    const output = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        entries: timelineDayFixture.entries.map((entry) =>
          entry.type === "visit"
            ? { ...entry, place: null, name: null, status: null }
            : {
                ...entry,
                distance: -1,
                avg_speed: -2,
                speed_unit: "",
                elevation_gain: -3,
                elevation_loss: -4,
              },
        ),
      },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        ...tracksPageFixture,
        features: tracksPageFixture.features.map((feature) => ({
          ...feature,
          geometry: {
            ...feature.geometry,
            coordinates: [
              [12.4, 45.7, -3],
              [12.5, 45.8, 4, 5],
            ],
          },
        })),
      },
    });
    const parsed = personalTimelineDayV1Schema.parse(output);
    expect(parsed).toEqual(output);
    expect(parsed.entries[1]).toMatchObject({ distance: -1 });
    expect(parsed.map.tracks.features[0]?.geometry.coordinates[1]).toEqual([12.5, 45.8, 4, 5]);
  });

  it("keeps visit minutes and journey seconds distinct while sorting chronologically", () => {
    const dayWithAdditiveField = { ...timelineDayFixture, future_entry_field: true };
    const result = normalizeDawarichDay({
      day: { ...dayWithAdditiveField, entries: [...timelineDayFixture.entries].reverse() },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: tracksPageFixture,
    });

    expect(result.entries.map((entry) => entry.type)).toEqual(["visit", "journey"]);
    expect(result.entries[0]).toMatchObject({
      type: "visit",
      durationMinutes: 25,
      id: "visit-visit-fixture-1",
    });
    expect(result.entries[1]).toMatchObject({
      type: "journey",
      durationSeconds: 2520,
      id: "journey-track-fixture-1",
    });
    expect(result.entries[0]?.startedAt).toBe("2026-01-02T08:00:00.000Z");
  });

  it.each([
    ["a visit at an area and a track", { lat: 45.9, lng: 12.7 }, true, [12.4, 45.7, 12.7, 45.9]],
    ["a visit alone", { lat: 45.9, lng: 12.7 }, false, [12.7, 45.9, 12.7, 45.9]],
    ["a track alone", { lat: null, lng: null }, true, [12.4, 45.7, 12.5, 45.8]],
    ["nothing when the only visit is hidden", { lat: null, lng: null }, false, null],
  ])("the extent of a day covers %s", (_, area, moved, expected) => {
    const { days } = timelineResponseSchema.parse({
      days: [
        {
          ...timelineDayFixture,
          bounds: { sw_lng: 10, sw_lat: 40, ne_lng: 10, ne_lat: 40 },
          entries: [
            { ...visitEntryFixture, place: null, area },
            ...(moved ? [journeyEntryFixture] : []),
          ],
        },
      ],
    });
    const [day] = days;
    if (!day) throw new Error("the response needs a day");
    const result = normalizeDawarichDay({
      day,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: tracksPageFixture,
    });
    expect(result.bounds).toEqual(expected);
  });

  it("preserves missing optional numbers and creates longitude-latitude visit points", () => {
    const journey = timelineDayFixture.entries.find(
      (entry): entry is Extract<typeof entry, { type: "journey" }> => entry.type === "journey",
    );
    if (!journey) throw new Error("fixture needs a journey");
    const {
      distance: _distance,
      avg_speed: _averageSpeed,
      elevation_gain: _gain,
      elevation_loss: _loss,
      ...journeyWithoutOptionalNumbers
    } = journey;
    const result = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        entries: [visitEntryFixture, journeyWithoutOptionalNumbers],
      },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });

    const normalizedJourney = result.entries.find((entry) => entry.type === "journey");
    expect(normalizedJourney).not.toHaveProperty("distance");
    expect(normalizedJourney).not.toHaveProperty("averageSpeed");
    expect(normalizedJourney).not.toHaveProperty("elevationGain");
    expect(result.map.visits.features[0]?.geometry.coordinates).toEqual([12.4, 45.7]);
  });

  it.each([
    ["its area", { place: null, area: { lat: 45.8, lng: 12.5 }, center: null }, [12.5, 45.8]],
    [
      "the centre of its points",
      { place: null, area: null, center: { lat: 45.9, lng: 12.6 } },
      [12.6, 45.9],
    ],
    ["nothing", { place: null, area: null, center: null }, null],
    ["nothing in an older response", { place: null }, null],
    [
      "nothing in a privacy zone",
      { place: { lat: null, lng: null }, area: { lat: 45.8, lng: 12.5 }, center: null },
      null,
    ],
  ])("locates a visit by %s", (_, position, coordinates) => {
    const { days } = timelineResponseSchema.parse({
      days: [{ ...timelineDayFixture, entries: [{ ...visitEntryFixture, ...position }] }],
    });
    const [day] = days;
    if (!day) throw new Error("the response needs a day");
    const result = normalizeDawarichDay({
      day,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });

    expect(personalTimelineDayV1Schema.parse(result)).toEqual(result);
    expect(result.entries[0]).toMatchObject({
      name: "Fixture Plaza",
      location: coordinates && { longitude: coordinates[0], latitude: coordinates[1] },
    });
    expect(result.map.visits.features.map((feature) => feature.geometry.coordinates)).toEqual(
      coordinates ? [coordinates] : [],
    );
  });

  it("omits null optional visit and journey fields", () => {
    const journey = timelineDayFixture.entries.find(
      (entry): entry is Extract<typeof entry, { type: "journey" }> => entry.type === "journey",
    );
    if (!journey) throw new Error("fixture needs a journey");
    const result = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        entries: [
          { ...visitEntryFixture, point_count: null },
          {
            ...journey,
            speed_unit: null,
          },
        ],
      } as typeof timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });

    expect(result.entries[0]).not.toHaveProperty("pointCount");
    const normalizedJourney = result.entries.find((entry) => entry.type === "journey");
    expect(normalizedJourney).not.toHaveProperty("speedUnit");
  });

  it.each([
    ["the day it starts", "2026-03-28", 120, 7200, 40],
    // The clocks go forward, so this day has 23 hours.
    ["a day it covers", "2026-03-29", 1380, 82_800, 460],
    ["the day it ends", "2026-03-30", 300, 18_000, 100],
  ])("gives the part of an entry that lies in %s", (_, date, minutes, seconds, distance) => {
    // 30 hours, from 22:00 on the 28th until 05:00 on the 30th.
    const span = { started_at: "2026-03-28T21:00:00Z", ended_at: "2026-03-30T03:00:00Z" };
    const result = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        date,
        entries: [
          { ...visitEntryFixture, ...span, duration: 1800 },
          { ...journeyEntryFixture, ...span, duration: 108_000, distance: 600 },
        ],
      },
      selectedDate: date,
      timeZone: "Europe/Berlin",
      distanceUnit: "km",
    });

    expect(personalTimelineDayV1Schema.parse(result)).toEqual(result);
    expect(result.entries).toMatchObject([
      { type: "visit", durationMinutes: 1800, dayDurationMinutes: minutes },
      {
        type: "journey",
        durationSeconds: 108_000,
        dayDurationSeconds: seconds,
        dayDistance: distance,
      },
    ]);
  });

  it.each([
    ["keeps the part Dawarich states", { day_distance: 0.5, day_duration: 3590 }, 0.5, 3590],
    ["keeps a stated part of zero", { day_distance: 0, day_duration: 0 }, 0, 0],
    [
      "calculates a part Dawarich leaves out",
      { day_distance: null, day_duration: null },
      0.6,
      3600,
    ],
    ["calculates the distance instead of a negative one", { day_distance: -5 }, 0.6, 3600],
  ])("%s", (_, stated, dayDistance, dayDurationSeconds) => {
    const { days } = timelineResponseSchema.parse({
      days: [
        {
          ...timelineDayFixture,
          entries: [
            {
              ...journeyEntryFixture,
              started_at: "2026-01-01T23:00:00Z",
              ended_at: "2026-01-02T01:00:00Z",
              duration: 7200,
              distance: 1.1,
              ...stated,
            },
          ],
        },
      ],
    });
    const result = normalizeDawarichDay({
      day: days[0] as (typeof days)[number],
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });

    expect(result.entries[0]).toMatchObject({ dayDistance, dayDurationSeconds });
  });

  it("states no part for an entry that ends as the day does", () => {
    const span = { started_at: "2026-01-02T22:00:00Z", ended_at: "2026-01-03T00:00:00Z" };
    const result = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        entries: [
          { ...visitEntryFixture, ...span },
          { ...journeyEntryFixture, ...span },
        ],
      },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
    });

    expect(result.entries[0]).not.toHaveProperty("dayDurationMinutes");
    expect(result.entries[1]).not.toHaveProperty("dayDurationSeconds");
    expect(result.entries[1]).not.toHaveProperty("dayDistance");
  });

  it("tells a visit and a journey with the same number in Dawarich apart", () => {
    const result = normalizeDawarichDay({
      day: {
        ...timelineDayFixture,
        entries: [
          { ...visitEntryFixture, visit_id: 7 },
          { ...journeyEntryFixture, track_id: 7 },
        ],
      },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        type: "FeatureCollection",
        features: [{ ...trackFeatureFixture, properties: { id: 7 } }],
      },
    });

    const [visit, journey] = result.entries.map((entry) => entry.id);
    expect(visit).not.toBe(journey);
    expect(result.map.visits.features.map((feature) => feature.properties.id)).toEqual([visit]);
    expect(result.map.tracks.features.map((feature) => feature.properties.id)).toEqual([journey]);
  });

  it("normalizes an empty day without bounds and geometry", () => {
    const result = normalizeDawarichDay({
      day: { ...timelineDayFixture, entries: [] },
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: { type: "FeatureCollection", features: [] },
    });

    expect(personalTimelineDayV1Schema.parse(result)).toEqual(result);
    expect(result.map).toEqual({
      tracks: { type: "FeatureCollection", features: [] },
      visits: { type: "FeatureCollection", features: [] },
    });
    expect(result.entries).toEqual([]);
    expect(result.bounds).toBeNull();
    expect(result.summary).toEqual({
      totalDistance: 12.5,
      placesVisited: 1,
      movingMinutes: 42,
      stationaryMinutes: 25,
    });
    expect(result.capabilities).toEqual({ trackGeometry: false, elevation: false });
  });

  it("returns only explicit track-fetch warnings and reports actual geometry/elevation capabilities", () => {
    const unavailable = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      trackFetchFailed: true,
    });
    expect(unavailable.map.tracks.features).toEqual([]);
    expect(unavailable.warnings).toEqual(["TRACK_GEOMETRY_UNAVAILABLE"]);

    const partial = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: tracksPageFixture,
      acceptedPartialTrackPageLimit: true,
    });
    expect(partial.map.tracks.features).toHaveLength(1);
    expect(partial.capabilities).toEqual({ trackGeometry: true, elevation: true });
    expect(partial.warnings).toEqual(["PARTIAL_TRACK_PAGE_LIMIT"]);
  });

  it("draws both sides of a track that crosses a privacy zone", () => {
    const before: [number, number][] = [
      [12.4, 45.7],
      [12.5, 45.8],
    ];
    const after: [number, number][] = [
      [12.7, 45.9],
      [12.8, 46],
    ];
    const result = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        type: "FeatureCollection",
        features: [
          {
            ...trackFeatureFixture,
            geometry: { type: "MultiLineString", coordinates: [before, after] },
          },
        ],
      },
    });

    expect(personalTimelineDayV1Schema.parse(result)).toEqual(result);
    expect(result.map.tracks.features).toEqual(
      [before, after].map((coordinates) => ({
        type: "Feature",
        geometry: { type: "LineString", coordinates },
        properties: { id: "journey-track-fixture-1" },
      })),
    );
  });

  it("says when the pieces of cut tracks exceed what a day may show", () => {
    const line: Array<[number, number]> = [
      [12.3, 45.6],
      [12.4, 45.7],
    ];
    const coordinates = Array.from(
      { length: DAWARICH_LIMITS.maxTrackFeaturesPerDay + 1 },
      () => line,
    );
    const result = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        type: "FeatureCollection",
        features: [{ ...trackFeatureFixture, geometry: { type: "MultiLineString", coordinates } }],
      },
    });
    expect(result.map.tracks.features).toHaveLength(DAWARICH_LIMITS.maxTrackFeaturesPerDay);
    expect(result.warnings).toEqual(["PARTIAL_TRACK_PAGE_LIMIT"]);
  });

  it("joins tracks to selected-day journeys and omits unrelated geometry", () => {
    const unrelated = {
      ...trackFeatureFixture,
      properties: { id: "track-from-another-day" },
    };
    const result = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        type: "FeatureCollection",
        features: [unrelated, trackFeatureFixture],
      },
    });

    expect(result.map.tracks.features).toHaveLength(1);
    expect(result.map.tracks.features[0]?.properties).toEqual({
      id: "journey-track-fixture-1",
    });
  });

  it("strips additive upstream track properties from the browser contract", () => {
    const result = normalizeDawarichDay({
      day: timelineDayFixture,
      selectedDate: "2026-01-02",
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      tracks: {
        type: "FeatureCollection",
        features: [
          {
            ...trackFeatureFixture,
            properties: {
              id: "track-fixture-1",
              device_id: "private-device",
              raw_point_ids: ["private-point"],
            },
          },
        ],
      },
    });

    expect(result.map.tracks.features[0]?.properties).toEqual({
      id: "journey-track-fixture-1",
    });
    expect(JSON.stringify(result.map.tracks)).not.toMatch(/private-device|private-point/);
  });
});
