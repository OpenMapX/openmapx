import { describe, expect, it } from "vitest";
import { weatherCodeToDescription, weatherCodeToIcon, weatherIconIsDay } from "./weatherCodes";

it("chooses icon variants from solar altitude only when provider day/night is absent", () => {
  expect(weatherIconIsDay(undefined, "2026-03-10T12:00:00Z", [13.4, 52.5])).toBe(true);
  expect(weatherIconIsDay(undefined, "2026-03-10T00:00:00Z", [13.4, 52.5])).toBe(false);
  expect(weatherIconIsDay(false, "2026-03-10T12:00:00Z", [13.4, 52.5])).toBe(false);
  expect(weatherIconIsDay(true, "2026-03-10T00:00:00Z", [13.4, 52.5])).toBe(true);
  expect(weatherIconIsDay(undefined, "2026-03-10T00:00:00Z")).toBe(true);
  expect(weatherIconIsDay(undefined, "2026-06-21T00:00:00Z", [18.96, 69.65])).toBe(true);
  expect(weatherIconIsDay(undefined, "2026-12-21T12:00:00Z", [18.96, 69.65])).toBe(false);
});

it("has no icon while day or night is unknown", () => {
  expect(weatherCodeToIcon(61, undefined)).toBeUndefined();
});

it("uses a day icon when the weather time cannot be parsed", () => {
  expect(weatherIconIsDay(undefined, "garbage", [174.76, -36.85])).toBe(true);
});

describe("WMO 4677 mixed, hail-shower and heavy-thunderstorm codes", () => {
  it.each([
    [68, "Light rain and snow", "partly-cloudy-day-sleet-fill", "partly-cloudy-night-sleet-fill"],
    [69, "Rain and snow", "overcast-day-sleet-fill", "overcast-night-sleet-fill"],
    [
      83,
      "Light rain and snow showers",
      "partly-cloudy-day-sleet-fill",
      "partly-cloudy-night-sleet-fill",
    ],
    [84, "Rain and snow showers", "overcast-day-sleet-fill", "overcast-night-sleet-fill"],
    [89, "Light hail showers", "partly-cloudy-day-hail-fill", "partly-cloudy-night-hail-fill"],
    [90, "Hail showers", "overcast-day-hail-fill", "overcast-night-hail-fill"],
    [
      97,
      "Heavy thunderstorm",
      "thunderstorms-day-extreme-fill",
      "thunderstorms-night-extreme-fill",
    ],
  ])("describes code %i as %s", (code, description, dayIcon, nightIcon) => {
    expect(weatherCodeToDescription(code)).toBe(description);
    expect(weatherCodeToIcon(code, true)).toBe(dayIcon);
    expect(weatherCodeToIcon(code, false)).toBe(nightIcon);
  });

  it("keeps unmapped codes on the unknown fallback", () => {
    expect(weatherCodeToDescription(70)).toBe("Unknown");
  });
});

describe("WMO 4677 obscuration codes", () => {
  it.each([
    [4, "Smoke", "smoke-fill", "smoke-fill"],
    [5, "Haze", "haze-day-fill", "haze-night-fill"],
    [6, "Dust", "dust-fill", "dust-fill"],
    [10, "Mist", "mist-fill", "mist-fill"],
  ])("describes code %i as %s", (code, description, dayIcon, nightIcon) => {
    expect(weatherCodeToDescription(code)).toBe(description);
    expect(weatherCodeToIcon(code, true)).toBe(dayIcon);
    expect(weatherCodeToIcon(code, false)).toBe(nightIcon);
  });

  it("preserves the generic fallback for an unknown code", () => {
    expect(weatherCodeToIcon(999, true)).toBe("overcast-day-fill");
    expect(weatherCodeToIcon(999, false)).toBe("overcast-night-fill");
  });
});
