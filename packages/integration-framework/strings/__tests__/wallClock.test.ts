import { describe, expect, it } from "vitest";
import { formatWallClock } from "../src/wallClock";

describe("formatWallClock", () => {
  it("formats time-of-day, date, and date-time values in UTC without shifting zones", () => {
    expect(formatWallClock("14:00", "en-US")).toMatch(/2:00\s?PM/);
    expect(formatWallClock("2026-12-24", "en-US")).toBe("Dec 24, 2026");
    expect(formatWallClock("2026-12-24T14:00", "de-DE")).toContain("24.12.2026");
    expect(formatWallClock("not-a-wall-clock", "en-US")).toBe("not-a-wall-clock");
  });

  it("never caches invalid locales and handles >256 distinct locales cleanly", () => {
    for (let i = 0; i < 3; i++) {
      expect(() => formatWallClock("14:00", "not_a_valid_locale_!!!")).toThrow(RangeError);
    }
    for (let i = 0; i < 300; i++) {
      expect(formatWallClock("2026-12-24", `en-US-x-t${i}`)).toBe("Dec 24, 2026");
    }
  });
});
