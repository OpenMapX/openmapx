import { describe, expect, it } from "vitest";
import {
  encodeClosedTrafficSpeed,
  encodeTrafficSpeed,
  measuredSpeed,
} from "../jobs/traffic/traffic-speed.js";

describe("encodeTrafficSpeed", () => {
  it("encodes 100 kph as overall/speed1 = 50, breakpoint1 = 255", () => {
    const b = encodeTrafficSpeed(100);
    const v = b.readBigUInt64LE(0);
    expect(Number(v & 0x7fn)).toBe(50); // overall (bits 0-6)
    expect(Number((v >> 7n) & 0x7fn)).toBe(50); // speed1  (bits 7-13)
    expect(Number((v >> 28n) & 0xffn)).toBe(255); // breakpoint1 (bits 28-35)
  });

  it("sets breakpoint2 = 255 for a real speed (whole edge is one subsegment)", () => {
    const v = encodeTrafficSpeed(100).readBigUInt64LE(0);
    expect(Number((v >> 36n) & 0xffn)).toBe(255); // breakpoint2 (bits 36-43)
  });

  it("encodes null as the unknown sentinel with breakpoint1=0", () => {
    const v = encodeTrafficSpeed(null).readBigUInt64LE(0);
    expect(Number(v & 0x7fn)).toBe(127);
    expect(Number((v >> 28n) & 0xffn)).toBe(0);
  });

  it.each([0, 0.1, 1, 1.99])("does not encode measured speed %s as a closure", (speed) => {
    const v = encodeTrafficSpeed(speed).readBigUInt64LE(0);
    expect(Number(v & 0x7fn)).toBe(127);
    expect(Number((v >> 28n) & 0xffn)).toBe(0);
  });

  it("clamps overflow speeds to the max real value (126)", () => {
    const v = encodeTrafficSpeed(300).readBigUInt64LE(0);
    expect(Number(v & 0x7fn)).toBe(126); // overall
    expect(Number((v >> 7n) & 0x7fn)).toBe(126); // speed1
  });

  it("treats negative or NaN kph as the unknown sentinel", () => {
    const negative = encodeTrafficSpeed(-5).readBigUInt64LE(0);
    expect(Number(negative & 0x7fn)).toBe(127);
    expect(Number((negative >> 28n) & 0xffn)).toBe(0);

    const nan = encodeTrafficSpeed(Number.NaN).readBigUInt64LE(0);
    expect(Number(nan & 0x7fn)).toBe(127);
    expect(Number((nan >> 28n) & 0xffn)).toBe(0);
  });

  it("returns exactly 8 bytes", () => {
    expect(encodeTrafficSpeed(100).length).toBe(8);
    expect(encodeTrafficSpeed(null).length).toBe(8);
  });
});

describe("encodeClosedTrafficSpeed", () => {
  it("encodes a closed edge as speed 0 with a valid breakpoint (never the unknown sentinel)", () => {
    const v = encodeClosedTrafficSpeed().readBigUInt64LE(0);
    expect(Number(v & 0x7fn)).toBe(0); // overall_encoded_speed
    expect(Number((v >> 7n) & 0x7fn)).toBe(0); // encoded_speed1
    expect(Number((v >> 28n) & 0xffn)).toBe(255); // breakpoint1
    expect(Number((v >> 36n) & 0xffn)).toBe(255); // breakpoint2
  });

  it("leaves every other field zero and returns exactly 8 bytes", () => {
    const buf = encodeClosedTrafficSpeed();
    expect(buf.length).toBe(8);
    const v = buf.readBigUInt64LE(0);
    expect(Number((v >> 14n) & 0x7fn)).toBe(0); // encoded_speed2
    expect(Number((v >> 21n) & 0x7fn)).toBe(0); // encoded_speed3
    expect(Number((v >> 44n) & 0x3fn)).toBe(0); // congestion1
    expect(Number((v >> 50n) & 0x3fn)).toBe(0); // congestion2
    expect(Number((v >> 56n) & 0x3fn)).toBe(0); // congestion3
    expect(Number((v >> 62n) & 0x1n)).toBe(0); // has_incidents
  });

  it("differs from the no-data record so a closure is never mistaken for missing data", () => {
    expect(encodeClosedTrafficSpeed()).not.toEqual(encodeTrafficSpeed(null));
  });
});

describe("measuredSpeed", () => {
  const part = (from: number, to: number, kph = 40) => ({ from, to, kph });
  const unpack = (...values: ReturnType<typeof part>[]) => {
    const speed = measuredSpeed(values);
    if (!speed) throw new Error("Missing live speed");
    const v = speed.record.readBigUInt64LE();
    return [0n, 7n, 14n, 21n, 28n, 36n].map((n) => Number((v >> n) & (n < 28n ? 127n : 255n)));
  };
  it("rounds inward on either end and uses unknown, never closed, outside the measurement", () => {
    expect(unpack(part(0, 0.980102))).toEqual([20, 20, 127, 127, 249, 255]);
    expect(unpack(part(0.384799, 1))).toEqual([20, 127, 20, 127, 99, 255]);
    expect(unpack(part(0.25, 0.75))).toEqual([20, 127, 20, 127, 64, 191]);
  });
  it("keeps an exact even speed at every representable length", () => {
    for (let units = 1; units <= 255; units++) {
      expect(unpack(part(0, units / 255, 30)).slice(0, 2)).toEqual([15, 15]);
    }
  });
  it("leaves a sub-metre gap unknown and weights only measured time", () => {
    const a = part(0, 0.96231, 80),
      b = part(0.962401, 1, 20);
    const expected = Math.floor(254 / (245 / 80 + 9 / 20) / 2);
    expect(unpack(b, a)).toEqual([expected, 40, 127, 10, 245, 246]);
    expect(measuredSpeed([a, b])?.covered).toBe(254);
  });
  it("joins only touching measurements and caps before combining their durations", () => {
    const a = part(0, 0.5, 20),
      b = part(0.5, 1, 60);
    expect(measuredSpeed([b, a])).toMatchObject({ kph: 30, covered: 255, contributors: [a, b] });
    const capped = measuredSpeed([a, b], 40);
    if (!capped) throw new Error("Missing capped speed");
    expect(capped.contributors).toEqual([a]);
    expect(capped.kph).toBeCloseTo(26.66667);
  });
  it("drops contradictory or unrepresentable ranges without making a closure", () => {
    for (const input of [
      [part(0.1, 0.1001)],
      [part(0.4, 0.1)],
      [part(0.5, 1.1)],
      [part(NaN, 1)],
      [part(0, 0.3, 1)],
      [part(0, 0.2), part(0.19, 0.7)],
      [part(0.1, 0.2), part(0.5, 0.8)],
    ]) {
      expect(measuredSpeed(input)).toBeNull();
    }
  });
});
