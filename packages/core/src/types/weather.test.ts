import { assertType, expect, it } from "vitest";
import type { CurrentWeather, DailyForecastPoint, HourlyForecastPoint } from "./weather";

it("accepts weather without measurements the source does not publish", () => {
  const hourly = { time: "2026-12-04T12:00:00Z", temperature: 12, weatherCode: 3 };
  const daily = {
    date: "2026-12-04",
    weatherCode: 3,
    temperatureMax: 14,
    temperatureMin: 8,
  };
  assertType<HourlyForecastPoint>(hourly);
  assertType<DailyForecastPoint>(daily);
  assertType<CurrentWeather>(hourly);
  expect(Object.keys(hourly)).toEqual(["time", "temperature", "weatherCode"]);
});
