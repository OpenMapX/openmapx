import { type BoundSpan, spanKey } from "./conditions-to-edges.js";
import { SPEED_COVERAGE_HEADER, SPEED_CSV_HEADER } from "./road-conditions-documents.js";
import { type SpeedContribution, SpeedCoverageTracker } from "./speed-coverage.js";

interface SpeedRow {
  wayId: number;
  dir: "f" | "b";
  currentKph: number | null;
  contribution?: SpeedContribution;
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

function parseNonNegativeAsciiInt(str: string, start: number, end: number): number {
  const len = end - start;
  if (len === 0 || len > 15) return -1;
  let value = 0;
  for (let i = start; i < end; i++) {
    const code = str.charCodeAt(i);
    if (code < 48 || code > 57) return -1;
    value = value * 10 + (code - 48);
  }
  return value;
}

function isAsciiTrimWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function nextComma(csv: string, start: number, lineEnd: number): number {
  for (let i = start; i < lineEnd; i++) {
    if (csv.charCodeAt(i) === 44) return i;
  }
  return lineEnd;
}

function isBlankLine(csv: string, start: number, end: number): boolean {
  if (start >= end) return true;
  const first = csv.charCodeAt(start);
  if (first < 127 && !isAsciiTrimWhitespace(first)) return false;
  for (let i = start; i < end; i++) {
    const code = csv.charCodeAt(i);
    if (code >= 127) {
      return csv.slice(start, end).trim() === "";
    }
    if (!isAsciiTrimWhitespace(code)) return false;
  }
  return true;
}

function readKph(csv: string, start: number, end: number): number | null {
  const fast = parseNonNegativeAsciiInt(csv, start, end);
  if (fast !== -1) return fast;
  const raw = csv.slice(start, end).trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Never reinterpret a truncated row as permission to use a whole way. */
export function parseSpeedCsv(
  csv: string,
  partialOnly = false,
): { rows: SpeedRow[]; total: number; coverage?: SpeedCoverageTracker } {
  const rows: SpeedRow[] = [];
  const firstBreak = csv.indexOf("\n");
  const header = (firstBreak < 0 ? csv : csv.slice(0, firstBreak)).trim();
  const annotated = header === SPEED_COVERAGE_HEADER;
  const coverage = annotated && !partialOnly ? new SpeedCoverageTracker() : undefined;
  if (firstBreak === -1) return { rows, total: 0, coverage };
  const validHeader = annotated || header === SPEED_CSV_HEADER;
  let total = 0;
  let remaining = MAX_TOTAL_POINTS;
  // Bound every scan to the current line, including on malformed input.
  for (let start = firstBreak + 1; start < csv.length; ) {
    const lineStart = start;
    const newline = csv.indexOf("\n", lineStart);
    let end = newline < 0 ? csv.length : newline;
    start = end + 1;
    if (csv.charCodeAt(end - 1) === 13) end--;
    if (isBlankLine(csv, lineStart, end)) continue;
    // Malformed rows still count towards the match-rate denominator.
    total++;
    if (!validHeader) continue;

    // Remove exactly one trailing column before validating the complete
    // eight-field speed row. A truncated row must still fail closed.
    let contribution: SpeedContribution | undefined;
    if (annotated) {
      let comma = end - 1;
      while (comma >= lineStart && csv.charCodeAt(comma) !== 44) comma--;
      if (comma < lineStart) continue;
      contribution = coverage?.read(csv.slice(comma + 1, end));
      end = comma;
    }
    const wayEnd = nextComma(csv, lineStart, end);
    if (wayEnd === end) continue;
    const dirStart = wayEnd + 1;
    const dirEnd = nextComma(csv, dirStart, end);
    const dir = dirEnd === dirStart + 1 ? csv[dirStart] : csv.slice(dirStart, dirEnd).trim();
    if (dir !== "f" && dir !== "b") continue;
    let wayId = parseNonNegativeAsciiInt(csv, lineStart, wayEnd);
    if (wayId === -1) wayId = Number(csv.slice(lineStart, wayEnd));
    if (!Number.isSafeInteger(wayId) || wayId <= 0) continue;

    const speedEnd = nextComma(csv, dirEnd + 1, end);
    const freeFlowEnd = nextComma(csv, speedEnd + 1, end);
    const losEnd = nextComma(csv, freeFlowEnd + 1, end);
    if (losEnd === end) continue;
    // Whole-way rows from the publisher need no substring or coordinate arrays.
    if (end === losEnd + 5 && csv.startsWith(",0,1,", losEnd)) {
      if (!partialOnly)
        rows.push({ wayId, dir, contribution, currentKph: readKph(csv, dirEnd + 1, speedEnd) });
      continue;
    }
    const fromEnd = nextComma(csv, losEnd + 1, end);
    const toEnd = nextComma(csv, fromEnd + 1, end);
    if (toEnd === end || nextComma(csv, toEnd + 1, end) !== end) continue;
    const from = csv.slice(losEnd + 1, fromEnd);
    const to = csv.slice(fromEnd + 1, toEnd);
    if (!decimal.test(from) || !decimal.test(to)) continue;
    const startFraction = Number(from);
    const endFraction = Number(to);
    if (!(startFraction >= 0 && startFraction < endFraction && endFraction <= 1)) continue;

    const currentKph = readKph(csv, dirEnd + 1, speedEnd);
    const shape = csv.slice(toEnd + 1, end).trimEnd();
    if (startFraction === 0 && endFraction === 1) {
      if (!partialOnly && !shape) rows.push({ wayId, dir, contribution, currentKph });
      continue;
    }
    if (remaining < 2 || currentKph === null) continue;
    const geometry = shapeOf(shape);
    if (!geometry || geometry.length > remaining) continue;
    remaining -= geometry.length;
    const span = { wayId, dir, startFraction, endFraction, geometry } satisfies BoundSpan;
    rows.push({
      wayId,
      dir,
      contribution,
      currentKph,
      partial: { key: spanKey("speed", span), span },
    });
  }
  return { rows, total, coverage };
}
