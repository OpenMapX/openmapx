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

export interface DespikeOptions {
  /** How far a reading may lie off the curve, in the samples' own units. */
  maxDeviation: number;
  /**
   * How far the curve itself may bend away from a straight line, in the samples'
   * own units per hour². A tide ranging 8 m needs 0.5 m.
   */
  maxBend: number;
  /** The most readings in a row that may be spikes. Default 5. */
  maxRun?: number;
}

interface Reading {
  sample: TideSample;
  /** Hours. */
  at: number;
  value: number;
}

/** Readings that form a curve, linked from the last one back. */
interface Chain {
  reading: Reading;
  /** The readings in it, less `maxRun` for each break in the curve. */
  score: number;
  previous?: Chain;
  /** The curve breaks before this reading. */
  startsCurve: boolean;
}

/** Whether a reading lies on the curve through two others, which bends more the further apart they are. */
function onCurve(
  { at, value }: Reading,
  from: Reading,
  to: Reading,
  { maxDeviation, maxBend }: DespikeOptions,
): boolean {
  const slope = (to.value - from.value) / (to.at - from.at);
  const expected = from.value + slope * (at - from.at);
  const bend = maxBend * Math.abs((at - from.at) * (at - to.at));
  return Math.abs(value - expected) <= maxDeviation + bend;
}

function better(a: Chain | undefined, b: Chain): Chain {
  return a && a.score >= b.score ? a : b;
}

/**
 * Drop spike/sentinel outliers from a gauge series, such as IOC's `-1.0`. One
 * such outlier wrecks both the range/threshold and the extrema, so run this
 * before {@link findTideExtrema} and before plotting the curve.
 *
 * What stays is the largest set of readings that forms a curve, where each lies
 * between the two beside it. Judging the set and not each reading by its
 * neighbours keeps a steep or coarsely sampled tide whole, the readings at both
 * ends and beside a gap included. A curve may break and go on elsewhere, after
 * the gauge was moved say, when more than `maxRun` readings follow there.
 */
export function despikeSeries(samples: TideSample[], options: DespikeOptions): TideSample[] {
  const { maxRun = 5 } = options;
  if (samples.length <= maxRun * 2) return samples;
  const times = samples.map((sample) => Date.parse(sample.time) / 3_600_000);
  // A series without parseable times counts as read every minute.
  const timed = times.every(Number.isFinite);
  const readings = samples.map(
    (sample, i): Reading => ({
      sample,
      value: sample.value,
      at: timed ? (times[i] ?? 0) : i / 60,
    }),
  );

  let best: Chain | undefined;
  // The best chains ending in each of the last readings, the newest reading first.
  const recent: Chain[][] = [];
  for (const reading of readings) {
    const resumed = best && best.score > maxRun ? best : undefined;
    const ending: Chain[] = [
      {
        reading,
        score: 1 + (resumed ? resumed.score - maxRun : 0),
        previous: resumed,
        startsCurve: true,
      },
    ];
    for (const chains of recent) {
      let longest: Chain | undefined;
      for (const chain of chains) {
        const { previous, startsCurve } = chain;
        if (startsCurve || !previous || onCurve(chain.reading, previous.reading, reading, options))
          longest = better(longest, chain);
      }
      if (longest)
        ending.push({ reading, score: longest.score + 1, previous: longest, startsCurve: false });
    }
    best = ending.reduce(better, best);
    recent.unshift(ending);
    recent.length = Math.min(recent.length, maxRun + 1);
  }

  const kept: Reading[] = [];
  for (let chain = best; chain; chain = chain.previous) kept.unshift(chain.reading);
  // Nothing lies beyond the first and the last reading, so they have to continue the curve.
  const [first, second, third] = kept;
  if (first && second && third && !onCurve(first, second, third, options)) kept.shift();
  const [last, beforeLast, beforeThat] = kept.slice(-3).reverse();
  if (last && beforeLast && beforeThat && !onCurve(last, beforeThat, beforeLast, options))
    kept.pop();
  return kept.map((reading) => reading.sample);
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
