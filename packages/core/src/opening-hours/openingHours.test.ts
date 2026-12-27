import tzLookup from "@photostructure/tz-lookup";
import opening_hours from "opening_hours";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOpeningHoursInfo,
  isAlwaysOpen,
  isOpenNow,
  isOpenThroughout,
  parseOpeningHours,
} from "./openingHours";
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

describe("parseOpeningHours — hours without a closing time", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  // Tuesday 14 July 2026 in Berlin (UTC+2).
  const at = (utc: string) => vi.setSystemTime(new Date(`2026-07-14T${utc}:00Z`));

  it("opens at the given time and stays open without a closing time", () => {
    const raw = "Tu-Sa 17:00+";
    at("10:00");
    expect(parseOpeningHours(raw, BERLIN)).toMatchObject({
      isOpen: false,
      nextChange: { kind: "opens", at: "17:00", day: "today" },
    });
    at("18:30");
    const info = buildOpeningHoursInfo(raw, BERLIN);
    expect(info).toMatchObject({ isAlwaysOpen: false, status: { isOpen: true, openEnd: true } });
    expect(info?.status?.nextChange).toBeUndefined();
    expect(info?.status?.isUnknown).toBeUndefined();
    expect(info?.status?.comment).toBeUndefined();
    expect(isOpenNow(raw, BERLIN)).toBe(true);
    expect(isOpenAtBitmap(info?.weekBitmap, 3, 21)).toBe(true);
    // Listed on the day it opens, not again for the hours after midnight.
    expect(info?.status?.weekSchedule?.slice(0, 2)).toEqual([
      { weekday: 2, isToday: true, intervals: [{ from: "17:00", to: "17:00", openEnd: true }] },
      { weekday: 3, isToday: false, intervals: [{ from: "17:00", to: "17:00", openEnd: true }] },
    ]);
    expect(info?.status?.weekSchedule?.[5]?.intervals).toEqual([]);
  });

  it("closes at the given time or later", () => {
    const raw = "Mo-Su 12:00-14:00,17:30-22:00+";
    at("16:00");
    const status = parseOpeningHours(raw, BERLIN);
    expect(status).toMatchObject({
      isOpen: true,
      openEnd: true,
      nextChange: { kind: "closes", at: "22:00", day: "today" },
    });
    expect(status?.weekSchedule?.[0]?.intervals).toEqual([
      { from: "12:00", to: "14:00" },
      { from: "17:30", to: "22:00", openEnd: true },
    ]);
    at("20:30"); // 22:30 in Berlin
    expect(parseOpeningHours(raw, BERLIN)).toMatchObject({ isOpen: true, openEnd: true });
    at("10:30"); // 12:30: the lunch hours do end
    expect(parseOpeningHours(raw, BERLIN)?.openEnd).toBeUndefined();
    at("13:00");
    expect(parseOpeningHours(raw, BERLIN)).toMatchObject({ isOpen: false });
  });

  it("counts as open into the night, and until midnight for daytime hours", () => {
    const openAt = (raw: string, hour: number, day = 3) =>
      isOpenAtBitmap(buildOpeningHoursInfo(raw, BERLIN)?.weekBitmap, day, hour);
    at("10:00");
    expect([openAt("Mo-Su 17:00+", 2), openAt("Mo-Su 17:00+", 3)]).toEqual([true, false]);
    expect([openAt("Mo-Su 18:00-02:00+", 5), openAt("Mo-Su 18:00-02:00+", 6)]).toEqual([
      true,
      false,
    ]);
    expect([openAt("Mo-Su 09:00+", 23), openAt("Mo-Su 09:00+", 0)]).toEqual([true, false]);
  });

  it("keeps the closing time of the hours that follow an open end", () => {
    const evenings = parseOpeningHours("Mo-Su 12:00-14:00+,17:00+", BERLIN);
    expect(evenings?.weekSchedule?.[0]?.intervals).toEqual([
      { from: "12:00", to: "14:00", openEnd: true },
      { from: "17:00", to: "17:00", openEnd: true },
    ]);
    const raw = "Mo-Su 12:00-14:00+,17:00-22:00";
    at("13:00"); // 15:00 in Berlin
    const status = parseOpeningHours(raw, BERLIN);
    expect(status).toMatchObject({ isOpen: true, openEnd: true });
    expect(status?.weekSchedule?.[0]?.intervals).toEqual([
      { from: "12:00", to: "14:00", openEnd: true },
      { from: "17:00", to: "22:00" },
    ]);
    at("17:00");
    const evening = parseOpeningHours(raw, BERLIN);
    expect(evening).toMatchObject({ isOpen: true, nextChange: { kind: "closes", at: "22:00" } });
    expect(evening?.openEnd).toBeUndefined();
    at("21:00");
    expect(isOpenNow(raw, BERLIN)).toBe(false);
  });

  it("keeps an open end beside a fallback, a note or doubt", () => {
    const fallback = 'Tu 17:00+ || "by appointment"';
    at("10:00");
    expect(parseOpeningHours(fallback, BERLIN)).toMatchObject({
      isUnknown: true,
      weekSchedule: [
        { intervals: [{ from: "17:00", to: "17:00", openEnd: true }] },
        ...Array.from({ length: 6 }, () => ({
          intervals: [{ from: "00:00", to: "24:00", unknown: { comment: "by appointment" } }],
        })),
      ],
    });
    at("17:00");
    expect(parseOpeningHours(fallback, BERLIN)).toMatchObject({ isOpen: true, openEnd: true });
    expect(parseOpeningHours('Tu 12:00-18:00+ open "kitchen until 17:00+"', BERLIN)).toMatchObject({
      isOpen: true,
      openEnd: true,
      comment: "kitchen until 17:00+",
    });
    expect(parseOpeningHours("Tu 17:00+ unknown", BERLIN)).toMatchObject({ isUnknown: true });
  });

  it("never closes before the stated time", () => {
    at("10:00");
    const closing = (raw: string) => parseOpeningHours(raw, BERLIN)?.weekSchedule?.[0]?.intervals;
    expect(closing("Tu 12:00-18:00+,18:00-22:00")).toEqual([{ from: "12:00", to: "22:00" }]);
    expect(closing("Tu 18:00—22:00+")).toEqual([{ from: "18:00", to: "22:00", openEnd: true }]);
    const info = buildOpeningHoursInfo("Mo 09:00-34:00+", BERLIN);
    expect(isOpenAtBitmap(info?.weekBitmap, 2, 9)).toBe(true);
    expect(isOpenAtBitmap(info?.weekBitmap, 2, 10)).toBe(false);
  });

  it("is always open when open from midnight", () => {
    const info = buildOpeningHoursInfo("Mo-Su,PH 00:00+", BERLIN);
    expect(info?.isAlwaysOpen).toBe(true);
    expect(info?.status?.weekSchedule?.[1]?.intervals).toEqual([{ from: "00:00", to: "24:00" }]);
  });
});

