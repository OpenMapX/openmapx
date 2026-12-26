/**
 * Pure encoder for Valhalla's predicted-speed DCT-II payload
 * (`valhalla/baldr/utils.cc` / `predictedspeeds.h`, source-verified against
 * pyvalhalla's `compress_speed_buckets` / `encode_compressed_speeds`).
 *
 * A week is modeled as `BUCKETS_PER_WEEK` (2016) five-minute speed buckets
 * (7 days x 24 hours x 12 buckets/hour, Sunday-first). Valhalla compresses
 * that into `COEFFICIENT_COUNT` (200) DCT-II coefficients, rounds each to an
 * int16, and serializes them as 200 big-endian 2-byte values (400 bytes),
 * base64-encoded for storage in the traffic tile.
 */

/** Five-minute buckets in a full week: 7 days x 24 hours x 12 buckets/hour. */
const BUCKETS_PER_WEEK = 2016;
/** Number of DCT-II coefficients Valhalla keeps (the low-frequency ones). */
const COEFFICIENT_COUNT = 200;
/** Buckets per hour (5-minute resolution). */
const BUCKETS_PER_HOUR = 12;
/** Hours per day. */
const HOURS_PER_DAY = 24;
/** Days per week. */
const DAYS_PER_WEEK = 7;
/** Hourly speeds in one weekly profile: 7 days x 24 hours. */
export const HOURS_PER_WEEK = HOURS_PER_DAY * DAYS_PER_WEEK;
/** Valhalla clamps predicted speeds to this range; out-of-range inputs are clamped, never rejected. */
const MIN_SPEED_KPH = 5;
const MAX_SPEED_KPH = 140;
const DCT_SCALE = Math.sqrt(2 / BUCKETS_PER_WEEK);
const INV_SQRT2 = 1 / Math.sqrt(2);

/**
 * Lazily-built 200 x 2016 cosine matrix (~3.2 MB) for arbitrary 5-minute bucket
 * inputs. Stored unscaled so applying the DC factor and DCT scale after the
 * inner summation preserves the exact IEEE-754 operation order of the direct
 * formula.
 */
let cosMatrix2016: Float64Array | null = null;
/**
 * Lazily-built 200 x 168 hourly-collapsed cosine matrix (~269 KB). Because each
 * hour repeats one clamped speed across 12 consecutive 5-minute buckets, the 12
 * cosine weights per hour factor out and sum once at initialization instead of
 * per road way.
 */
let cosMatrix168: Float64Array | null = null;

/** Synchronous scratch buffers shared across calls to avoid per-way allocations. */
const bucketsScratch = new Float64Array(BUCKETS_PER_WEEK);
const hourlyScratch = new Float64Array(HOURS_PER_WEEK);
const encodedScratch = Buffer.allocUnsafe(COEFFICIENT_COUNT * 2);

function getCosMatrix2016(): Float64Array {
  if (cosMatrix2016 !== null) return cosMatrix2016;
  const table = new Float64Array(COEFFICIENT_COUNT * BUCKETS_PER_WEEK);
  const angleStep = Math.PI / BUCKETS_PER_WEEK;
  for (let c = 0; c < COEFFICIENT_COUNT; c++) {
    const rowOffset = c * BUCKETS_PER_WEEK;
    for (let b = 0; b < BUCKETS_PER_WEEK; b++) {
      table[rowOffset + b] = Math.cos(angleStep * (b + 0.5) * c);
    }
  }
  cosMatrix2016 = table;
  return table;
}

function getCosMatrix168(): Float64Array {
  if (cosMatrix168 !== null) return cosMatrix168;
  const table = new Float64Array(COEFFICIENT_COUNT * HOURS_PER_WEEK);
  const angleStep = Math.PI / BUCKETS_PER_WEEK;
  for (let c = 0; c < COEFFICIENT_COUNT; c++) {
    const rowOffset = c * HOURS_PER_WEEK;
    for (let h = 0; h < HOURS_PER_WEEK; h++) {
      let sum = 0;
      const base = h * BUCKETS_PER_HOUR;
      for (let k = 0; k < BUCKETS_PER_HOUR; k++) {
        sum += Math.cos(angleStep * (base + k + 0.5) * c);
      }
      table[rowOffset + h] = sum;
    }
  }
  cosMatrix168 = table;
  return table;
}

/**
 * Rounds half away from zero, matching C++ `roundf`/`std::round` (which
 * Valhalla's encoder uses) rather than JS `Math.round` (which rounds half
 * toward +infinity). They diverge only at an exact `x.5` boundary for negative
 * values — `Math.round(-2.5) === -2` but `roundf(-2.5) === -3` — which would
 * flip a coefficient by ±1 and produce a different base64.
 */
export function roundHalfAwayFromZero(x: number): number {
  return Math.sign(x) * Math.round(Math.abs(x));
}

