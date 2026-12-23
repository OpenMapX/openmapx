export type Wgs84Point = [longitude: number, latitude: number];
export type Wgs84BoundingBox = [west: number, south: number, east: number, north: number];

export interface PointLimits {
  /** Useful for calculations whose longitude scale becomes singular at the poles. */
  maxAbsLatitude?: number;
}

export interface BoundingBoxLimits {
  maxLatitudeSpan: number;
  maxLongitudeSpan: number;
  /** Square degrees; deliberately a cheap request-cost guard, not a surface-area measurement. */
  maxArea: number;
}

export interface PointListLimits extends PointLimits {
  min: number;
  max: number;
}

export interface RadiusLimits {
  defaultValue: number;
  max: number;
}

function finiteNumber(value: unknown): number | null {
  // Query coordinates are decimal numbers, never JS hex/binary literals or prefixes.
  if (
    typeof value === "string" &&
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())
  )
    return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse one optional refinement independently of its counterpart. */
export function parseLatitude(raw: unknown, limits: PointLimits = {}): number | undefined {
  const value = finiteNumber(raw);
  return value !== null && Math.abs(value) <= Math.min(90, limits.maxAbsLatitude ?? 90)
    ? value
    : undefined;
}

export function parseLongitude(raw: unknown): number | undefined {
  const value = finiteNumber(raw);
  return value !== null && Math.abs(value) <= 180 ? value : undefined;
}

/** Map coordinates can refer to a world copy. Keep ordering and crossing
 * policy with the consumer, which knows which boxes its provider can serve. */
export function parseViewportBounds(values: {
  west?: unknown;
  south?: unknown;
  east?: unknown;
  north?: unknown;
}): Wgs84BoundingBox | null {
  const west = finiteNumber(values.west);
  const east = finiteNumber(values.east);
  const south = finiteNumber(values.south);
  const north = finiteNumber(values.north);
  if (west === null || east === null || south === null || north === null) return null;
  return [west, south, east, north];
}

/** Transit coverage uses ordered boxes. Touching edges alone do not select a provider. */
export function coverageOverlaps(a: Wgs84BoundingBox, b: Wgs84BoundingBox): boolean {
  return a[2] > b[0] && b[2] > a[0] && a[3] > b[1] && b[3] > a[1];
}

export function parseWgs84Point(
  longitude: unknown,
  latitude: unknown,
  limits: PointLimits = {},
): Wgs84Point | null {
  const lng = parseLongitude(longitude);
  const lat = parseLatitude(latitude, limits);
  if (lng === undefined || lat === undefined) return null;
  return [lng, lat];
}

export function parseWgs84BoundingBox(
  values: { west: unknown; south: unknown; east: unknown; north: unknown },
  limits: BoundingBoxLimits,
): Wgs84BoundingBox | null {
  const southwest = parseWgs84Point(values.west, values.south);
  const northeast = parseWgs84Point(values.east, values.north);
  if (!southwest || !northeast) return null;
  const [west, south] = southwest;
  const [east, north] = northeast;
  const longitudeSpan = east - west;
  const latitudeSpan = north - south;
  if (
    longitudeSpan <= 0 ||
    latitudeSpan <= 0 ||
    longitudeSpan > limits.maxLongitudeSpan ||
    latitudeSpan > limits.maxLatitudeSpan ||
    longitudeSpan * latitudeSpan > limits.maxArea
  ) {
    return null;
  }
  return [west, south, east, north];
}

export function parsePositiveRadius(value: unknown, limits: RadiusLimits): number | null {
  const parsed = value === undefined ? limits.defaultValue : finiteNumber(value);
  if (parsed === null || parsed <= 0 || parsed > limits.max) return null;
  return parsed;
}

export function parseWgs84PointList(value: unknown, limits: PointListLimits): Wgs84Point[] | null {
  if (!Array.isArray(value) || value.length < limits.min || value.length > limits.max) return null;
  const points: Wgs84Point[] = [];
  for (const candidate of value) {
    if (!Array.isArray(candidate) || candidate.length !== 2) return null;
    const point = parseWgs84Point(candidate[0], candidate[1], limits);
    if (!point) return null;
    points.push(point);
  }
  return points;
}

function wrapLongitude(value: number): number {
  if (Math.abs(value) <= 180) return value;
  const wrapped = ((((value + 180) % 360) + 360) % 360) - 180;
  // Keep +180 for an eastern edge that sits exactly on the antimeridian.
  return wrapped === -180 && value > 0 ? 180 : wrapped;
}

/**
 * One ordered WGS84 box for a raw `map.getBounds()`, which can carry world-copy
 * longitudes outside ±180 or cross the antimeridian. A west edge greater than
 * the east one is such a crossing, so a caller that limits the span must limit
 * the span of this box: the difference of the raw edges is negative there.
 */
export function normalizeViewportBoundingBox(values: {
  west?: unknown;
  south?: unknown;
  east?: unknown;
  north?: unknown;
}): Wgs84BoundingBox | null {
  const bounds = parseViewportBounds(values);
  if (!bounds) return null;
  const [rawWest, rawSouth, rawEast, rawNorth] = bounds;

  const south = Math.max(-90, Math.min(rawSouth, rawNorth));
  const north = Math.min(90, Math.max(rawSouth, rawNorth));
  let west: number;
  let east: number;
  if (rawEast - rawWest >= 360) {
    west = -180;
    east = 180;
  } else {
    // West and east are ordered edges. Sorting a canonical crossing such
    // as 170 to -170 would put the centre on the opposite side of Earth.
    west = wrapLongitude(rawWest);
    east = wrapLongitude(rawEast);
    if (west > east) {
      // Antimeridian crossing cannot be expressed as one west<east box; keep
      // the wider side so the dominant part of the viewport is still served.
      if (180 - west >= east + 180) east = 180;
      else west = -180;
    }
  }
  if (east <= west || north <= south) return null;
  return [west, south, east, north];
}

/**
 * Viewport-driven boxes legitimately exceed the request-cost limits at low
 * zoom. Clamp them into a valid, bounded box around the viewport centre instead
 * of rejecting the request; only non-finite or empty input is an error.
 */
export function clampViewportBoundingBox(
  values: { west: unknown; south: unknown; east: unknown; north: unknown },
  limits: BoundingBoxLimits,
): Wgs84BoundingBox | null {
  const viewport = normalizeViewportBoundingBox(values);
  if (!viewport) return null;
  let [west, south, east, north] = viewport;

  const centreLng = (west + east) / 2;
  const centreLat = (south + north) / 2;
  let lngSpan = Math.min(east - west, limits.maxLongitudeSpan);
  let latSpan = Math.min(north - south, limits.maxLatitudeSpan);
  if (lngSpan * latSpan > limits.maxArea) {
    const scale = Math.sqrt(limits.maxArea / (lngSpan * latSpan));
    lngSpan *= scale;
    latSpan *= scale;
  }
  west = Math.max(-180, centreLng - lngSpan / 2);
  east = Math.min(180, centreLng + lngSpan / 2);
  south = Math.max(-90, centreLat - latSpan / 2);
  north = Math.min(90, centreLat + latSpan / 2);
  return [west, south, east, north];
}
