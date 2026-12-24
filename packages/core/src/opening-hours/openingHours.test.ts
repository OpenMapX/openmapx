import tzLookup from "@photostructure/tz-lookup";
import opening_hours from "opening_hours";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpeningHoursInfo, isAlwaysOpen, isOpenNow, parseOpeningHours } from "./openingHours";
import { isOpenAtBitmap } from "./openingHoursClient";

vi.mock("@photostructure/tz-lookup", { spy: true });
vi.mock("opening_hours", { spy: true });

// Berlin (CEST = UTC+2 in May). The schedule is evaluated against the place's
// local wall-clock, not the server's (which is UTC in production).
const BERLIN = { lat: 52.516, lon: 13.388, countryCode: "de" };
const HOURS = "Mo-Su 06:30-23:00";

describe("parseOpeningHours — place-local timezone", () => {
  afterEach(() => vi.useRealTimers());

  it("uses one place-local clock reading for status and the forward week across the DST jump", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-29T01:15:00Z")); // Sunday 03:15 in Berlin.
    vi.mocked(tzLookup).mockClear();
    const info = buildOpeningHoursInfo("Su 03:00-05:00", BERLIN);
    expect(info?.status?.isOpen).toBe(true);
    expect(info?.status?.nextChange).toMatchObject({ at: "05:00" });
    expect(info?.weekBitmap.slice(0, 2)).toBe("18");
    expect(tzLookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Ciudad Juárez", 31.6904, -106.4245, "2026-11-21T12:30:00Z", "06:30-23:00", false],
    ["Coyhaique", -45.5752, -72.0662, "2026-07-15T12:30:00Z", "09:00-10:00", true],
  ] as const)(
    "evaluates opening hours in %s's current zone",
    (_city, lat, lon, at, hours, isOpen) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(at));
      expect(parseOpeningHours(`Mo-Su ${hours}`, { lat, lon })?.isOpen).toBe(isOpen);
    },
  );

  it("is closed at 01:30 place-local even when the server clock reads 23:30 UTC", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T23:30:00Z")); // 01:30 in Berlin
    const status = parseOpeningHours(HOURS, BERLIN);
    expect(status?.isOpen).toBe(false);
    expect(status?.nextChange).toMatchObject({ kind: "opens", at: "06:30", day: "today" });
  });

  it("is open at 12:00 place-local", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T10:00:00Z")); // 12:00 in Berlin
    const status = parseOpeningHours(HOURS, BERLIN);
    expect(status?.isOpen).toBe(true);
    expect(status?.nextChange).toMatchObject({ kind: "closes", at: "23:00", day: "today" });
  });

  it("uses the place timezone, not the server's — a Tokyo place at the same instant", () => {
    // 23:30 UTC = 08:30 next day in Tokyo (JST, UTC+9) — open.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T23:30:00Z"));
    const tokyo = { lat: 35.68, lon: 139.76, countryCode: "jp" };
    const status = parseOpeningHours(HOURS, tokyo);
    expect(status?.isOpen).toBe(true);
  });
});

describe("parseOpeningHours — status is data, not prose", () => {
  afterEach(() => vi.useRealTimers());

  it("dates the next change so the client can say today/tomorrow/weekday", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T21:00:00Z")); // Thursday 23:00 in Berlin
    const status = parseOpeningHours("Mo-Su 06:30-23:00", BERLIN);
    // Just closed for the night; reopens Friday morning.
    expect(status?.isOpen).toBe(false);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "06:30",
      weekday: 5, // Friday
      day: "tomorrow",
    });
  });

  it("names the weekday when the change is further out", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T10:00:00Z")); // Saturday in Berlin
    const status = parseOpeningHours("Mo-Fr 09:00-17:00", BERLIN);
    expect(status?.isOpen).toBe(false);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "09:00",
      weekday: 1, // Monday
      day: "other",
    });
  });

  it("emits the week schedule as weekday index + intervals", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T10:00:00Z")); // Thursday in Berlin
    const status = parseOpeningHours("Mo-Fr 09:00-12:00,13:00-17:00; Sa,Su off", BERLIN);
    expect(status?.weekSchedule?.[0]).toEqual({
      weekday: 4, // Thursday, today
      intervals: [
        { from: "09:00", to: "12:00" },
        { from: "13:00", to: "17:00" },
      ],
      isToday: true,
    });
    // Saturday is closed -> no intervals at all, not the word "Closed".
    expect(status?.weekSchedule?.[2]).toEqual({ weekday: 6, intervals: [], isToday: false });
  });
});

