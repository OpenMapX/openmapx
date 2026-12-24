import { describe, expect, it } from "vitest";
import { despikeSeries, findTideExtrema } from "./tideExtrema";

// Synthesize a sampled sine with optional noise. `t` in hours.
function series(
  hours: number,
  stepMin: number,
  amplitude: number,
  periodH: number,
  noise = 0,
): { time: string; value: number }[] {
  const out: { time: string; value: number }[] = [];
  for (let m = 0; m <= hours * 60; m += stepMin) {
    const t = m / 60;
    const wobble = noise ? (((m * 9301 + 49297) % 233280) / 233280 - 0.5) * 2 * noise : 0;
    out.push({
      time: new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString(),
      value: amplitude * Math.sin((2 * Math.PI * t) / periodH) + wobble,
    });
  }
  return out;
}

const METRES = { maxDeviation: 0.25, maxBend: 0.5 };

describe("findTideExtrema", () => {
  it("finds the expected number of alternating extrema on a clean semidiurnal curve", () => {
    // 24h, 12.42h period → ~2 highs + ~2 lows; amplitude 1m.
    const extrema = findTideExtrema(series(24, 6, 1, 12.42), {
      minDelta: 0.03,
      relativeDelta: 0.1,
    });
    // ~2 cycles over 24h → a handful of extrema, not dozens.
    expect(extrema.length).toBeGreaterThanOrEqual(2);
    expect(extrema.length).toBeLessThanOrEqual(6);
    // strictly alternating
    for (const [i, extreme] of extrema.entries()) {
      if (i > 0) expect(extreme.type).not.toBe(extrema[i - 1]?.type);
    }
  });

  it("rejects sensor noise instead of reporting dozens of micro-extrema", () => {
    // Same tide with 2cm noise sampled every minute (the bug's conditions).
    const noisy = series(24, 1, 1, 12.42, 0.02);
    const extrema = findTideExtrema(noisy, { minDelta: 0.03, relativeDelta: 0.1 });
    expect(extrema.length).toBeLessThanOrEqual(5);
    for (const [i, extreme] of extrema.entries()) {
      if (i > 0) expect(extreme.type).not.toBe(extrema[i - 1]?.type);
    }
  });

  it("emits a recent peak that sits near the end of the window (trailing extreme)", () => {
    // Descend to a trough, rise to a peak, then dip slightly — like a station's
    // past-24h ending just after a midday high (the Trieste/Poreč case).
    const pts: { time: string; value: number }[] = [];
    let m = 0;
    const push = (value: number) => {
      pts.push({ time: new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString(), value });
      m += 10;
    };
    for (let v = 0.5; v >= -1; v -= 0.1) push(Number(v.toFixed(2))); // down to trough
    for (let v = -0.9; v <= 1; v += 0.1) push(Number(v.toFixed(2))); // up to peak
    push(0.95);
    push(0.9); // small post-peak dip at the very end
    const extrema = findTideExtrema(pts, { minDelta: 0.03, relativeDelta: 0.12 });
    expect(extrema.map((e) => e.type)).toEqual(["L", "H"]);
  });

  it("despikeSeries removes a sentinel outlier so it doesn't spawn spurious extrema", () => {
    const clean = series(24, 6, 1, 12.42);
    const withSpike = clean.map((s, i) => (i === 20 ? { ...s, value: -1 } : s));
    const before = findTideExtrema(withSpike, { minDelta: 0.03, relativeDelta: 0.12 });
    const after = findTideExtrema(despikeSeries(withSpike, METRES), {
      minDelta: 0.03,
      relativeDelta: 0.12,
    });
    // The spike injects spurious H/L around index 20; despiking removes them.
    expect(after.length).toBeLessThan(before.length);
    expect(despikeSeries(withSpike, METRES)).toHaveLength(withSpike.length - 1);
  });

  describe("despikeSeries on readings that are far apart", () => {
    const START_HOURS = [0, 1.5, 3, 4.5, 6, 7.5, 9, 10.5];
    /** The last 24 hours of a semidiurnal tide, starting `start` hours into it. */
    const tide = (start: number, stepMin: number, amplitude: number) =>
      series(24 + start, stepMin, amplitude, 12.42).slice((start * 60) / stepMin);

    it("keeps every reading of a tide, the newest ones included", () => {
      for (const start of START_HOURS) {
        for (const [stepMin, amplitude] of [
          [1, 6],
          [10, 1.75],
          [15, 1.75],
          [15, 6],
          [60, 0.5],
          [60, 1.75],
          [60, 3],
        ] as const) {
          const readings = tide(start, stepMin, amplitude);
          expect(despikeSeries(readings, METRES)).toEqual(readings);
        }
      }
    });

    it("keeps the readings on both sides of a gap", () => {
      for (const start of START_HOURS) {
        const readings = tide(start, 15, 1.75).filter((_, i) => i < 40 || i > 42);
        expect(despikeSeries(readings, METRES)).toEqual(readings);
      }
    });

    it("still drops spikes everywhere, the newest reading included", () => {
      for (const start of START_HOURS) {
        const readings = tide(start, 15, 1.75);
        const last = readings.length - 1;
        for (const spikes of [[0], [1], [30], [30, 31, 32], [last - 1], [last], [last - 1, last]]) {
          const broken = readings.map((reading, i) =>
            spikes.includes(i) ? { ...reading, value: -9 } : reading,
          );
          expect(despikeSeries(broken, METRES)).toEqual(
            readings.filter((_, i) => !spikes.includes(i)),
          );
        }
      }
    });

    it("drops one or two spikes from hourly readings and nothing else", () => {
      for (const start of START_HOURS.filter(Number.isInteger)) {
        const readings = tide(start, 60, 1.75);
        const last = readings.length - 1;
        for (const spikes of [[0], [1], [12], [12, 13], [last - 1], [last]]) {
          const broken = readings.map((reading, i) =>
            spikes.includes(i) ? { ...reading, value: -9 } : reading,
          );
          expect(despikeSeries(broken, METRES)).toEqual(
            readings.filter((_, i) => !spikes.includes(i)),
          );
        }
      }
    });

    it("keeps the curve on both sides of a jump in the gauge's zero", () => {
      const readings = tide(0, 15, 1.75).map((reading, i) =>
        i < 40 ? reading : { ...reading, value: reading.value + 5 },
      );
      expect(despikeSeries(readings, METRES)).toEqual(readings);
    });

    it("takes readings without a parseable time as read every minute", () => {
      const readings = tide(3, 1, 1.75).map((reading, i) => ({ ...reading, time: `#${i}` }));
      expect(despikeSeries(readings, METRES)).toEqual(readings);
    });
  });

  it("never emits a high and a low at the same flat plateau", () => {
    const flat = Array.from({ length: 60 }, (_, m) => ({
      time: new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString(),
      value: -0.7,
    }));
    expect(findTideExtrema(flat, { minDelta: 0.03, relativeDelta: 0.1 })).toEqual([]);
  });
});
