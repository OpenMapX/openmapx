import { afterEach, describe, expect, it, vi } from "vitest";
import { currentlyOpen, currentOpeningHoursInfo } from "./currentOpeningHours";
import {
  matchingOpeningHours,
  presentCategoryOpeningHours,
  presentOpeningHoursInfo,
} from "./openingHoursClient";

const raw = "Tu-Su,PH 10:00-18:00";
const point = { lat: 50.775736, lon: 6.0830154 };

describe("current opening hours", () => {
  afterEach(() => vi.useRealTimers());

  it("evaluates list and detail schedules with the same Aachen holiday context", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T18:00:00Z"));
    const list = await currentOpeningHoursInfo(raw, point);
    const detail = await currentOpeningHoursInfo(raw, { ...point, countryCode: "de" });
    expect(list?.status?.isUnknown).toBeFalsy();
    expect(list?.status).toEqual(detail?.status);
    expect(list?.weekBitmap).toEqual(detail?.weekBitmap);
    expect(list?.validUntil).toBeDefined();
  });

  it.each([
    // Boxing Day is a holiday in the United Kingdom, not in the United States.
    ["London", { lat: 51.5, lon: -0.12 }, "2026-12-28T12:00:00Z", false],
    ["Manhattan", { lat: 40.75, lon: -73.98 }, "2026-12-28T17:00:00Z", true],
    // Only Scotland has the second of January, given on the Monday in 2027.
    ["Edinburgh", { lat: 55.95, lon: -3.19, countryCode: "gb" }, "2027-01-04T12:00:00Z", false],
    ["Cardiff", { lat: 51.48, lon: -3.18, countryCode: "GB" }, "2027-01-04T12:00:00Z", true],
    ["Sydney", { lat: -33.87, lon: 151.2 }, "2027-01-26T02:00:00Z", false],
    ["Copenhagen", { lat: 55.676, lon: 12.568 }, "2026-12-25T12:00:00Z", false],
    // Constitution Day is a holiday in Puerto Rico only.
    ["San Juan", { lat: 18.46, lon: -66.1 }, "2028-07-25T15:00:00Z", false],
    ["Réunion", { lat: -20.88, lon: 55.45, countryCode: "fr" }, "2027-07-14T08:00:00Z", false],
    // Constance is in Germany although Switzerland is around the corner.
    ["Constance", { lat: 47.663, lon: 9.175 }, "2026-10-01T12:00:00Z", true],
  ])("knows whether it is a holiday in %s", async (_, location, time, open) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(time));
    expect(await currentlyOpen("Mo-Fr 09:00-17:00; PH off", location)).toBe(open);
  });

  it.each([
    // Epiphany
    ["Munich", [11.58, 48.14], "2027-01-06T11:00:00Z", false],
    ["Berlin", [13.4, 52.52], "2027-01-06T11:00:00Z", true],
    // St Stephen's Day
    ["Strasbourg", [7.75, 48.58], "2028-12-26T11:00:00Z", false],
    ["Nancy", [6.18, 48.69], "2028-12-26T11:00:00Z", true],
    ["Barcelona", [2.17, 41.38], "2028-12-26T11:00:00Z", false],
    ["Madrid", [-3.7, 40.42], "2028-12-26T11:00:00Z", true],
    // The end of slavery on Réunion
    ["Saint-Denis", [55.45, -20.88], "2027-12-20T08:00:00Z", false],
    // Our Lady of Africa
    ["Ceuta", [-5.31, 35.89], "2027-08-05T11:00:00Z", false],
    ["Melilla", [-2.94, 35.29], "2027-08-05T11:00:00Z", true],
    // Corpus Christi
    ["Fribourg", [7.16, 46.8], "2027-05-27T11:00:00Z", false],
    ["Zurich", [8.54, 47.37], "2027-05-27T11:00:00Z", true],
    // Patriots' Day
    ["Boston", [-71.06, 42.36], "2027-04-19T15:00:00Z", false],
    ["New York", [-73.98, 40.75], "2027-04-19T15:00:00Z", true],
    // Quebec's national holiday
    ["Gatineau", [-75.72, 45.44], "2027-06-24T15:00:00Z", false],
    ["Ottawa", [-75.7, 45.42], "2027-06-24T15:00:00Z", true],
    // Melbourne Cup Day
    ["Melbourne", [144.96, -37.81], "2027-11-02T01:00:00Z", false],
    ["Sydney", [151.21, -33.87], "2027-11-02T01:00:00Z", true],
    // The revolution of 1932
    ["São Paulo", [-46.63, -23.55], "2027-07-09T15:00:00Z", false],
    ["Rio de Janeiro", [-43.2, -22.9], "2027-07-09T15:00:00Z", true],
    // The day of the Republic of Tatarstan
    ["Kazan", [49.1, 55.8], "2027-08-30T09:00:00Z", false],
    ["Moscow", [37.6, 55.75], "2027-08-30T09:00:00Z", true],
  ] as const)("follows the holidays of the state %s is in", async (_, [lon, lat], time, open) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(time));
    expect(await currentlyOpen("Mo-Fr 09:00-17:00; PH off", { lat, lon })).toBe(open);
  });

  it("trusts the country a place names over the nearby border", async () => {
    vi.useFakeTimers();
    // The day of German unity, in the middle of Constance.
    vi.setSystemTime(new Date("2028-10-03T12:00:00Z"));
    const constance = { lat: 47.663, lon: 9.175 };
    expect(await currentlyOpen("Mo-Fr 09:00-17:00; PH off", constance)).toBe(false);
    expect(
      await currentlyOpen("Mo-Fr 09:00-17:00; PH off", { ...constance, countryCode: "ch" }),
    ).toBe(true);
  });

  it("leaves the holidays of Hong Kong open rather than taking those of China", async () => {
    const hongKong = { lat: 22.3, lon: 114.17, countryCode: "cn" };
    expect(await currentlyOpen("Mo-Fr 09:00-17:00; PH off", hongKong)).toBeUndefined();
  });

  it("keeps unresolved PH schedules neutral", async () => {
    const info = await currentOpeningHoursInfo(raw, { lat: 0, lon: 0 });
    expect(info?.status?.isUnknown).toBe(true);
  });

  it("does not assert a school-holiday verdict without a subdivision", async () => {
    const info = await currentOpeningHoursInfo("Mo-Fr 10:00-18:00; SH off", {
      ...point,
      countryCode: "de",
    });
    expect(info?.status?.isUnknown).toBe(true);
  });

  it("keeps unchanged marker inputs through clock ticks but replaces expired hours", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T10:00:00Z"));
    const info = await currentOpeningHoursInfo("24/7", point);
    const results = [{ openingHours: "24/7", openingHoursInfo: info }, {}];
    for (const seconds of [15, 30, 45]) {
      expect(presentCategoryOpeningHours(results, Date.now() + seconds * 1000)).toBe(results);
    }
    const expired = presentCategoryOpeningHours(results, Date.now() + 60_000);
    expect(expired[0]?.openingHoursInfo?.status?.isUnknown).toBe(true);
    expect(expired[1]).toBe(results[1]);
    expect(results[0]?.openingHoursInfo?.status?.isOpen).toBe(true);
  });

  it("expires a cached verdict while keeping its raw schedule available", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T10:00:00Z"));
    const info = await currentOpeningHoursInfo("Mo-Su 10:00-18:00", point);
    if (!info) throw new Error("Expected evaluated hours");
    expect(presentOpeningHoursInfo(info, raw, Date.now())?.status?.isUnknown).toBeFalsy();
    vi.advanceTimersByTime(61_000);
    const stale = presentOpeningHoursInfo(info, raw, Date.now());
    expect(stale?.status).toMatchObject({ isUnknown: true, isOpen: false, text: raw });
    expect(stale?.isAlwaysOpen).toBe(false);
    expect(stale?.weekBitmap).toBe("");
    expect(
      presentOpeningHoursInfo({ ...info, validUntil: undefined }, raw)?.status?.isUnknown,
    ).toBe(true);
  });

  it("does not carry a Nominatim verdict or source onto a different chosen schedule", () => {
    const now = Date.now();
    const chosen = matchingOpeningHours(
      "Mo-Fr 09:00-17:00",
      [
        {
          openingHours: "24/7",
          openingHoursInfo: {
            status: { isOpen: true },
            isAlwaysOpen: true,
            weekBitmap: "f".repeat(42),
            validUntil: new Date(now + 60_000).toISOString(),
          },
          openingHoursSource: { name: "OpenStreetMap" },
        },
      ],
      now,
    );
    expect(chosen.info?.status).toMatchObject({ isUnknown: true, text: "Mo-Fr 09:00-17:00" });
    expect(chosen.source).toBeUndefined();
  });

  it("says whether a place is open now with the holiday context its list verdict uses", async () => {
    vi.useFakeTimers();
    // Saturday 2026-09-26, 20:00 in Aachen: after Tu-Su 10:00-18:00.
    vi.setSystemTime(new Date("2026-09-26T18:00:00Z"));
    expect(await currentlyOpen(raw, point)).toBe(false);
    vi.setSystemTime(new Date("2026-09-26T10:00:00Z"));
    expect(await currentlyOpen(raw, point)).toBe(true);
    expect(await currentlyOpen(raw, { lat: 0, lon: 0 })).toBeUndefined();
    expect(await currentlyOpen(undefined, point)).toBeUndefined();
  });
});
