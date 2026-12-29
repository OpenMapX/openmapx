import type { BoundingBox } from "./types/geometry.js";

export type MobilityContextGeometry =
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };

export interface MobilityContextRule {
  vehicleTypeIds?: string[] | null;
  rideStartAllowed: boolean;
  rideEndAllowed: boolean;
  rideThroughAllowed: boolean;
  stationParking?: boolean | null;
  maximumSpeedKph?: number | null;
}

export type MobilityZoneClass = "no_ride" | "no_parking" | "no_start" | "parking_hub" | "slow_zone";

type Position = [number, number];
type Polygon = Position[][];
type Boundary = "west" | "east" | "south" | "north";

interface RawRingInfo {
  raw: unknown[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function samePoint(a: Position, b: Position): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function ringArea(ring: Position[]): number {
  const len = ring.length;
  if (len === 0) return 0;
  let area = 0;
  let prev = ring[len - 1];
  for (let i = 0; i < len; i += 1) {
    const point = ring[i];
    if (prev && point) area += prev[0] * point[1] - point[0] * prev[1];
    prev = point;
  }
  return area / 2;
}

function closeNormalizedOpenRing(normalized: Position[]): Position[] | null {
  const first = normalized[0];
  if (!first || normalized.length < 3 || Math.abs(ringArea(normalized)) < 1e-10) return null;
  normalized.push([first[0], first[1]]);
  return normalized;
}

function inspectRawRing(value: unknown): RawRingInfo | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const x = raw[0];
    const y = raw[1];
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return null;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { raw: value, minX, minY, maxX, maxY };
}

function isBboxDisjoint(info: RawRingInfo, bbox: BoundingBox): boolean {
  return (
    info.maxX < bbox.west ||
    info.minX > bbox.east ||
    info.maxY < bbox.south ||
    info.minY > bbox.north
  );
}

function materializeDedupedOpenRing(raw: unknown[]): Position[] {
  let len = raw.length;
  if (len > 1) {
    const first = raw[0] as [number, number];
    const last = raw[len - 1] as [number, number];
    if (first[0] === last[0] && first[1] === last[1]) {
      len -= 1;
    }
  }
  const result: Position[] = [];
  let prevX = NaN;
  let prevY = NaN;
  for (let i = 0; i < len; i += 1) {
    const pt = raw[i] as [number, number];
    const x = pt[0];
    const y = pt[1];
    if (result.length === 0 || x !== prevX || y !== prevY) {
      result.push([x, y]);
      prevX = x;
      prevY = y;
    }
  }
  if (result.length > 1) {
    const first = result[0];
    const last = result[result.length - 1];
    if (first && last && samePoint(first, last)) {
      result.pop();
    }
  }
  return result;
}

function inside(point: Position, bbox: BoundingBox, boundary: Boundary): boolean {
  if (boundary === "west") return point[0] >= bbox.west;
  if (boundary === "east") return point[0] <= bbox.east;
  if (boundary === "south") return point[1] >= bbox.south;
  return point[1] <= bbox.north;
}

function intersection(
  start: Position,
  end: Position,
  bbox: BoundingBox,
  boundary: Boundary,
): Position {
  const [x1, y1] = start;
  const [x2, y2] = end;
  if (boundary === "west" || boundary === "east") {
    const x = boundary === "west" ? bbox.west : bbox.east;
    const t = x1 === x2 ? 0 : (x - x1) / (x2 - x1);
    // Clip one plane at a time. Snapping y to a corner here changes the
    // slope before the north/south passes can find the real intersection.
    return [x, y1 + (y2 - y1) * t];
  }
  const y = boundary === "south" ? bbox.south : bbox.north;
  const t = y1 === y2 ? 0 : (y - y1) / (y2 - y1);
  return [x1 + (x2 - x1) * t, y];
}

function pushDeduped(output: Position[], point: Position): void {
  const last = output[output.length - 1];
  if (!last || !samePoint(last, point)) output.push(point);
}

function clipBoundary(ring: Position[], bbox: BoundingBox, boundary: Boundary): Position[] {
  const len = ring.length;
  if (len === 0) return [];
  let previous = ring[len - 1];
  if (!previous) return [];
  const output: Position[] = [];
  let previousInside = inside(previous, bbox, boundary);
  for (let i = 0; i < len; i += 1) {
    const current = ring[i];
    if (!current) continue;
    const currentInside = inside(current, bbox, boundary);
    if (currentInside) {
      if (!previousInside) pushDeduped(output, intersection(previous, current, bbox, boundary));
      pushDeduped(output, current);
    } else if (previousInside) {
      pushDeduped(output, intersection(previous, current, bbox, boundary));
    }
    previous = current;
    previousInside = currentInside;
  }
  if (output.length > 1) {
    const first = output[0];
    const last = output[output.length - 1];
    if (first && last && samePoint(first, last)) {
      output.pop();
    }
  }
  return output;
}

function clipRingInfo(info: RawRingInfo, bbox: BoundingBox): Position[] | null {
  let clipped = materializeDedupedOpenRing(info.raw);
  if (clipped.length === 0) return null;
  if (
    info.minX >= bbox.west &&
    info.maxX <= bbox.east &&
    info.minY >= bbox.south &&
    info.maxY <= bbox.north
  ) {
    return closeNormalizedOpenRing(clipped);
  }
  const needWest = info.minX < bbox.west;
  const needEast = info.maxX > bbox.east || bbox.west > bbox.east;
  const clippedX = needWest || needEast;
  const needSouth = info.minY < bbox.south || (clippedX && info.minY === bbox.south);
  const needNorth = info.maxY > bbox.north || (clippedX && info.maxY === bbox.north);

  if (needWest) {
    clipped = clipBoundary(clipped, bbox, "west");
    if (clipped.length === 0) return null;
  }
  if (needEast) {
    clipped = clipBoundary(clipped, bbox, "east");
    if (clipped.length === 0) return null;
  }
  if (needSouth) {
    clipped = clipBoundary(clipped, bbox, "south");
    if (clipped.length === 0) return null;
  }
  if (needNorth) {
    clipped = clipBoundary(clipped, bbox, "north");
    if (clipped.length === 0) return null;
  }
  return closeNormalizedOpenRing(clipped);
}

function parseAndClipPolygon(value: unknown, bbox: BoundingBox): Polygon | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  // Ring zero is the shell. Dropping it would turn an exclusion into a zone.
  const outerInfo = inspectRawRing(value[0]);
  if (!outerInfo || isBboxDisjoint(outerInfo, bbox)) return null;

