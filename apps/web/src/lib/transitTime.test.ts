import type { TripLeg, VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import {
  legTransitTime,
  otherDayText,
  stopTransitTime,
  transitClockText,
  transitClockZone,
  transitDelayMinutes,
} from "./transitTime";

const time = (clock: string) => `2026-11-06T${clock}Z`;
describe("transit time evidence", () => {
  it.each([
    ["08:44:00", "08:45:00", 1],
    ["08:44:50", "08:45:10", 1],
    ["08:44:10", "08:44:50", 0],
    ["08:44:00", "08:43:00", -1],
    ["08:44:00", "08:44:00", 0],
  ] as const)("compares displayed minutes %s → %s", (scheduled, expected, minutes) => {
    expect(transitDelayMinutes({ scheduledAt: time(scheduled), expectedAt: time(expected) })).toBe(
      minutes,
    );
  });
  it("calculates a one-minute delay across midnight", () => {
    expect(
      transitDelayMinutes({ scheduledAt: time("23:59:30"), expectedAt: "2026-11-07T00:00:10Z" }),
    ).toBe(1);
  });
  it.each([
    { scheduledAt: time("08:44:00") },
    { expectedAt: time("08:45:00") },
    { scheduledAt: "invalid", expectedAt: time("08:45:00") },
    { scheduledAt: time("08:44:00"), expectedAt: "invalid" },
  ])("does not invent a delay without a valid timestamp pair", (input) => {
    expect(transitDelayMinutes(input)).toBeUndefined();
  });
  it("derives captured stop delays without numeric delaySeconds", () => {
    const stop = { scheduledDeparture: time("08:44:00"), expectedDeparture: time("08:45:00") };
    const value = stopTransitTime(stop);
    expect(value).toEqual({ scheduledAt: time("08:44:00"), expectedAt: time("08:45:00") });
    expect(transitDelayMinutes(value)).toBe(1);
  });
  it("does not turn a numeric hint into an expected timestamp", () => {
    const stop = { scheduledDeparture: time("08:44:00"), delaySeconds: 60 } as VehicleJourneyStop;
    expect(stopTransitTime(stop)).toEqual({ scheduledAt: time("08:44:00") });
  });
  it("uses departure evidence rather than confusing an arrival delay with dwell time", () => {
    const stop = {
      scheduledArrival: time("08:43:00"),
      expectedArrival: time("08:44:00"),
      scheduledDeparture: time("08:45:00"),
      expectedDeparture: time("08:45:00"),
    };
    expect(transitDelayMinutes(stopTransitTime(stop))).toBe(0);
    expect(transitDelayMinutes(stopTransitTime(stop, "arrival"))).toBe(1);
  });
  it("does not pair an arrival prediction with a scheduled departure", () => {
    expect(
      stopTransitTime({ scheduledDeparture: time("08:45:00"), expectedArrival: time("08:44:00") }),
    ).toEqual({ scheduledAt: time("08:45:00") });
  });
  it("falls back to the arrival pair when a stop has no departure", () => {
    expect(
      stopTransitTime({ scheduledArrival: time("08:52:00"), expectedArrival: time("08:53:00") }),
    ).toEqual({ scheduledAt: time("08:52:00"), expectedAt: time("08:53:00") });
  });
  it("keeps navigation endpoint clocks anchored to the selected itinerary", () => {
    const leg = {
      startTime: time("08:45:00"),
      scheduledStartTime: time("08:44:00"),
      endTime: time("08:53:00"),
      scheduledEndTime: time("08:52:00"),
      realtime: true,
    } as TripLeg;
    const capture = {
      scheduledDeparture: time("08:44:00"),
      expectedDeparture: time("08:46:00"),
      scheduledArrival: time("08:52:00"),
      expectedArrival: time("08:54:00"),
    };
    expect(legTransitTime(leg, "departure", capture)).toEqual({
      scheduledAt: time("08:44:00"),
      expectedAt: time("08:45:00"),
    });
    expect(legTransitTime(leg, "arrival", capture)).toEqual({
      scheduledAt: time("08:52:00"),
      expectedAt: time("08:53:00"),
    });
  });
  it("uses captured time evidence only if the itinerary endpoint is invalid", () => {
    expect(
      legTransitTime({ startTime: "invalid" } as TripLeg, "departure", {
        scheduledDeparture: time("08:44:00"),
        expectedDeparture: time("08:45:00"),
      }),
    ).toEqual({ scheduledAt: time("08:44:00"), expectedAt: time("08:45:00") });
  });
  it("does not substitute a capture's timetable when the leg has no scheduled baseline", () => {
    expect(
      legTransitTime({ startTime: time("08:45:00"), realtime: true } as TripLeg, "departure", {
        scheduledDeparture: time("08:44:00"),
      }),
    ).toEqual({ expectedAt: time("08:45:00") });
  });
});

describe("transitClockZone", () => {
  const tokyo = { lat: 35.6812, lng: 139.7671 };
  const at = "2026-11-06T08:44:00Z";
  it("reads a stop's times in its zone and flags a clock the viewer does not keep", () => {
    expect(transitClockZone(tokyo, at, "Europe/Berlin")).toEqual({
      timeZone: "Asia/Tokyo",
      offsetLabel: "UTC+9",
      foreign: true,
    });
  });
  it("does not flag a stop that keeps the viewer's clock", () => {
    expect(transitClockZone(tokyo, at, "Asia/Seoul")).toEqual({
      timeZone: "Asia/Tokyo",
      offsetLabel: "UTC+9",
      foreign: false,
    });
  });
  it("labels by the offset at the event, across a daylight-saving change", () => {
    const berlin = { lat: 52.525, lng: 13.369 };
    expect(transitClockZone(berlin, "2026-07-01T08:00:00Z", "UTC").offsetLabel).toBe("UTC+2");
    expect(transitClockZone(berlin, "2026-12-01T08:00:00Z", "UTC").offsetLabel).toBe("UTC+1");
  });
  it.each([
    ["no location", undefined],
    ["an unplaced stop", { lat: undefined, lng: undefined }],
    ["a non-finite coordinate", { lat: Number.NaN, lng: 10 }],
  ])("falls back to the viewer's clock for %s", (_, location) => {
    expect(transitClockZone(location, at, "Europe/Berlin")).toEqual({});
  });
});

describe("transitClockText", () => {
  const format = (value: string | number | Date, options?: { timeZone?: string }) =>
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: options?.timeZone ?? "UTC",
    }).format(new Date(value));
  it("adds the offset only when the stop keeps another clock than the viewer", () => {
    const tokyo = { lat: 35.6812, lng: 139.7671 };
    const text = transitClockText(format, Date.parse("2026-11-06T08:44:00Z"), tokyo);
    expect(text).toBe(
      new Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo"
        ? "17:44"
        : "17:44 UTC+9",
    );
    expect(transitClockText(format, "2026-11-06T08:44:00Z", null)).toBe("08:44");
  });
});

