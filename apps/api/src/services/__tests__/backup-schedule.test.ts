import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BACKUP_TICK_WAIT_JOB_TYPES,
  DEFAULT_SLOT_UTC,
  isoWeekKey,
  isoWeekStart,
  isoWeekStartOffset,
  mostRecentSlot,
  nextSlot,
  slotOffsetMinutes,
  tickWaitsFor,
  updateActive,
} from "../backup-schedule";

const INSTANCE = "2b1f9a0e-0000-4000-8000-000000000000";

describe("backup schedule", () => {
  it("spreads the default slot by the instance id and keeps it fixed", () => {
    const offset = slotOffsetMinutes(INSTANCE);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(60);
    expect(slotOffsetMinutes(INSTANCE)).toBe(offset);
    const digest = createHash("sha256").update(INSTANCE).digest("hex");
    expect(offset).toBe(Number.parseInt(digest.slice(0, 8), 16) % 60);
  });

  it("takes today's slot once it has passed, yesterday's before", () => {
    const input = { scheduleEnabled: true, scheduleTime: "04:30", instanceId: null };
    expect(mostRecentSlot({ ...input, now: new Date("2026-12-02T05:00:00Z") })?.toISOString()).toBe(
      "2026-12-02T04:30:00.000Z",
    );
    expect(mostRecentSlot({ ...input, now: new Date("2026-12-02T04:00:00Z") })?.toISOString()).toBe(
      "2026-12-01T04:30:00.000Z",
    );
    expect(mostRecentSlot({ ...input, now: new Date("2026-12-02T04:30:00Z") })?.toISOString()).toBe(
      "2026-12-02T04:30:00.000Z",
    );
  });

  it("puts the empty schedule time at 04:00 UTC plus the instance's offset", () => {
    expect(DEFAULT_SLOT_UTC).toEqual({ hour: 4, minute: 0 });
    const offset = slotOffsetMinutes(INSTANCE);
    const slot = mostRecentSlot({
      now: new Date("2026-12-02T12:00:00Z"),
      scheduleEnabled: true,
      scheduleTime: "",
      instanceId: INSTANCE,
    });
    expect(slot?.toISOString()).toBe(new Date(Date.UTC(2026, 11, 2, 4, offset)).toISOString());
    expect(
      mostRecentSlot({
        now: new Date("2026-12-02T12:00:00Z"),
        scheduleEnabled: true,
        scheduleTime: "",
        instanceId: null,
      })?.toISOString(),
    ).toBe("2026-12-02T04:00:00.000Z");
  });

  it("has no slot when the schedule is off", () => {
    expect(
      mostRecentSlot({
        now: new Date(),
        scheduleEnabled: false,
        scheduleTime: "",
        instanceId: null,
      }),
    ).toBeNull();
    expect(
      nextSlot({ now: new Date(), scheduleEnabled: false, scheduleTime: "", instanceId: null }),
    ).toBeNull();
  });

  it("names the next slot after now", () => {
    const input = { scheduleEnabled: true, scheduleTime: "04:30", instanceId: null };
    expect(nextSlot({ ...input, now: new Date("2026-12-02T04:00:00Z") })?.toISOString()).toBe(
      "2026-12-02T04:30:00.000Z",
    );
    expect(nextSlot({ ...input, now: new Date("2026-12-02T04:30:00Z") })?.toISOString()).toBe(
      "2026-12-03T04:30:00.000Z",
    );
    expect(nextSlot({ ...input, now: new Date("2026-12-31T23:59:00Z") })?.toISOString()).toBe(
      "2027-01-01T04:30:00.000Z",
    );
  });

  it.each([
    [[{ type: "system.update", payload: { operation: "apply" } }], false, true],
    [[{ type: "system.update", payload: { operation: "check" } }], false, false],
    [[{ type: "system.revert", payload: {} }], false, true],
    [[{ type: "system.converge", payload: {} }], false, true],
    [[], true, true],
    [[], null, true],
    [[], false, false],
    [[{ type: "data.operation.run", payload: {} }], false, false],
  ])("updateActive(%j, open %s) is %s", (activeJobs, releaseOpen, expected) => {
    expect(updateActive({ activeJobs, releaseOpen })).toBe(expected);
  });

  it("does not wait for an update check, as updateActive does not", () => {
    expect(tickWaitsFor({ type: "system.update", payload: { operation: "check" } })).toBe(false);
    expect(tickWaitsFor({ type: "system.update", payload: { operation: "apply" } })).toBe(true);
    expect(tickWaitsFor({ type: "platform.apply", payload: {} })).toBe(true);
    expect(tickWaitsFor({ type: "data.operation.run", payload: {} })).toBe(false);
  });

  it.each(BACKUP_TICK_WAIT_JOB_TYPES)("waits for %s", (type) => {
    expect(tickWaitsFor({ type, payload: null })).toBe(true);
  });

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
