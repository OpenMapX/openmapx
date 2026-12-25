import type { DailyForecastPoint, HourlyForecastPoint, WeatherForecast } from "@openmapx/core";
import { useSettingsStore } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth, render, screen, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

import { PlaceForecast } from "./PlaceForecast";

const TOKYO = { lat: 35.68, lng: 139.76 };

function forecast(hourly: HourlyForecastPoint[], daily: DailyForecastPoint[]): WeatherForecast {
  return {
    hourly: { source: "test", points: hourly },
    daily: { source: "test", points: daily },
  };
}

const HOURS: HourlyForecastPoint[] = [
  // The hour that has begun: the readings above the strip describe it.
  { time: "2026-12-25T14:00:00Z", temperature: 5, weatherCode: 3 },
  {
    time: "2026-12-25T15:00:00Z",
    temperature: -0.4,
    weatherCode: 61,
    precipitationProbability: 80,
  },
  { time: "2026-12-25T16:00:00Z", temperature: 3.6, weatherCode: 0 },
];
const DAYS: DailyForecastPoint[] = [
  { date: "2026-12-24", weatherCode: 0, temperatureMax: 1, temperatureMin: 0 },
  {
    date: "2026-12-25",
    weatherCode: 63,
    temperatureMax: 7.2,
    temperatureMin: 2.1,
    precipitationSum: 12.34,
  },
  {
    date: "2026-12-26",
    weatherCode: 0,
    temperatureMax: 9,
    temperatureMin: -3,
    precipitationSum: 0,
  },
  { date: "2026-12-27", weatherCode: 61, temperatureMax: 5, temperatureMin: 4 },
];

const rows = (name: string) => within(screen.getByRole("list", { name })).getAllByRole("listitem");

describe("PlaceForecast", () => {
  beforeEach(() => {
    // Friday, 23:37 in Tokyo.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T14:37:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    useSettingsStore.setState({ units: "metric", timeFormat: "auto" });
  });

  it("lists the coming hours in the place's own time", () => {
    useSettingsStore.setState({ timeFormat: "24h" });
    render(<PlaceForecast {...TOKYO} forecast={forecast(HOURS, [])} />);
    expect(rows("Next hours").map((row) => row.textContent)).toEqual([
      "00:00Slight rain0°Chance of precipitation: 80%",
      "01:00Clear sky4°",
    ]);
    expect(screen.queryByRole("list", { name: "Next days" })).toBeNull();
  });

  it("lists the days from today at the place", () => {
    render(<PlaceForecast {...TOKYO} forecast={forecast([], DAYS)} />);
    expect(rows("Next days").map((row) => row.textContent)).toEqual([
      "TodayPrecipitation: 12.3 mmModerate rainHigh: 7°Low: 2°",
      "SaturdayPrecipitation: 0 mmClear skyHigh: 9°Low: -3°",
      "SundaySlight rainHigh: 5°Low: 4°",
    ]);
    expect(screen.queryByRole("list", { name: "Next hours" })).toBeNull();
  });

  it("reads the days in the provider's zone where the looked-up one differs", () => {
    const inHonolulu = DAYS.map((day) => ({ ...day, timeZone: "Pacific/Honolulu" }));
    vi.setSystemTime(new Date("2026-12-25T09:30:00Z"));
    render(<PlaceForecast {...TOKYO} forecast={forecast([], inHonolulu)} />);
    expect(nth(rows("Next days"), 0)).toHaveTextContent("TodayClear skyHigh: 1°");
  });

  it("follows the unit setting", () => {
    useSettingsStore.setState({ units: "imperial" });
    render(<PlaceForecast {...TOKYO} forecast={forecast(HOURS, DAYS)} />);
    expect(nth(rows("Next hours"), 0)).toHaveTextContent("31°");
    expect(nth(rows("Next days"), 0)).toHaveTextContent("0.49 in");
    expect(nth(rows("Next days"), 0)).toHaveTextContent("High: 45°");
  });
});