describe("parseOpeningHours — hours that follow the sun", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    ["Berlin in summer", "2026-06-21T18:00:00Z", BERLIN, "04:43", "21:33"],
    ["Berlin in winter", "2026-12-21T12:00:00Z", BERLIN, "08:14", "15:54"],
    ["Auckland", "2026-06-21T03:00:00Z", { lat: -36.85, lon: 174.76 }, "07:33", "17:11"],
    ["Honolulu", "2026-06-21T20:00:00Z", { lat: 21.3, lon: -157.86 }, "05:50", "19:16"],
  ])("reads sunrise and sunset off the clock in %s", (_place, now, location, rise, set) => {
    vi.setSystemTime(new Date(now));
    const status = parseOpeningHours("sunrise-sunset", location);
    const today = status?.weekSchedule?.[0]?.intervals[0];
    expect(status).toMatchObject({ isOpen: true, nextChange: { kind: "closes", at: today?.to } });
    // The position's rounding moves the times by up to a minute.
    const minutes = (time = "") => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    expect(Math.abs(minutes(today?.from) - minutes(rise))).toBeLessThanOrEqual(1);
    expect(Math.abs(minutes(today?.to) - minutes(set))).toBeLessThanOrEqual(1);
  });

  it("states no hours where the sun does not set", () => {
    vi.setSystemTime(new Date("2026-06-21T12:00:00Z"));
    const status = parseOpeningHours("sunrise-sunset", { lat: 69.65, lon: 18.96 });
    expect(status).toMatchObject({ isUnknown: true, text: "sunrise-sunset" });
  });
});

