import { type BoundSpan, spanKey } from "./conditions-to-edges.js";
import { SPEED_CSV_HEADER } from "./road-conditions-documents.js";

interface SpeedRow {
  wayId: number;
  dir: "f" | "b";
  currentKph: number | null;
  partial?: { key: string; span: BoundSpan };
}

// The feed is untrusted. Bound both the trace request and the total size of
// the expanded coordinate arrays, independently of the CSV byte limit.
const MAX_SHAPE_POINTS = 2048;
const MAX_TOTAL_POINTS = 350_000;
const decimal = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;

function shapeOf(text: string): [number, number][] | null {
  const vertices = text.split(";", MAX_SHAPE_POINTS + 1);
  if (vertices.length < 2 || vertices.length > MAX_SHAPE_POINTS) return null;
  const geometry: [number, number][] = [];
  for (const vertex of vertices) {
    const pair = vertex.split(" ", 3);
    if (pair.length !== 2 || !decimal.test(pair[0] ?? "") || !decimal.test(pair[1] ?? ""))
      return null;
    const lon = Number(pair[0]),
      lat = Number(pair[1]);
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)) return null;
    geometry.push([lon, lat]);
  }
  return geometry;
}

/** Never reinterpret a truncated row as permission to use a whole way. */
export function parseSpeedCsv(
  csv: string,
  partialOnly = false,
): { rows: SpeedRow[]; total: number } {
  const firstBreak = csv.indexOf("\n");
  const header = csv.slice(0, firstBreak).trim();
  const rows: SpeedRow[] = [];
  let total = 0,
    remaining = MAX_TOTAL_POINTS;
  // Scan one record at a time. Even a CSV made entirely of newlines stays bounded.
  for (let i = firstBreak; i >= 0 && i < csv.length; ) {
    const start = i + 1;
    i = csv.indexOf("\n", start);
    const line = csv.slice(start, i < 0 ? csv.length : i).trimEnd();
    if (!line) continue;
    total++;
    if (header !== SPEED_CSV_HEADER) continue;
    if (partialOnly && !line.includes(";")) continue;
    const parts = line.split(",", 9);
    if (parts.length !== 8) continue;
    const wayId = Number(parts[0]),
      dir = parts[1]?.trim();
    if (!Number.isSafeInteger(wayId) || wayId <= 0 || (dir !== "f" && dir !== "b")) continue;
    const kph = parts[2]?.trim() ? Number(parts[2]) : Number.NaN;
    const row: SpeedRow = { wayId, dir, currentKph: Number.isFinite(kph) ? kph : null };
    const startFraction = Number(parts[5]),
      endFraction = Number(parts[6]);
    if (
      !decimal.test(parts[5] ?? "") ||
      !decimal.test(parts[6] ?? "") ||
      !(startFraction >= 0 && startFraction < endFraction && endFraction <= 1)
    )
      continue;
    const shape = parts[7] ?? "";
    if (startFraction === 0 && endFraction === 1) {
      if (shape !== "") continue;
    } else {
      if (remaining < 2 || row.currentKph === null) continue;
      const geometry = shapeOf(shape);
      if (!geometry || geometry.length > remaining) continue;
      remaining -= geometry.length;
      const span = { wayId, dir, startFraction, endFraction, geometry } satisfies BoundSpan;
      row.partial = { key: spanKey("speed", span), span };
    }
    rows.push(row);
  }
  return { rows, total };
}
