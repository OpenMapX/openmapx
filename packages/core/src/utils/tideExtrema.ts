export interface TideSample {
  time: string;
  value: number;
}

export interface TideExtreme {
  time: string;
  value: number;
  type: "H" | "L";
}

export interface TideExtremaOptions {
  /** Minimum swing (in the samples' own units) below which a reversal is noise. */
  minDelta: number;
  /** Extra threshold as a fraction of the series range, added via `max`. Default 0. */
  relativeDelta?: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const middle = sorted[mid];
  if (middle === undefined) return Number.NaN;
  return sorted.length % 2 ? middle : ((sorted[mid - 1] ?? middle) + middle) / 2;
}

interface TimedValue {
  at: number;
  value: number;
}

/**
 * Whether a sample lies within `maxDeviation` of the straight line through two
 * others, in time.
 */
function onLine(
  sample: TimedValue,
  [from, to]: readonly [TimedValue, TimedValue],
  maxDeviation: number,
): boolean {
  const slope = (to.value - from.value) / (to.at - from.at);
  return Math.abs(from.value + slope * (sample.at - from.at) - sample.value) <= maxDeviation;
}

/**
 * Drop spike/sentinel outliers from a gauge series. A sample near the median of
 * its ±`window` neighbours (within `maxDeviation`, in the samples' own units)
 * is good. The tide itself moves away from that median where the neighbours are
 * one-sided (at both ends and beside a gap) and where readings are far apart,
 * so any other sample gets a second look: it is good as well when it continues
 * the good samples beside it. What is left jumped off the curve: a sensor
 * glitch such as IOC's `-1.0` sentinel. One such outlier wrecks both the
 * range/threshold and the extrema, so run this before {@link findTideExtrema}
 * and before plotting the curve.
 */
export function despikeSeries(
  samples: TideSample[],
  maxDeviation: number,
  window = 5,
): TideSample[] {
  if (samples.length <= window * 2) return samples;
  const times = samples.map((sample) => Date.parse(sample.time));
  // A series without parseable times counts as evenly spaced.
  const at = times.every(Number.isFinite) ? times : samples.map((_, i) => i);
  const series = samples.map(({ value }, i): TimedValue => ({ value, at: at[i] ?? i }));
  const good = series.map(({ value }, i) => {
    const neighbours = series.slice(Math.max(0, i - window), i + window + 1);
    return Math.abs(value - median(neighbours.map((sample) => sample.value))) <= maxDeviation;
  });

  const continues = (sample: TimedValue, i: number): boolean => {
    const goodBetween = (from: number, to: number) =>
      series.slice(from, to).filter((_, offset) => good[from + offset]);
    const [before, beforeThat] = goodBetween(Math.max(0, i - window), i).reverse();
    const [after, afterThat] = goodBetween(i + 1, i + 1 + window);
    return (
      (before && after && onLine(sample, [before, after], maxDeviation)) ||
      (before && beforeThat && onLine(sample, [beforeThat, before], maxDeviation)) ||
      (after && afterThat && onLine(sample, [after, afterThat], maxDeviation)) ||
      false
    );
  };
  // Each sample found good can vouch for the next one.
  let found = true;
  while (found) {
    found = false;
    for (const [i, sample] of series.entries()) {
      if (good[i] || !continues(sample, i)) continue;
      good[i] = true;
      found = true;
    }
  }
  return samples.filter((_, i) => good[i]);
}

/**
 * Derive tide highs/lows from a noisy observation series using hysteresis
 * (a "zigzag" peak detector). A reversal is only registered once the series
 * has moved at least `delta = max(minDelta, range * relativeDelta)` away from
 * the running peak/trough.
 *
 * This replaces a naive ±N-sample local-extremum scan, which on raw gauge data
 * reports dozens of spurious highs/lows — and, because it compared
 * non-strictly, flagged flat plateaus as both a high AND a low at the same
 * time. The hysteresis output is noise-free and strictly alternates H/L.
 */
export function findTideExtrema(samples: TideSample[], opts: TideExtremaOptions): TideExtreme[] {
  if (samples.length < 5) return [];

  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const s of samples) {
    if (s.value < lo) lo = s.value;
    if (s.value > hi) hi = s.value;
  }
  const delta = Math.max(opts.minDelta, (hi - lo) * (opts.relativeDelta ?? 0));
  if (!(delta > 0)) return [];

  const [first] = samples;
  if (!first) return [];
  const extrema: TideExtreme[] = [];
  let mn = Number.POSITIVE_INFINITY;
  let mx = Number.NEGATIVE_INFINITY;
  let mnIdx = 0;
  let mxIdx = 0;
  let mnSample = first;
  let mxSample = first;
  // null until the first significant move decides whether to open on a high or low.
  let lookForMax: boolean | null = null;
  // Value of the last confirmed extreme, to gauge whether the trailing swing is real.
  let pivot: number | null = null;

  for (const [i, sample] of samples.entries()) {
    const v = sample.value;
    if (v > mx) {
      mx = v;
      mxIdx = i;
      mxSample = sample;
    }
    if (v < mn) {
      mn = v;
      mnIdx = i;
      mnSample = sample;
    }

    if (lookForMax !== false && v < mx - delta) {
      // Skip index 0: a drop from the first sample means the window opened past
      // a peak — a window edge, not a real turning point. Still transition.
      if (mxIdx > 0) {
        extrema.push({ time: mxSample.time, value: mxSample.value, type: "H" });
      }
      pivot = mxSample.value;
      mn = v;
      mnIdx = i;
      mnSample = sample;
      lookForMax = false;
    } else if (lookForMax !== true && v > mn + delta) {
      if (mnIdx > 0) {
        extrema.push({ time: mnSample.time, value: mnSample.value, type: "L" });
      }
      pivot = mnSample.value;
      mx = v;
      mxIdx = i;
      mxSample = sample;
      lookForMax = true;
    }
  }

  // Emit the final turning point. Hysteresis only confirms an extreme once the
  // series reverses past `delta`, so a peak/trough sitting at the very end of
  // the window (e.g. a recent high near "now") would otherwise be dropped.
  // Require it to be an actual turn (not the last sample) and ≥ delta from the
  // last pivot, so a still-rising/falling tail isn't reported as an extreme.
  const lastIdx = samples.length - 1;
  if (pivot !== null) {
    if (lookForMax && mxIdx < lastIdx && mxSample.value - pivot >= delta) {
      extrema.push({ time: mxSample.time, value: mxSample.value, type: "H" });
    } else if (lookForMax === false && mnIdx < lastIdx && pivot - mnSample.value >= delta) {
      extrema.push({ time: mnSample.time, value: mnSample.value, type: "L" });
    }
  }

  return extrema;
}
