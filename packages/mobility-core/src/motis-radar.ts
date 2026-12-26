import { type Mode, trips as motisTrips, type TripSegment } from "@motis-project/motis-client";
import { bboxContains } from "./geo.js";
import { decodePolyline } from "./polyline.js";
import type { MotisInstance } from "./server/motis-client.js";
import type { BBox } from "./types/geometry.js";
import type { TransportMode, VehiclePosition } from "./types/transit.js";

const RADAR_PRECISION = 6;
const DEG2RAD = Math.PI / 180;

const MOTIS_MODE_MAP: Partial<Record<Mode | "MONORAIL", TransportMode>> = {
  WALK: "walking",
  BIKE: "cycling",
  RENTAL: "cycling",
  CAR: "driving",
  CAR_PARKING: "driving",
  CAR_DROPOFF: "driving",
  ODM: "bus",
  RIDE_SHARING: "bus",
  FLEX: "bus",
  TRAM: "tram",
  SUBWAY: "subway",
  FERRY: "ferry",
  AIRPLANE: "other",
  BUS: "bus",
  COACH: "bus",
  RAIL: "rail",
  HIGHSPEED_RAIL: "rail",
  LONG_DISTANCE: "rail",
  NIGHT_RAIL: "rail",
  REGIONAL_FAST_RAIL: "rail",
  REGIONAL_RAIL: "rail",
  SUBURBAN: "rail",
  FUNICULAR: "funicular",
  AERIAL_LIFT: "gondola",
  OTHER: "bus",
  MONORAIL: "monorail",
};

export function motisMode(mode: Mode | string | undefined): TransportMode {
  if (!mode) return "bus";
  return MOTIS_MODE_MAP[mode as Mode] ?? "bus";
}

function bearing(a: [number, number], b: [number, number]): number {
  const lat1 = a[1] * DEG2RAD;
  const lat2 = b[1] * DEG2RAD;
  const dLng = (b[0] - a[0]) * DEG2RAD;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (Math.atan2(y, x) / DEG2RAD + 360) % 360;
}

function segmentLength(a: [number, number], b: [number, number]): number {
  const dx = (b[0] - a[0]) * Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
  const dy = b[1] - a[1];
  return Math.hypot(dx, dy);
}

export function interpolateAlong(
  coordinates: [number, number][],
  fraction: number,
): { lng: number; lat: number; bearing: number } {
  const [first] = coordinates;
  if (!first) return { lng: 0, lat: 0, bearing: 0 };
  const clampedFraction = Math.min(1, Math.max(0, fraction));
  const segments: { from: [number, number]; to: [number, number]; length: number }[] = [];
  let start = first;
  for (const end of coordinates.slice(1)) {
    segments.push({ from: start, to: end, length: segmentLength(start, end) });
    start = end;
  }
  const totalLength = segments.reduce((sum, segment) => sum + segment.length, 0);
  if (totalLength === 0) {
    return { lng: first[0], lat: first[1], bearing: 0 };
  }

  const targetLength = clampedFraction * totalLength;
  let traversedLength = 0;
  for (const [index, { from, to, length }] of segments.entries()) {
    if (traversedLength + length >= targetLength || index === segments.length - 1) {
      const segmentFraction = length === 0 ? 0 : (targetLength - traversedLength) / length;
      return {
        lng: from[0] + (to[0] - from[0]) * segmentFraction,
        lat: from[1] + (to[1] - from[1]) * segmentFraction,
        bearing: bearing(from, to),
      };
    }
    traversedLength += length;
  }

  const last = coordinates.at(-1) ?? first;
  return { lng: last[0], lat: last[1], bearing: 0 };
}

/**
 * The part of each trip its vehicle is on: the last one it departed on. When
 * that has just ended, the vehicle stands at the stop it arrived at.
 */
function currentSegments(segments: TripSegment[], nowMs: number): TripSegment[] {
  const current = new Map<string, TripSegment>();
  for (const segment of segments) {
    const tripId = segment.trips?.[0]?.tripId;
    const departure = Date.parse(segment.departure);
    const arrival = Date.parse(segment.arrival);
    if (!tripId || !(departure <= nowMs) || !(arrival >= departure)) continue;
    const held = current.get(tripId);
    if (
      !held ||
      departure > Date.parse(held.departure) ||
      (departure === Date.parse(held.departure) && arrival > Date.parse(held.arrival))
    )
      current.set(tripId, segment);
  }
  return [...current.values()];
}

export function tripSegmentsToVehicles(
  options: { prefix: string; provider: string; precision: number; nowMs: number },
  segments: TripSegment[],
): VehiclePosition[] {
  const updatedAt = new Date(options.nowMs).toISOString();
  return currentSegments(segments, options.nowMs).flatMap((segment) => {
    const coordinates = decodePolyline(segment.polyline, options.precision);
    if (coordinates.length < 2) return [];
    const departure = Date.parse(segment.departure);
    const duration = Date.parse(segment.arrival) - departure;
    const position = interpolateAlong(
      coordinates,
      duration > 0 ? (options.nowMs - departure) / duration : 1,
    );
    const trip = segment.trips[0];
    const tripId = `${options.prefix}${trip?.tripId}`;
    return [
      {
        id: tripId,
        provider: options.provider,
        tripId,
        lat: position.lat,
        lng: position.lng,
        bearing: position.bearing,
        mode: motisMode(segment.mode),
        label: trip?.routeShortName ?? trip?.displayName ?? undefined,
        updatedAt,
      },
    ];
  });
}

export async function getMotisVehicleRadar(
  instance: MotisInstance,
  bbox: BBox,
  zoom = 13,
  options: { throwOnError?: boolean } = {},
): Promise<VehiclePosition[]> {
  const [west, south, east, north] = bbox;
  const nowMs = Date.now();
  try {
    const { data } = await motisTrips({
      client: instance.client,
      query: {
        min: `${south},${west}`,
        max: `${north},${east}`,
        startTime: new Date(nowMs - 60_000).toISOString(),
        endTime: new Date(nowMs + 60_000).toISOString(),
        zoom,
        precision: RADAR_PRECISION,
      },
    });
    if (!Array.isArray(data)) throw new Error("MOTIS vehicle radar unavailable");
    // A long-distance train between two stops far away still answers for the box it crosses.
    return tripSegmentsToVehicles(
      {
        prefix: instance.prefix,
        provider: instance.provider,
        precision: RADAR_PRECISION,
        nowMs,
      },
      data,
    ).filter((vehicle) => bboxContains({ west, south, east, north }, vehicle.lat, vehicle.lng));
  } catch (error) {
    if (options.throwOnError) throw error;
    return [];
  }
}
