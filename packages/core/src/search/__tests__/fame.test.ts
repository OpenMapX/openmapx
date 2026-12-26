import { describe, expect, it } from "vitest";
import { fameFromLanguages } from "../fame";

describe("fameFromLanguages", () => {
  it("rises with the languages covering a place, on a log scale", () => {
    expect(fameFromLanguages(0)).toBe(0);
    expect(fameFromLanguages(8)).toBeCloseTo(0.3, 5);
    expect(fameFromLanguages(40)).toBeCloseTo(0.6, 1);
    expect(fameFromLanguages(191)).toBeGreaterThan(0.9);
    expect(fameFromLanguages(5_000)).toBe(1);
    // Below the floor a place is no destination from afar.
    expect(fameFromLanguages(3)).toBeLessThan(0.3);
  });
});
