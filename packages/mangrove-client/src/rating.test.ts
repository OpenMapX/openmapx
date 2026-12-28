import { describe, expect, it } from "vitest";
import { ratingToStars } from "./rating";

describe("ratingToStars", () => {
  it("reads the steps of the Open Reviews standard", () => {
    expect([0, 25, 50, 75, 100].map(ratingToStars)).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads the half steps of the standard, which are stored as whole numbers", () => {
    expect(ratingToStars(63)).toBeCloseTo(3.5, 1);
  });

  it("reads ratings published with 20 points per star as they were given", () => {
    expect([20, 40, 60, 80, 100].map(ratingToStars)).toEqual([1, 2, 3, 4, 5]);
    expect([10, 30, 70, 90].map(ratingToStars)).toEqual([0.5, 1.5, 3.5, 4.5]);
  });
});
