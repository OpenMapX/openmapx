"use client";

import { type LngLat, weatherCodeToIcon, weatherIconIsDay } from "@openmapx/core";

interface Props {
  code: number;
  isDay?: boolean;
  time: string;
  location?: LngLat;
  size?: number;
}

/**
 * The Meteocons SVGs are written to `/icons/meteocons/` at build time (see
 * `apps/web/scripts/copy-preset-icons.mjs`).
 */
export function WeatherIcon({ code, isDay, time, location, size = 24 }: Props) {
  const name = weatherCodeToIcon(code, weatherIconIsDay(isDay, time, location));

  return (
    // biome-ignore lint/performance/noImgElement: a small static SVG gains nothing from next/image.
    <img
      src={`/icons/meteocons/${name}.svg`}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
    />
  );
}
