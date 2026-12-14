import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_SLOT_UTC, mostRecentSlot, nextSlot, slotOffsetMinutes } from "../backup-schedule";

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
});