describe("parseOpeningHours — the week", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-14T16:30:00Z")); // Tuesday 18:30 in Berlin
  });
  afterEach(() => vi.useRealTimers());

  const week = (raw: string) => parseOpeningHours(raw, BERLIN)?.weekSchedule;

  it("lists a night on the day it starts", () => {
    expect(week("Mo-We 18:00-02:00")?.slice(0, 3)).toEqual([
      { weekday: 2, isToday: true, intervals: [{ from: "18:00", to: "02:00" }] },
      { weekday: 3, isToday: false, intervals: [{ from: "18:00", to: "02:00" }] },
      { weekday: 4, isToday: false, intervals: [] },
    ]);
  });

  it("gives each day its part of hours that last for days", () => {
    const hours = week("We 09:00-24:00; Th 00:00-24:00; Fr 00:00-15:00")?.map((d) => d.intervals);
    expect(hours?.slice(1, 4)).toEqual([
      [{ from: "09:00", to: "24:00" }],
      [{ from: "00:00", to: "24:00" }],
      [{ from: "00:00", to: "15:00" }],
    ]);
  });

  it("keeps the certain hours of a week with hours by appointment", () => {
    const status = parseOpeningHours('Tu,We 08:00-12:00 || "nach Vereinbarung"', BERLIN);
    expect(status).toMatchObject({ isUnknown: true, comment: "nach Vereinbarung" });
    expect(status?.weekSchedule?.slice(0, 3)).toEqual([
      { weekday: 2, isToday: true, intervals: [{ from: "08:00", to: "12:00" }] },
      { weekday: 3, isToday: false, intervals: [{ from: "08:00", to: "12:00" }] },
      {
        weekday: 4,
        isToday: false,
        intervals: [{ from: "00:00", to: "24:00", unknown: { comment: "nach Vereinbarung" } }],
      },
    ]);
    expect(week('"nach Vereinbarung"')).toBeUndefined();
  });

  it("lists hours by appointment with their times, also beside definite hours", () => {
    const unknown = { comment: "by appointment" };
    const hours = week(
      'Tu 09:00-12:00, Tu 14:00-18:00 "by appointment"; We 19:00+ "by appointment"; Th 10:00-12:00,14:00-16:00 || closed',
    )?.map((day) => day.intervals);
    expect(hours?.slice(0, 3)).toEqual([
      [
        { from: "09:00", to: "12:00" },
        { from: "14:00", to: "18:00", unknown },
      ],
      [{ from: "19:00", to: "19:00", openEnd: true, unknown }],
      [
        { from: "10:00", to: "12:00" },
        { from: "14:00", to: "16:00" },
      ],
    ]);
    // Between two shifts, a fallback adds nothing.
    expect(week('Tu 08:00-12:00,14:00-18:00 || "by appointment"')?.[0]?.intervals).toEqual([
      { from: "08:00", to: "12:00" },
      { from: "14:00", to: "18:00" },
    ]);
  });
});

