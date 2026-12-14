import { isoWeekStart } from "@openmapx/core/services/backup-schedule";
import { describe, expect, it } from "vitest";
import { isoWeekKey, isoWeekStartOffset } from "../backup-schedule";

describe("backup schedule", () => {
  it.each([
    ["2026-12-10T12:00:00Z", "2026-W50", "2026-12-07T00:00:00.000Z"],
    ["2026-12-06T23:59:59Z", "2026-W49", "2026-11-30T00:00:00.000Z"],
    ["2026-12-07T00:00:00Z", "2026-W50", "2026-12-07T00:00:00.000Z"],
    ["2021-01-03T10:00:00Z", "2020-W53", "2020-12-28T00:00:00.000Z"],
    ["2024-12-30T10:00:00Z", "2025-W01", "2024-12-30T00:00:00.000Z"],
    ["2026-01-01T10:00:00Z", "2026-W01", "2025-12-29T00:00:00.000Z"],
    ["2027-01-03T10:00:00Z", "2026-W53", "2026-12-28T00:00:00.000Z"],
  ])("puts %s in ISO week %s starting %s", (at, key, start) => {
    expect(isoWeekKey(new Date(at))).toBe(key);
    expect(isoWeekStart(new Date(at)).toISOString()).toBe(start);
  });

  it("steps whole ISO weeks back and forth", () => {
    const thursday = new Date("2026-12-10T12:00:00Z");
    expect(isoWeekStartOffset(thursday, -1).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(isoWeekStartOffset(thursday, 1).toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(isoWeekKey(isoWeekStartOffset(thursday, -2))).toBe("2026-W48");
  });
});
