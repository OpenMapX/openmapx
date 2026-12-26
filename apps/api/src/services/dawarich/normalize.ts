import type {
  PersonalTimelineDayV1,
  PersonalTimelineJourneyV1,
  PersonalTimelineVisitV1,
} from "@openmapx/core";
import type { DawarichTimelineDay, DawarichTrackFeatureCollection } from "./contracts";
import { DAWARICH_LIMITS } from "./limits";

export interface NormalizeDawarichDayInput {
  day: DawarichTimelineDay;
  selectedDate: string;
  timeZone: string;
  distanceUnit: string;
  tracks?: DawarichTrackFeatureCollection;
  trackFetchFailed?: boolean;
  acceptedPartialTrackPageLimit?: boolean;
}

function toIsoString(value: string): string {
  return new Date(value).toISOString();
}

function normalizeVisit(
  visit: Extract<DawarichTimelineDay["entries"][number], { type: "visit" }>,
): PersonalTimelineVisitV1 {
  // In Dawarich's own order. A hidden place stays hidden instead of falling back to its area.
  const { lat, lng } = visit.place ?? visit.area ?? visit.center ?? { lat: null, lng: null };
  const location = lat === null || lng === null ? null : { longitude: lng, latitude: lat };
  return {
    type: "visit",
    id: String(visit.visit_id),
    name: visit.name,
    status: visit.status,
    startedAt: toIsoString(visit.started_at),
    endedAt: toIsoString(visit.ended_at),
    durationMinutes: visit.duration,
    ...(visit.point_count == null ? {} : { pointCount: visit.point_count }),
    ...(visit.place_id == null ? {} : { placeId: String(visit.place_id) }),
    tags: visit.tags.map((tag) => tag.name),
    location,
  };
}

function normalizeJourney(
  journey: Extract<DawarichTimelineDay["entries"][number], { type: "journey" }>,
): PersonalTimelineJourneyV1 {
  return {
    type: "journey",
    id: String(journey.track_id),
    startedAt: toIsoString(journey.started_at),
    endedAt: toIsoString(journey.ended_at),
    durationSeconds: journey.duration,
    distanceUnit: journey.distance_unit,
    dominantMode: journey.dominant_mode,
    ...(journey.distance == null ? {} : { distance: journey.distance }),
    ...(journey.avg_speed == null ? {} : { averageSpeed: journey.avg_speed }),
    ...(journey.speed_unit == null ? {} : { speedUnit: journey.speed_unit }),
    ...(journey.elevation_gain == null ? {} : { elevationGain: journey.elevation_gain }),
    ...(journey.elevation_loss == null ? {} : { elevationLoss: journey.elevation_loss }),
    ...(journey.continuation_of_date == null
      ? {}
      : { continuationOfDate: journey.continuation_of_date }),
    ...(journey.day_distance == null ? {} : { dayDistance: journey.day_distance }),
    ...(journey.day_duration == null ? {} : { dayDurationSeconds: journey.day_duration }),
  };
}

function emptyLineCollection(): GeoJSON.FeatureCollection<GeoJSON.LineString, { id: string }> {
  return { type: "FeatureCollection", features: [] };
}

function visitCollection(
  entries: Array<PersonalTimelineVisitV1 | PersonalTimelineJourneyV1>,
): GeoJSON.FeatureCollection<GeoJSON.Point, { id: string }> {
  return {
    type: "FeatureCollection",
    features: entries.flatMap((entry) => {
      if (entry.type !== "visit" || !entry.location) return [];
      return [
        {
          type: "Feature",
          geometry: {
            type: "Point",
            coordinates: [entry.location.longitude, entry.location.latitude],
          },
          properties: { id: entry.id },
        },
      ];
    }),
  };
}

/**
 * The extent of what the map shows. Dawarich states one too, but it leaves out
 * visits at an area and could reveal where a hidden visit is.
 */
function dayBounds({
  tracks,
  visits,
}: PersonalTimelineDayV1["map"]): PersonalTimelineDayV1["bounds"] {
  const positions = [
    ...visits.features.map((feature) => feature.geometry.coordinates),
    ...tracks.features.flatMap((feature) => feature.geometry.coordinates),
  ];
  if (positions.length === 0) return null;
  let [west, south, east, north] = [180, 90, -180, -90];
  for (const [longitude = 0, latitude = 0] of positions) {
    west = Math.min(west, longitude);
    south = Math.min(south, latitude);
    east = Math.max(east, longitude);
    north = Math.max(north, latitude);
  }
  return [west, south, east, north];
}

export function normalizeDawarichDay(input: NormalizeDawarichDayInput): PersonalTimelineDayV1 {
  const entries = input.day.entries
    .map((entry) => (entry.type === "visit" ? normalizeVisit(entry) : normalizeJourney(entry)))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const journeyTrackIds = new Set(
    entries.filter((entry) => entry.type === "journey").map((entry) => entry.id),
  );
  const tracks = input.tracks
    ? {
        type: "FeatureCollection" as const,
        features: input.tracks.features.flatMap((feature) => {
          const id = String(feature.properties.id);
          if (!journeyTrackIds.has(id)) return [];
          const { type, coordinates } = feature.geometry;
          return (type === "LineString" ? [coordinates] : coordinates).map((line) => ({
            type: "Feature" as const,
            geometry: { type: "LineString" as const, coordinates: line },
            properties: { id },
          }));
        }),
      }
    : emptyLineCollection();
  const visits = visitCollection(entries);
  const warnings: PersonalTimelineDayV1["warnings"] = [];
  if (input.trackFetchFailed) warnings.push("TRACK_GEOMETRY_UNAVAILABLE");
  // The pages were counted in tracks, which can hold several lines each.
  const linesLeftOut = tracks.features.splice(DAWARICH_LIMITS.maxTrackFeaturesPerDay).length > 0;
  if (input.acceptedPartialTrackPageLimit || linesLeftOut)
    warnings.push("PARTIAL_TRACK_PAGE_LIMIT");

  return {
    version: 1,
    date: input.selectedDate,
    timeZone: input.timeZone,
    distanceUnit: input.distanceUnit,
    summary: {
      totalDistance: input.day.summary.total_distance,
      placesVisited: input.day.summary.places_visited,
      movingMinutes: input.day.summary.time_moving_minutes,
      stationaryMinutes: input.day.summary.time_stationary_minutes,
    },
    bounds: dayBounds({ tracks, visits }),
    entries,
    map: { tracks, visits },
    capabilities: {
      trackGeometry: tracks.features.length > 0,
      elevation: entries.some(
        (entry) =>
          entry.type === "journey" &&
          (entry.elevationGain !== undefined || entry.elevationLoss !== undefined),
      ),
    },
    warnings,
  };
}