describe("parseOpeningHours — the change's day is counted in calendar days", () => {
  afterEach(() => vi.useRealTimers());

  it("does not call a change seven days away today, and dates it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T11:00:00Z")); // Saturday 13:00 in Berlin
    const status = parseOpeningHours("Sa 08:00-12:00", BERLIN);
    expect(status?.isOpen).toBe(false);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "08:00",
      weekday: 6, // Saturday, next week
      day: "other",
      date: "2026-06-06",
    });
  });

  it("does not call a change eight days away tomorrow, and dates it across a month boundary", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T17:00:00Z")); // Saturday 19:00 in Berlin
    const status = parseOpeningHours("Mo-Su 08:00-18:00; May 31-Jun 06 off", BERLIN);
    expect(status?.isOpen).toBe(false);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "08:00",
      weekday: 0, // Sunday after the closed week
      day: "other",
      date: "2026-06-07",
    });
  });

  it("calls a change later the same day today", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T04:00:00Z")); // Saturday 06:00 in Berlin
    const status = parseOpeningHours("Mo-Su 08:00-18:00", BERLIN);
    expect(status?.nextChange).toEqual({ kind: "opens", at: "08:00", weekday: 6, day: "today" });
  });

  it("calls the next calendar day tomorrow across a month boundary", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-31T18:00:00Z")); // Sunday 31 May, 20:00 in Berlin
    const status = parseOpeningHours("Mo-Su 08:00-18:00", BERLIN);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "08:00",
      weekday: 1,
      day: "tomorrow",
    });
  });

  it("calls the next calendar day tomorrow across a year boundary", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T20:00:00Z")); // Thursday 31 Dec, 21:00 in Berlin
    const status = parseOpeningHours("Mo-Su 08:00-18:00", BERLIN);
    expect(status?.nextChange).toEqual({
      kind: "opens",
      at: "08:00",
      weekday: 5,
      day: "tomorrow",
    });
  });
});

// Aachen, North Rhine-Westphalia. A `PH` selector makes the library resolve
// German public holidays, which needs the country code from the location.
const AACHEN = { lat: 50.775, lon: 6.084, countryCode: "de", state: "Nordrhein-Westfalen" };

describe("parseOpeningHours — always-open rules with a public-holiday selector", () => {
  afterEach(() => vi.useRealTimers());

  // `getNextChange` has no natural stopping point when the state never changes
  // but the rule still has yearly PH boundaries, so it must be given a bound.
  it("reports a 24/7 charging station as open, not closed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T10:00:00Z"));
    const status = parseOpeningHours("Mo-Su, PH 00:00-24:00", AACHEN);
    expect(status?.isOpen).toBe(true);
    // No upcoming change + open = always open; the client renders "Open 24 hours".
    expect(status?.nextChange).toBeUndefined();
    expect(status?.weekSchedule?.[0]?.intervals).toEqual([{ from: "00:00", to: "24:00" }]);
  });

  it("treats it as always open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T10:00:00Z"));
    expect(isAlwaysOpen("Mo-Su, PH 00:00-24:00", AACHEN)).toBe(true);
    expect(buildOpeningHoursInfo("Mo-Su, PH 00:00-24:00", AACHEN)?.isAlwaysOpen).toBe(true);
  });

  it("still finds the next change for a rule that does close on holidays", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T10:00:00Z")); // Wednesday, 12:00 in Aachen
    const status = parseOpeningHours("Mo-Fr 08:00-18:00; PH off", AACHEN);
    expect(status?.isOpen).toBe(true);
    expect(status?.nextChange).toMatchObject({ kind: "closes", at: "18:00", day: "today" });
  });
}, 10_000);

describe("parseOpeningHours — unevaluable values", () => {
  // A `PH` rule without a country code cannot be resolved at all. Reporting
  // that as a definite "Closed" is worse than admitting we don't know.
  it("does not claim a place is closed when the value cannot be evaluated", () => {
    const status = parseOpeningHours("Mo-Su, PH 00:00-24:00", { lat: 50.775, lon: 6.084 });
    expect(status?.isOpen).toBe(false);
    expect(status?.isUnknown).toBe(true);
    expect(status?.text).toBe("Mo-Su, PH 00:00-24:00");
  });

  it("surfaces the comment for ambiguous hours", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T10:00:00Z")); // Thursday 12:00 in Berlin
    const status = parseOpeningHours('Mo-Fr 09:00-17:00 unknown "by appointment"', BERLIN);
    expect(status?.isUnknown).toBe(true);
    expect(status?.text).toBe("by appointment");
    vi.useRealTimers();
  });
});

