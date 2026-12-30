/**
 * Pure encoder for Valhalla's `TrafficSpeed` record (`valhalla/baldr/traffictile.h`,
 * source-verified against master 2026-07-04).
 *
 * `TrafficSpeed` is one 8-byte little-endian bitfield, LSB-first:
 * - `overall_encoded_speed`: bits 0-6
 * - `encoded_speed1`: bits 7-13
 * - `encoded_speed2`: bits 14-20
 * - `encoded_speed3`: bits 21-27
 * - `breakpoint1`: bits 28-35
 * - `breakpoint2`: bits 36-43
 * - `congestion1`: bits 44-49
 * - `congestion2`: bits 50-55
 * - `congestion3`: bits 56-61
 * - `has_incidents`: bit 62
 * - `spare`: bit 63
 *
 * Speeds are stored as `kph >> 1` (2 km/h resolution). `127` is the
 * `UNKNOWN_TRAFFIC_SPEED_RAW` sentinel, never a real speed. `breakpoint1 == 0`
 * marks the record invalid/no-data (an all-zero record, as a fresh skeleton
 * contains, means "no live data"). A **valid record with overall speed `0`
 * means CLOSED**: `0` must never be written to represent "no data"; that's
 * what the unknown sentinel + `breakpoint1 = 0` is for.
 */

/** Max real (non-sentinel) `kph >> 1` value; 127 is reserved for "unknown". */
const MAX_REAL_ENCODED_SPEED = 126;
/** `UNKNOWN_TRAFFIC_SPEED_RAW` from `traffictile.h`. */
const UNKNOWN_TRAFFIC_SPEED_RAW = 127;
/** `breakpoint1`/`breakpoint2` value meaning "whole edge is one subsegment". */
const WHOLE_EDGE_BREAKPOINT = 255;

/**
 * The speed Valhalla reads back from a record written for `kph`: even, at most
 * 252 km/h; `null` for a value the record holds as "unknown".
 */
export function representableTrafficSpeed(kph: number | null): number | null {
  if (kph === null || !Number.isFinite(kph) || kph < 2) return null;
  return Math.min(Math.floor(kph / 2), MAX_REAL_ENCODED_SPEED) * 2;
}

/**
 * Encodes a live speed (km/h) as an 8-byte little-endian `TrafficSpeed`
 * record. `null` (and any unrepresentable sub-2 km/h or non-finite input, treated the
 * same as `null`) produces the "unknown" sentinel record: used to clear a
 * previously-written edge back to "no live data".
 */
export function encodeTrafficSpeed(kph: number | null): Buffer {
  const buf = Buffer.alloc(8);

  const isUnknown = kph === null || !Number.isFinite(kph) || kph < 2;

  const overallEncodedSpeed = isUnknown
    ? UNKNOWN_TRAFFIC_SPEED_RAW
    : Math.min(Math.floor(kph / 2), MAX_REAL_ENCODED_SPEED);
  const encodedSpeed1 = overallEncodedSpeed;
  const breakpoint1 = isUnknown ? 0 : WHOLE_EDGE_BREAKPOINT;
  const breakpoint2 = isUnknown ? 0 : WHOLE_EDGE_BREAKPOINT;

  const value =
    (BigInt(overallEncodedSpeed) << 0n) |
    (BigInt(encodedSpeed1) << 7n) |
    (0n << 14n) | // encoded_speed2
    (0n << 21n) | // encoded_speed3
    (BigInt(breakpoint1) << 28n) |
    (BigInt(breakpoint2) << 36n) |
    (0n << 44n) | // congestion1
    (0n << 50n) | // congestion2
    (0n << 56n) | // congestion3
    (0n << 62n) | // has_incidents
    (0n << 63n); // spare

  buf.writeBigUInt64LE(value, 0);
  return buf;
}

/**
 * A CLOSED edge: valid record (`breakpoint1 = 255`) with overall speed 0.
 * Valhalla's `TrafficSpeed::closed()` is exactly `breakpoint1 != 0 &&
 * overall_encoded_speed == 0`; costings then refuse the edge unless the
 * request sets `ignore_closures`. Distinct from `encodeTrafficSpeed(null)`,
 * which is the "no data" sentinel.
 */
