"use client";

import { useSettingsStore } from "@openmapx/core";
import { useLocale } from "next-intl";
import { useMemo } from "react";

/** Writes weather readings, which the API reports in metric units, in the reader's language and units. */
export function useWeatherFormat() {
  const locale = useLocale();
  const imperial = useSettingsStore((s) => s.units === "imperial");
  return useMemo(() => {
    const unit = (value: number, name: string, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(locale, {
        style: "unit",
        unit: name,
        maximumFractionDigits: 0,
        ...options,
      }).format(value);
    // Adding zero turns the "-0" of a rounded -0.4 into "0".
    const degrees = (celsius: number) => Math.round(imperial ? celsius * 1.8 + 32 : celsius) + 0;
    return {
      /** "12°C" */
      temperature: (celsius: number) => unit(degrees(celsius), imperial ? "fahrenheit" : "celsius"),
      /** "12°", beside a temperature that names the unit. */
      shortTemperature: (celsius: number) =>
        unit(degrees(celsius), "degree", { unitDisplay: "narrow" }),
      windSpeed: (kmh: number) =>
        imperial ? unit(kmh / 1.609344, "mile-per-hour") : unit(kmh, "kilometer-per-hour"),
      precipitation: (mm: number) =>
        imperial
          ? unit(mm / 25.4, "inch", { maximumFractionDigits: 2 })
          : unit(mm, "millimeter", { maximumFractionDigits: 1 }),
      pressure: (hPa: number) =>
        `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0, useGrouping: false }).format(hPa)} hPa`,
      percent: (value: number) =>
        new Intl.NumberFormat(locale, { style: "percent" }).format(value / 100),
    };
  }, [locale, imperial]);
}
