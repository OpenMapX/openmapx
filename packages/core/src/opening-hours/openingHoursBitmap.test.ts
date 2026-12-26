import OpeningHours from "opening_hours";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpeningHoursInfo } from "./openingHours";
import { isOpenAtBitmap } from "./openingHoursClient";

// The simple getters each create an iterator. Count both ways to sample
// a date, leaving all calendar and rule evaluation to the real parser.
let samples = 0;
let failingHour: number | undefined;
vi.mock("opening_hours", async (importOriginal) => {
  const { default: Parser } = await importOriginal<typeof import("opening_hours")>();
  return {
    default: class extends Parser {
      constructor(...args: ConstructorParameters<typeof Parser>) {
        super(...args);
        const { getIterator, getStatePair } = this;
        this.getIterator = (date) => {
          samples++;
          return getIterator.call(this, date);
        };
        this.getStatePair = (date) => {
          samples++;
          if (date?.getTime() === failingHour) {
            throw new Error("Cannot resolve this hour");
          }
          return getStatePair.call(this, date);
        };
      }
    },
  };
});

describe("forward opening-hours bitmap", () => {
  afterEach(() => {
    vi.useRealTimers();
    failingHour = undefined;
  });

  it.each(["24/7", "Mo-Fr 09:00-17:00"])("skips unchanged hours for %s", (raw) => {
    samples = 0;
    const bitmap = buildOpeningHoursInfo(raw)?.weekBitmap;
    expect(isOpenAtBitmap(bitmap, 1, 10)).toBe(true);
    expect(isOpenAtBitmap(bitmap, 0, 10)).toBe(raw === "24/7");
    // Allow room for the status and seven daily schedules as well.
    expect(samples).toBeLessThan(80);
  });

  it("tries the following hour again when one sample fails", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T10:15"));
    failingHour = new Date("2026-05-01T11:00").getTime();
    const info = buildOpeningHoursInfo("24/7");
    expect(info?.status?.isOpen).toBe(true);
    expect(isOpenAtBitmap(info?.weekBitmap, 5, 11)).toBe(false);
    expect(isOpenAtBitmap(info?.weekBitmap, 5, 12)).toBe(true);
  });

  it("checks a holiday at the place's midnight and reopens after the holidays", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T22:30Z")); // Thursday 23:30 in Berlin.
    const info = buildOpeningHoursInfo("Mo-Su 00:00-24:00; PH off", {
      lat: 52.516,
      lon: 13.388,
      countryCode: "de",
    });
    expect(info?.status?.isOpen).toBe(true);
    expect(isOpenAtBitmap(info?.weekBitmap, 5, 0)).toBe(false);
    expect(isOpenAtBitmap(info?.weekBitmap, 6, 23)).toBe(false);
    expect(isOpenAtBitmap(info?.weekBitmap, 0, 0)).toBe(true);
  });

  it.each([
    ["2026-03-26T14:15", "07:00+,12:00-16:00 || 24/7", "07:00-16:00 || 24/7"],
    ["2026-03-26T14:15", "20261224 off; 2026-2030 09:00-17:00"],
    ["2026-03-26T14:15", "Mar 01-31/2 00:00-20:00"],
    ["2026-10-24T11:28", "Oct 01-31/2 00:00-24:00"],
    ["2026-03-26T14:15", "Su 19:30-03:00; Fr-Su 19:45-02:30"],
    ["2026-03-29T00:00", "Sa,Su,Mo 02:00-20:30; Mo-Su 20:15-03:15"],
    ["2026-10-24T11:28", "Sa 18:00-04:00, Su 20:00-03:00"],
    ["2026-05-01T10:00", "24/7; 2026 May 08 09:00-11:00 off"],
    ["2026-12-31T23:59", 'Mo-Fr 07:45-11:15,12:10-16:30 || "on request"'],
    [
      "2026-04-04T22:32",
      "Mo-Su 08:00-18:00+; Su 11:00-14:00 unknown",
      "Mo-Su 08:00-27:00; Su 11:00-14:00 unknown",
    ],
  ])("matches independent hourly samples from %s for %s", (at, raw, withClosing = raw) => {
    const now = new Date(at);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const bitmap = buildOpeningHoursInfo(raw)?.weekBitmap;
    const parser = new OpeningHours(withClosing);
    const expected = [];
    const actual = [];
    for (let day = 0; day < 7; day++) {
      for (let hour = 0; hour < 24; hour++) {
        const date = new Date(now);
        const days = (day - now.getDay() + 7) % 7;
        date.setDate(now.getDate() + (days === 0 && hour <= now.getHours() ? 7 : days));
        date.setHours(hour, 0, 0, 0);
        expected.push(parser.getState(date) && !parser.getUnknown(date));
        actual.push(isOpenAtBitmap(bitmap, day, hour));
      }
    }
    expect(actual).toEqual(expected);
  });
});