export function encodeClosedTrafficSpeed(): Buffer {
  const buf = Buffer.alloc(8);
  const value = (BigInt(WHOLE_EDGE_BREAKPOINT) << 28n) | (BigInt(WHOLE_EDGE_BREAKPOINT) << 36n);
  buf.writeBigUInt64LE(value, 0);
  return buf;
}

/** One verified measurement in travel order on a single directed edge. */
export interface SpeedPiece {
  from: number;
  to: number;
  kph: number;
}

export interface MeasuredSpeed<T> {
  record: Buffer;
  /** Speed over measured distance only, before Valhalla's 2 km/h quantization. */
  kph: number;
  /** Known length in Valhalla breakpoint units (out of 255). */
  covered: number;
  contributors: T[];
}

// Division can put an exact 30 km/h just below 30 and lose a whole 2 km/h step.
function meanSpeed(length: number, time: number): number {
  const speed = length / time;
  const nearest = Math.round(speed);
  return Math.abs(speed - nearest) <= Number.EPSILON * speed * 2 ? nearest : speed;
}

/**
 * TrafficSpeed has two cuts and at most three sections. Unknown sections
 * must be 127, never zero (a closure). Valhalla blends the overall speed
 * with its own fallback in proportion to the length of the known sections.
 * Combine touching measurements by travel time. Never fill gaps to fit.
 */
export function measuredSpeed<T extends SpeedPiece>(
  readings: readonly T[],
  cap = Infinity,
): MeasuredSpeed<T> | null {
  if (!(cap >= 2)) return null;
  const pieces = readings.toSorted((a, b) => a.from - b.from);
  const runs: { end: number; speed: number }[] = [];
  const contributors: T[] = [];
  let covered = 0,
    time = 0,
    cursor = 0;
  for (let i = 0; i < pieces.length; ) {
    const first = pieces[i];
    if (!first || !(first.from >= 0 && first.from < first.to && first.to <= 1)) return null;
    let j = i + 1,
      end = first.to;
    while (j < pieces.length) {
      const next = pieces[j];
      if (!next || next.from < end) return null;
      if (next.from !== end) break;
      if (!(next.to > next.from && next.to <= 1)) return null;
      end = next.to;
      j++;
    }
    // Round the outside of each continuous stretch inward, once. A
    // sub-resolution gap still leaves at least one unknown unit.
    const lo = Math.ceil(first.from * 255),
      hi = Math.floor(end * 255);
    let elapsed = 0;
    for (; i < j; i++) {
      const piece = pieces[i];
      if (!piece) return null;
      const length = Math.min(hi, piece.to * 255) - Math.max(lo, piece.from * 255);
      if (length <= 0) continue;
      if (representableTrafficSpeed(piece.kph) === null) return null;
      elapsed += length / Math.min(piece.kph, cap, MAX_REAL_ENCODED_SPEED * 2);
      if (piece.kph <= cap) contributors.push(piece);
    }
    if (hi <= lo) continue;
    if (lo > cursor) runs.push({ end: lo, speed: UNKNOWN_TRAFFIC_SPEED_RAW });
    const speed = representableTrafficSpeed(meanSpeed(hi - lo, elapsed));
    if (speed === null) return null;
    runs.push({ end: hi, speed: speed / 2 });
    if (runs.length > 3) return null;
    cursor = hi;
    covered += hi - lo;
    time += elapsed;
  }
  const firstRun = runs[0];
  if (!firstRun) return null;
  if (cursor < 255) runs.push({ end: 255, speed: UNKNOWN_TRAFFIC_SPEED_RAW });
  if (runs.length > 3) return null;
  const kph = meanSpeed(covered, time);
  const overall = representableTrafficSpeed(kph);
  if (overall === null) return null;
  const record = Buffer.alloc(8);
  record.writeBigUInt64LE(
    BigInt(overall / 2) |
      (BigInt(firstRun.speed) << 7n) |
      (BigInt(runs[1]?.speed ?? UNKNOWN_TRAFFIC_SPEED_RAW) << 14n) |
      (BigInt(runs[2]?.speed ?? UNKNOWN_TRAFFIC_SPEED_RAW) << 21n) |
      (BigInt(firstRun.end) << 28n) |
      (BigInt(runs[1]?.end ?? 255) << 36n),
  );
  return { record, kph, covered, contributors };
}