describe("otherDayText", () => {
  const now = Date.parse("2026-11-06T14:00:00Z");
  it.each([
    ["earlier today", "2026-11-06T08:00:00Z", "UTC", undefined],
    ["yesterday", "2026-11-05T23:55:00Z", "UTC", "yesterday"],
    ["the last minute of today", "2026-11-06T23:59:00Z", "UTC", undefined],
    ["the first minute of tomorrow", "2026-11-07T00:00:00Z", "UTC", "tomorrow"],
    ["a day after that", "2026-11-08T08:00:00Z", "UTC", "Sun, Nov 8"],
    // 14:00 and 15:30 UTC are 23:00 and 00:30 in Tokyo.
    ["tomorrow where the stop is", "2026-11-06T15:30:00Z", "Asia/Tokyo", "tomorrow"],
  ])("names the day of %s", (_case, at, timeZone, text) => {
    expect(otherDayText(at, { locale: "en", now, timeZone })).toBe(text);
  });
  it("counts calendar days across a daylight-saving change", () => {
    const evening = Date.parse("2026-10-24T21:30:00Z");
    const options = { locale: "de", now: evening, timeZone: "Europe/Berlin" };
    expect(otherDayText("2026-10-25T22:30:00Z", options)).toBe("morgen");
    expect(otherDayText("2026-10-25T23:30:00Z", options)).toBe("Mo., 26. Okt.");
  });
  it("leaves out an unreadable time", () => {
    expect(otherDayText("soon", { locale: "en", now })).toBeUndefined();
  });
  it("reuses cached formatters without caching invalid locales or time zones", () => {
    expect(() =>
      otherDayText("2026-11-07T08:00:00Z", {
        locale: "not_a_valid_locale!!!",
        now,
        timeZone: "UTC",
      }),
    ).toThrow(RangeError);
    expect(() =>
      otherDayText("2026-11-07T08:00:00Z", {
        locale: "not_a_valid_locale!!!",
        now,
        timeZone: "UTC",
      }),
    ).toThrow(RangeError);
    expect(() =>
      otherDayText("2026-11-09T08:00:00Z", { locale: "en", now, timeZone: "Invalid/Zone" }),
    ).toThrow(RangeError);
    expect(otherDayText("2026-11-07T08:00:00Z", { locale: "en", now, timeZone: "UTC" })).toBe(
      "tomorrow",
    );
    expect(otherDayText("2026-11-09T08:00:00Z", { locale: "en", now, timeZone: "UTC" })).toBe(
      "Mon, Nov 9",
    );
  });
});

it("refreshes both day labels when Intl constructors change and are restored", () => {
  const options = { locale: "en", now: Date.parse("2026-11-06T14:00:00Z"), timeZone: "UTC" };
  const labels = () => ["2026-11-07", "2026-11-09"].map((at) => otherDayText(at, options));
  const { DateTimeFormat, RelativeTimeFormat } = Intl;
  const original = labels();
  try {
    Object.assign(Intl, {
      RelativeTimeFormat: new Proxy(RelativeTimeFormat, {
        construct: (ctor, [, opts]) => new ctor("de", opts),
      }),
      DateTimeFormat: new Proxy(DateTimeFormat, {
        construct: (ctor, [locale, opts]) => new ctor(opts?.weekday ? "de" : locale, opts),
      }),
    });
    expect(labels()).toEqual(["morgen", "Mo., 9. Nov."]);
  } finally {
    Object.assign(Intl, { DateTimeFormat, RelativeTimeFormat });
  }
  expect(labels()).toEqual(original);
});
