import { describe, expect, it } from "vitest";
import { appliesBetween } from "./transit-alerts.js";

describe("appliesBetween", () => {
  const nights = {
    activePeriods: [
      { start: "2026-07-15T22:00:00Z", end: "2026-07-16T02:00:00Z" },
      { start: "2026-07-16T22:00:00Z" },
    ],
  };
  const at = (from: string, to = from) =>
    appliesBetween(nights, Date.parse(`2026-07-${from}Z`), Date.parse(`2026-07-${to}Z`));

  it("compares the time asked for with each period", () => {
    expect(at("15T12:00", "15T21:00")).toBe(false);
    expect(at("15T21:00", "15T23:00")).toBe(true);
    expect(at("16T02:00", "16T03:00")).toBe(false);
    expect(at("30T12:00")).toBe(true);
    expect(appliesBetween({ activePeriods: [] }, 0, 0)).toBe(true);
  });
});