describe("isOpenNow", () => {
  afterEach(() => vi.useRealTimers());

  it("judges the place's own local time, not the server's", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T23:30:00Z")); // 01:30 in Berlin, 08:30 in Tokyo
    expect(isOpenNow(HOURS, BERLIN)).toBe(false);
    expect(isOpenNow(HOURS, { lat: 35.68, lon: 139.76, countryCode: "jp" })).toBe(true);
    vi.setSystemTime(new Date("2026-05-28T10:00:00Z")); // 12:00 in Berlin
    expect(isOpenNow(HOURS, BERLIN)).toBe(true);
  });

  it("reads sunrise and sunset in the place's local time", () => {
    const tokyo = { lat: 35.68, lon: 139.76, countryCode: "jp" };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T03:00:00Z")); // 12:00 in Tokyo
    expect(isOpenNow("Mo-Su sunrise-sunset", tokyo)).toBe(true);
    vi.setSystemTime(new Date("2026-06-10T14:00:00Z")); // 23:00 in Tokyo
    expect(isOpenNow("Mo-Su sunrise-sunset", tokyo)).toBe(false);
  });

  it("states no verdict without hours or for hours it cannot evaluate now", () => {
    expect(isOpenNow(undefined, BERLIN)).toBeUndefined();
    expect(isOpenNow("not a schedule", BERLIN)).toBeUndefined();
    expect(isOpenNow("Mo-Su unknown", BERLIN)).toBeUndefined();
    expect(isOpenNow('"by appointment"', BERLIN)).toBeUndefined();
    expect(isOpenNow("off", BERLIN)).toBe(false);
  });
});

describe("buildOpeningHoursInfo — one evaluation per schedule, place and clock reading", () => {
  const SCHEDULE = "Mo-Fr 07:15-18:30";
  const VIENNA = { lat: 48.2082, lon: 16.3738, countryCode: "at" };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("follows the place's clock from one minute to the next", () => {
    vi.setSystemTime(new Date("2026-05-28T16:29:59Z")); // Thursday 18:29:59 in Berlin
    const before = buildOpeningHoursInfo(SCHEDULE, BERLIN);
    expect(before?.status).toMatchObject({ isOpen: true, nextChange: { at: "18:30" } });
    vi.setSystemTime(new Date("2026-05-28T16:30:00Z"));
    const after = buildOpeningHoursInfo(SCHEDULE, BERLIN);
    expect(after?.status).toMatchObject({ isOpen: false, nextChange: { at: "07:15" } });
  });

  it("rolls the forward week on as hours pass", () => {
    const raw = "2026 May 28 12:00-14:00";
    vi.setSystemTime(new Date("2026-05-28T09:59:00Z")); // 11:59 in Berlin
    const slot = (info: ReturnType<typeof buildOpeningHoursInfo>) =>
      isOpenAtBitmap(info?.weekBitmap, 4, 12);
    expect(slot(buildOpeningHoursInfo(raw, BERLIN))).toBe(true);
    vi.setSystemTime(new Date("2026-05-28T10:01:00Z")); // Thursday 12:00 is next week's now
    expect(slot(buildOpeningHoursInfo(raw, BERLIN))).toBe(false);
  });

  it("does not share a verdict between countries with different holidays", () => {
    vi.setSystemTime(new Date("2026-10-26T10:00:00Z")); // a holiday in Austria only
    const raw = "Mo-Su 09:00-18:00; PH off";
    expect(buildOpeningHoursInfo(raw, BERLIN)?.status?.isOpen).toBe(true);
    expect(buildOpeningHoursInfo(raw, VIENNA)?.status?.isOpen).toBe(false);
  });

  it("parses a schedule once for all places in the same country and time zone", () => {
    vi.setSystemTime(new Date("2026-05-28T10:00:00Z"));
    const raw = "Mo-Fr 07:20-18:40";
    const parsed = vi.mocked(opening_hours).mock;
    const before = parsed.calls.length;
    const hamburg = { lat: 53.55, lon: 9.99, countryCode: "de" };
    expect(buildOpeningHoursInfo(raw, BERLIN)).toEqual(buildOpeningHoursInfo(raw, hamburg));
    vi.advanceTimersByTime(3_600_000);
    buildOpeningHoursInfo(raw, hamburg);
    expect(parsed.calls.length).toBe(before + 1);
    buildOpeningHoursInfo(raw, VIENNA);
    expect(parsed.calls.length).toBe(before + 2);
  });
});
