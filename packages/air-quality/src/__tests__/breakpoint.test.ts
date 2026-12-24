import { describe, expect, it } from "vitest";
import { truncateTo } from "../standards/breakpoint";

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe("truncateTo", () => {
  it("keeps every value that already has the wanted precision", () => {
    for (const decimals of [0, 1, 3]) {
      const lost: number[] = [];
      for (let step = 0; step <= 20_000; step += 1) {
        const value = step / 10 ** decimals;
        if (truncateTo(value, decimals) !== value) lost.push(value);
      }
      expect(lost).toEqual([]);
    }
  });

  it("does not lose a digit to the rounding error of an average", () => {
    const average = mean([8.6, 10.2, 8.4, 8.2, 8.3, 10.9]);
    expect(average).toBeLessThan(9.1);
    expect(truncateTo(average, 1)).toBe(9.1);
  });

  it("still truncates, and never rounds up a measured digit", () => {
    expect(truncateTo(9.099, 1)).toBe(9);
    expect(truncateTo(9.0999999, 1)).toBe(9);
    expect(truncateTo(0.0709999, 3)).toBe(0.07);
    expect(truncateTo(35.99, 0)).toBe(35);
  });

  it("refuses what is not a concentration or a precision", () => {
    expect(() => truncateTo(Number.NaN, 1)).toThrow(TypeError);
    expect(() => truncateTo(1, -1)).toThrow(RangeError);
  });
});
