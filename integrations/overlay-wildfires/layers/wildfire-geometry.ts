export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CANONICAL_ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isCanonicalIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_ISO_UTC_TIMESTAMP.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

export function isOptionalCanonicalIsoUtcTimestamp(value: unknown): boolean {
  return value === undefined || isCanonicalIsoUtcTimestamp(value);
}

function isPosition(value: unknown): value is GeoJSON.Position {
  if (!Array.isArray(value) || value.length < 2 || !value.every(Number.isFinite)) return false;
  const [longitude, latitude] = value;
  return (
    typeof longitude === "number" &&
    longitude >= -180 &&
    longitude <= 180 &&
    typeof latitude === "number" &&
    latitude >= -90 &&
    latitude <= 90
  );
}

/** Whether two positions are present and equal; an absent one equals nothing. */
function positionsEqual(
  first: GeoJSON.Position | undefined,
  last: GeoJSON.Position | undefined,
): boolean {
  return (
    first !== undefined &&
    last !== undefined &&
    first.length === last.length &&
    first.every((coordinate, index) => coordinate === last[index])
  );
}

function isLinearRing(value: unknown): value is GeoJSON.Position[] {
  if (!Array.isArray(value) || value.length < 4 || !value.every(isPosition)) return false;
  return positionsEqual(value[0], value.at(-1));
}

function isPolygonCoordinates(value: unknown): value is GeoJSON.Position[][] {
  return Array.isArray(value) && value.length > 0 && value.every(isLinearRing);
}

export function isPolygonGeometry(value: unknown): value is GeoJSON.Polygon | GeoJSON.MultiPolygon {
  if (!isRecord(value)) return false;
  if (value.type === "Polygon") return isPolygonCoordinates(value.coordinates);
  return (
    value.type === "MultiPolygon" &&
    Array.isArray(value.coordinates) &&
    value.coordinates.length > 0 &&
    value.coordinates.every(isPolygonCoordinates)
  );
}