  // Validate every hole before clipping so any malformed ring rejects the whole polygon.
  const overlappingHoles: RawRingInfo[] = [];
  for (let i = 1; i < value.length; i += 1) {
    const holeInfo = inspectRawRing(value[i]);
    if (!holeInfo) return null;
    if (!isBboxDisjoint(holeInfo, bbox)) {
      overlappingHoles.push(holeInfo);
    }
  }

  const outer = clipRingInfo(outerInfo, bbox);
  if (!outer) return null;

  const holes: Position[][] = [];
  let holeArea = 0;
  for (let i = 0; i < overlappingHoles.length; i += 1) {
    const holeInfo = overlappingHoles[i];
    if (!holeInfo) continue;
    const clippedHole = clipRingInfo(holeInfo, bbox);
    if (clippedHole) {
      holes.push(clippedHole);
      holeArea += Math.abs(ringArea(clippedHole));
    }
  }

  // A view wholly inside a hole has no restriction, even though the
  // clipped shell and hole each enclose the entire viewport.
  const area = Math.abs(ringArea(outer)) - holeArea;
  return area > 1e-10 ? [outer, ...holes] : null;
}

export function normalizeAndClipMobilityGeometry(
  geometry: { type: "Polygon" | "MultiPolygon"; coordinates: unknown },
  bbox: BoundingBox,
): MobilityContextGeometry | null {
  if (
    !Number.isFinite(bbox.west) ||
    !Number.isFinite(bbox.east) ||
    !Number.isFinite(bbox.south) ||
    !Number.isFinite(bbox.north)
  )
    return null;
  if (geometry.type === "Polygon") {
    const polygon = parseAndClipPolygon(geometry.coordinates, bbox);
    return polygon ? { type: "Polygon", coordinates: polygon } : null;
  }
  if (!Array.isArray(geometry.coordinates)) return null;
  const clipped: Polygon[] = [];
  for (let i = 0; i < geometry.coordinates.length; i += 1) {
    const polygon = parseAndClipPolygon(geometry.coordinates[i], bbox);
    if (polygon) clipped.push(polygon);
  }
  return clipped.length > 0 ? { type: "MultiPolygon", coordinates: clipped } : null;
}

export function applicableMobilityRules<T extends MobilityContextRule>(
  rules: Array<T | null> | null | undefined,
  selectedTypeIds: ReadonlySet<string>,
): T[] {
  const present = (rules ?? []).filter((rule): rule is T => rule !== null);
  if (selectedTypeIds.size === 0) return present;
  return present.filter(
    (rule) =>
      !rule.vehicleTypeIds ||
      rule.vehicleTypeIds.length === 0 ||
      rule.vehicleTypeIds.some((id) => selectedTypeIds.has(id)),
  );
}

export function classifyMobilityRules(
  rules: MobilityContextRule[],
  slowZoneThresholdKph = 25,
): { zoneClass: MobilityZoneClass; maximumSpeedKph?: number } | null {
  if (rules.length === 0) return null;
  const speeds = rules
    .map((rule) => rule.maximumSpeedKph)
    .filter((speed): speed is number => typeof speed === "number");
  const minimumSpeed = speeds.length > 0 ? Math.min(...speeds) : undefined;
  if (rules.some((rule) => !rule.rideThroughAllowed || rule.maximumSpeedKph === 0)) {
    return { zoneClass: "no_ride", maximumSpeedKph: minimumSpeed };
  }
  if (rules.some((rule) => !rule.rideEndAllowed)) {
    return { zoneClass: "no_parking", maximumSpeedKph: minimumSpeed };
  }
  if (rules.some((rule) => !rule.rideStartAllowed)) {
    return { zoneClass: "no_start", maximumSpeedKph: minimumSpeed };
  }
  if (rules.some((rule) => rule.stationParking === true)) {
    return { zoneClass: "parking_hub", maximumSpeedKph: minimumSpeed };
  }
  return minimumSpeed !== undefined && minimumSpeed < slowZoneThresholdKph
    ? { zoneClass: "slow_zone", maximumSpeedKph: minimumSpeed }
    : null;
}