/**
 * Expands 168 hourly speeds (Sunday-first, `hourly[24*day + hour]`) into the
 * 2016 five-minute buckets Valhalla's DCT-II encoder expects. A `null` hour
 * falls back to `freeFlowKph`. The bake skips profiles that are not exactly
 * one week of hours long before they reach this function; an hour past the end
 * of a shorter one is still treated as `null` rather than encoded as NaN.
 * Every value is clamped to `[5, 140]` km/h — Valhalla only warns on
 * out-of-range predicted speeds, it never re-clamps them itself, so clamping
 * happens here before encoding.
 */
export function expandHourlyToBuckets(
  hourly: readonly (number | null)[],
  freeFlowKph: number,
): number[] {
  const buckets = new Array<number>(BUCKETS_PER_WEEK);
  for (let d = 0; d < DAYS_PER_WEEK; d++) {
    for (let h = 0; h < HOURS_PER_DAY; h++) {
      // An hour the profile does not reach is as unknown as a `null` one.
      const raw = hourly[HOURS_PER_DAY * d + h] ?? null;
      const value = raw === null ? freeFlowKph : raw;
      const clamped = Math.min(MAX_SPEED_KPH, Math.max(MIN_SPEED_KPH, value));
      const base = BUCKETS_PER_HOUR * HOURS_PER_DAY * d + BUCKETS_PER_HOUR * h;
      for (let k = 0; k < BUCKETS_PER_HOUR; k++) {
        buckets[base + k] = clamped;
      }
    }
  }
  return buckets;
}

/**
 * Encodes 2016 five-minute speed buckets as Valhalla's base64 predicted-speed
 * payload: a forward DCT-II down to 200 coefficients, each rounded to an
 * int16, serialized as 200 big-endian 2-byte values (400 bytes) and
 * base64-encoded. Matches pyvalhalla's `compress_speed_buckets` +
 * `encode_compressed_speeds` byte-for-byte.
 */
export function encodePredictedSpeeds(buckets2016: readonly number[]): string {
  if (buckets2016.length < BUCKETS_PER_WEEK) {
    throw new RangeError("Predicted speeds need 2016 buckets");
  }
  for (let b = 0; b < BUCKETS_PER_WEEK; b++) {
    const speed = buckets2016[b];
    if (speed === undefined) throw new RangeError("Predicted speeds need 2016 buckets");
    bucketsScratch[b] = speed;
  }

  const cos = getCosMatrix2016();
  for (let c = 0; c < COEFFICIENT_COUNT; c++) {
    let sum = 0;
    const rowOffset = c * BUCKETS_PER_WEEK;
    for (let b = 0; b < BUCKETS_PER_WEEK; b++) {
      sum += (bucketsScratch[b] as number) * (cos[rowOffset + b] as number);
    }
    if (c === 0) sum *= INV_SQRT2;
    sum *= DCT_SCALE;

    // roundHalfAwayFromZero matches Valhalla's roundf, not JS Math.round.
    const rounded = roundHalfAwayFromZero(sum);
    const clamped = Math.min(32767, Math.max(-32768, rounded));
    encodedScratch.writeInt16BE(clamped, c * 2);
  }

  return encodedScratch.toString("base64");
}

/**
 * Encodes 168 hourly speeds (Sunday-first, `hourly[24*day + hour]`) directly
 * into Valhalla's base64 predicted-speed payload using the algebraically
 * collapsed 200 x 168 DCT-II cosine matrix, avoiding per-way 2016-element
 * expansion and matching `encodePredictedSpeeds(expandHourlyToBuckets(...))`.
 */
export function encodeHourlyPredictedSpeeds(
  hourly: readonly (number | null)[],
  freeFlowKph: number,
): string {
  for (let h = 0; h < HOURS_PER_WEEK; h++) {
    const raw = hourly[h] ?? null;
    const value = raw === null ? freeFlowKph : raw;
    hourlyScratch[h] = Math.min(MAX_SPEED_KPH, Math.max(MIN_SPEED_KPH, value));
  }

  const cos = getCosMatrix168();
  for (let c = 0; c < COEFFICIENT_COUNT; c++) {
    let sum = 0;
    const rowOffset = c * HOURS_PER_WEEK;
    for (let h = 0; h < HOURS_PER_WEEK; h++) {
      sum += (hourlyScratch[h] as number) * (cos[rowOffset + h] as number);
    }
    if (c === 0) sum *= INV_SQRT2;
    sum *= DCT_SCALE;

    // roundHalfAwayFromZero matches Valhalla's roundf, not JS Math.round.
    const rounded = roundHalfAwayFromZero(sum);
    const clamped = Math.min(32767, Math.max(-32768, rounded));
    encodedScratch.writeInt16BE(clamped, c * 2);
  }

  return encodedScratch.toString("base64");
}
