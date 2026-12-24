// @vitest-environment node
import meteocons from "@iconify-json/meteocons/icons.json";
import { weatherCodeToIcon } from "@openmapx/core";
import { expect, it } from "vitest";
import { brightSkyWeatherCode } from "../../../../../integrations/weather-bright-sky";
import { parseMetSymbol } from "../../../../../integrations/weather-met-norway";
import { WeatherIcon } from "./WeatherIcon";

it("uses the day variant when coordinates are unavailable", () => {
  expect(WeatherIcon({ code: 0, time: "2026-03-10T00:00:00Z" })?.props.src).toBe(
    "/icons/meteocons/clear-day-fill.svg",
  );
});

it.each(["cloudy", "rain", "snow", "fog"])(
  "renders Bright Sky and MET Norway %s by day and night",
  (symbol) => {
    const codes = [
      brightSkyWeatherCode({ icon: symbol, cloud_cover: null }, null),
      parseMetSymbol(symbol).wmo,
    ];
    for (const code of codes) {
      expect(code).toBeDefined();
      if (code === undefined) throw new Error("Missing fixture condition");
      for (const [time, isDay] of [
        ["2026-03-10T12:00:00Z", true],
        ["2026-03-10T00:00:00Z", false],
      ] as const) {
        expect(WeatherIcon({ code, time, location: [13.4, 52.5] })?.props.src).toBe(
          `/icons/meteocons/${weatherCodeToIcon(code, isDay)}.svg`,
        );
      }
    }
  },
);

it("names only icons the Meteocons package has", () => {
  const { icons }: { icons: Record<string, unknown> } = meteocons;
  const missing = new Set<string>();
  for (let code = 0; code <= 99; code++) {
    for (const isDay of [true, false]) {
      const name = weatherCodeToIcon(code, isDay);
      if (!(name in icons)) missing.add(name);
    }
  }
  expect([...missing]).toEqual([]);
});
