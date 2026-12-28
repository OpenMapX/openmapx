import { describe, expect, it } from "vitest";
import {
  encodeHourlyPredictedSpeeds,
  encodePredictedSpeeds,
  expandHourlyToBuckets,
  HOURS_PER_WEEK,
  roundHalfAwayFromZero,
} from "../jobs/traffic/predicted-encode.js";
import fixtures from "./fixtures/predicted-speeds.json" with { type: "json" };

/** Unoptimized direct DCT-II formula used as an independent reference in tests. */
function referenceEncodePredictedSpeeds(buckets2016: readonly number[]): string {
  const buf = Buffer.alloc(400);
  const dctScale = Math.sqrt(2 / 2016);
  for (let c = 0; c < 200; c++) {
    let sum = 0;
    for (let b = 0; b < 2016; b++) {
      sum += (buckets2016[b] as number) * Math.cos((Math.PI / 2016) * (b + 0.5) * c);
    }
    if (c === 0) sum *= 1 / Math.sqrt(2);
    sum *= dctScale;
    const rounded = roundHalfAwayFromZero(sum);
    buf.writeInt16BE(Math.min(32767, Math.max(-32768, rounded)), c * 2);
  }
  return buf.toString("base64");
}

describe("roundHalfAwayFromZero", () => {
  it("rounds half away from zero (matching C++ roundf, not JS Math.round)", () => {
    expect(roundHalfAwayFromZero(2.5)).toBe(3);
    expect(roundHalfAwayFromZero(-2.5)).toBe(-3);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(2.4)).toBe(2);
    expect(roundHalfAwayFromZero(-2.6)).toBe(-3);
  });
});

// The fixture generator repeats `hourly_day` for all seven days of the week.
const rushWeek: number[] = Array.from({ length: 7 }, () => fixtures.rush.hourly_day).flat();

describe("expandHourlyToBuckets", () => {
  it("expands 168 hourly values into 2016 five-minute buckets", () => {
    expect(rushWeek).toHaveLength(168);
    const buckets = expandHourlyToBuckets(rushWeek, fixtures.rush.freeFlow);
    expect(buckets).toHaveLength(2016);
    expect(buckets).toEqual(fixtures.rush.buckets2016);
  });

  it("repeats each hourly value across its 12 five-minute buckets (Sunday-first)", () => {
    // Monday 08:00 -> index 288*1 + 12*8 = 384, hourly_day[8] = 45.
    const buckets = expandHourlyToBuckets(rushWeek, fixtures.rush.freeFlow);
    expect(buckets[384]).toBe(45);
    // whole hour block (12 buckets) shares the same value
    for (let k = 0; k < 12; k++) expect(buckets[384 + k]).toBe(45);
  });

  it("falls back to freeFlow for a null hour", () => {
    const hourly = Array<number | null>(168).fill(30);
    hourly[24 * 1 + 8] = null; // Monday 08:00
    const buckets = expandHourlyToBuckets(hourly, 90);
    const idx = 288 * 1 + 12 * 8;
    for (let k = 0; k < 12; k++) expect(buckets[idx + k]).toBe(90);
  });

  it("clamps values to [5, 140]", () => {
    const hourly = Array<number | null>(168).fill(200);
    hourly[0] = 1;
    const buckets = expandHourlyToBuckets(hourly, 50);
    expect(buckets[0]).toBe(5);
    expect(buckets[12]).toBe(140);
  });
});

describe("encodePredictedSpeeds", () => {
  it("matches pyvalhalla exactly for an all-50 flat week", () => {
    expect(encodePredictedSpeeds(fixtures.all50.buckets2016)).toBe(fixtures.all50.base64);
  });

  it("matches pyvalhalla exactly for the rush-hour week", () => {
    expect(encodePredictedSpeeds(fixtures.rush.buckets2016)).toBe(fixtures.rush.base64);
  });

  it("rejects short or sparse bucket arrays", () => {
    expect(() => encodePredictedSpeeds(new Array<number>(2015).fill(50))).toThrow(RangeError);
    const sparse = new Array<number>(2016).fill(50);
    delete sparse[1024];
    expect(() => encodePredictedSpeeds(sparse)).toThrow(RangeError);
  });
});

describe("encodeHourlyPredictedSpeeds", () => {
  it("matches pyvalhalla fixtures exactly without expanding to 2016 buckets", () => {
    expect(encodeHourlyPredictedSpeeds(fixtures.all50.hourly, fixtures.all50.freeFlow)).toBe(
      fixtures.all50.base64,
    );
    expect(encodeHourlyPredictedSpeeds(rushWeek, fixtures.rush.freeFlow)).toBe(
      fixtures.rush.base64,
    );
  });

  it("matches the naive DCT-II reference bit-for-bit across boundary, clamped, null, short, and randomized profiles", () => {
    let seed = 20260709;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const cases: Array<{ hourly: (number | null)[]; freeFlow: number }> = [
      { hourly: Array<number>(HOURS_PER_WEEK).fill(5), freeFlow: 50 },
      { hourly: Array<number>(HOURS_PER_WEEK).fill(140), freeFlow: 50 },
      { hourly: Array<number>(HOURS_PER_WEEK).fill(-20), freeFlow: 50 },
      { hourly: Array<number>(HOURS_PER_WEEK).fill(300), freeFlow: 50 },
      { hourly: Array<null>(HOURS_PER_WEEK).fill(null), freeFlow: 75 },
      { hourly: Array<null>(HOURS_PER_WEEK).fill(null), freeFlow: 2 },
      { hourly: Array<null>(HOURS_PER_WEEK).fill(null), freeFlow: 250 },
      { hourly: [], freeFlow: 60 },
      { hourly: [10, null, 200, 1, 80, 90], freeFlow: 70 },
      {
        hourly: Array.from({ length: HOURS_PER_WEEK - 1 }, (_, i) => 20 + (i % 100)),
        freeFlow: 55,
      },
      {
        hourly: Array.from({ length: HOURS_PER_WEEK }, (_, i) => (i % 2 === 0 ? 5 : 140)),
        freeFlow: 50,
      },
      {
        hourly: Array.from({ length: HOURS_PER_WEEK }, (_, i) => (i < 84 ? 10 : 130)),
        freeFlow: 50,
      },
      { hourly: [140, ...Array<number>(HOURS_PER_WEEK - 1).fill(5)], freeFlow: 50 },
    ];

    for (let i = 0; i < 40; i++) {
      const freeFlow = Math.round(5 + rand() * 135);
      const hourly = Array.from({ length: HOURS_PER_WEEK }, () => {
        const r = rand();
        if (r < 0.08) return null;
        if (r < 0.14) return -10 + rand() * 200;
        return i % 2 === 0 ? Math.round(5 + rand() * 135) : 5 + rand() * 135;
      });
      cases.push({ hourly, freeFlow });
    }

    for (const { hourly, freeFlow } of cases) {
      const buckets = expandHourlyToBuckets(hourly, freeFlow);
      const expected = referenceEncodePredictedSpeeds(buckets);
      expect(encodePredictedSpeeds(buckets)).toBe(expected);
      expect(encodeHourlyPredictedSpeeds(hourly, freeFlow)).toBe(expected);
    }
  });
});