describe("parseOpeningHours — notes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T18:00:00Z")); // Thursday 19:00 in Berlin
  });
  afterEach(() => vi.useRealTimers());

  it("does not take a holiday's name for a note on its unknown hours", () => {
    const raw = "Mo-Fr 09:00-17:00; PH unknown";
    // Nor does it promise an opening then.
    const eve = parseOpeningHours(raw, BERLIN);
    expect(eve).toMatchObject({ isOpen: false });
    expect(eve?.nextChange).toBeUndefined();
    vi.setSystemTime(new Date("2026-12-25T11:00:00Z"));
    const holiday = parseOpeningHours(raw, BERLIN);
    expect(holiday).toMatchObject({ isUnknown: true, text: raw });
    expect(holiday?.comment).toBeUndefined();
    expect(holiday?.weekSchedule?.[0]?.intervals).toEqual([
      { from: "00:00", to: "24:00", unknown: { comment: undefined } },
    ]);
  });

  it("names the note on hours that are next but not definite", () => {
    expect(
      parseOpeningHours('We 09:00-17:00; Mo 14:00-16:00 "nur nach Anmeldung"', BERLIN),
    ).toMatchObject({
      isOpen: false,
      nextChange: { kind: "opens", at: "14:00", weekday: 1 },
      comment: "nur nach Anmeldung",
    });
    const wholeDay = parseOpeningHours('We 09:00-17:00; Fr "nur nach Anmeldung"', BERLIN);
    expect(wholeDay).toMatchObject({ isOpen: false });
    expect(wholeDay?.nextChange).toBeUndefined();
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

describe("isOpenThroughout", () => {
  const during = (raw: string | undefined, from: string, until: string, place = BERLIN) =>
    isOpenThroughout(raw, new Date(from), new Date(until), place);

  it("finds a closure at either end of the time and in between", () => {
    // Thursday noon to 13:00 in Berlin.
    const noon = (raw: string) => during(raw, "2026-05-28T10:00:00Z", "2026-05-28T11:00:00Z");
    expect(noon("24/7")).toBe(true);
    expect(noon("Mo-Fr 12:00-13:00")).toBe(true);
    expect(noon("Mo-Fr 08:00-12:30,12:30-18:00")).toBe(true);
    expect(noon("Mo-Fr 12:01-18:00")).toBe(false);
    expect(noon("Mo-Fr 08:00-12:59")).toBe(false);
    expect(noon("Mo-Fr 08:00-12:20,12:25-18:00")).toBe(false);
    expect(noon("Sa,Su 08:00-18:00")).toBe(false);
  });

  it("follows the hours past midnight", () => {
    const night = (raw: string) => during(raw, "2026-05-28T21:42:00Z", "2026-05-28T22:12:00Z");
    expect(night("Mo-Su 18:00-02:00")).toBe(true);
    expect(night("Th 08:00-24:00; Fr 00:00-20:00")).toBe(true);
    expect(night("Th 08:00-23:50; Fr 00:05-20:00")).toBe(false);
  });

  it("follows the place's clock when it is changed in between", () => {
    // 02:50 until the clock goes back from 03:00 to 02:00, then until 02:10.
    const autumn = (raw: string) => during(raw, "2026-10-25T00:50:00Z", "2026-10-25T01:10:00Z");
    expect(autumn("Mo-Su 00:00-04:00")).toBe(true);
    expect(autumn("Mo-Su 02:00-03:00")).toBe(true);
    expect(autumn("Mo-Su 02:20-03:00")).toBe(false);
    expect(autumn("Mo-Su 08:00-20:00")).toBe(false);
    // 01:50 until the clock goes forward from 02:00 to 03:00, then until 03:10.
    const spring = (raw: string) => during(raw, "2026-03-29T00:50:00Z", "2026-03-29T01:10:00Z");
    expect(spring("Mo-Su 00:00-02:00,03:00-05:00")).toBe(true);
    expect(spring("Mo-Su 00:00-02:00,03:05-05:00")).toBe(false);
    expect(spring("Mo-Su 03:00-05:00")).toBe(false);
  });

  it("states no verdict without hours or for hours it cannot evaluate then", () => {
    const noon = ["2026-05-28T10:00:00Z", "2026-05-28T11:00:00Z"] as const;
    expect(during(undefined, ...noon)).toBeUndefined();
    expect(during("not a schedule", ...noon)).toBeUndefined();
    expect(during('"by appointment"', ...noon)).toBeUndefined();
    expect(during('Mo-Fr 08:00-12:30, Mo-Fr 12:30-18:00 "on request"', ...noon)).toBeUndefined();
  });

  it("goes by the zone the place states, if there is such a zone", () => {
    // Badajoz lies in Spain; the lookup by coordinates takes it for Portugal, an hour behind.
    const badajoz = { lat: 38.88, lon: -7.16, countryCode: "es" };
    const evening = (timeZone?: string) =>
      during("Mo-Fr 08:00-18:00", "2026-10-05T16:15:00Z", "2026-10-05T16:45:00Z", {
        ...badajoz,
        ...(timeZone ? { timeZone } : {}),
      });
    expect(evening("Europe/Madrid")).toBe(false);
    expect(evening()).toBe(true);
    expect(evening("Not/AZone")).toBe(true);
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
