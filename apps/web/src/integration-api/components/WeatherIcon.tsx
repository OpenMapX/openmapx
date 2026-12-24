"use client";

import { addCollection, Icon } from "@iconify/react/offline";
import { type LngLat, weatherCodeToIcon, weatherIconIsDay } from "@openmapx/core";
import weatherMeteocons from "./meteocons.json";

addCollection(weatherMeteocons);

/** The clouds are almost white; on a light surface only an outline shows them. */
const OUTLINE = "drop-shadow(0 0 0.5px rgb(60 72 100 / 0.7))";

interface Props {
  code: number;
  isDay?: boolean;
  time: string;
  location?: LngLat;
  size?: number;
}

export function WeatherIcon({ code, isDay, time, location, size = 24 }: Props) {
  const iconName = weatherCodeToIcon(code, weatherIconIsDay(isDay, time, location));

  return (
    <Icon
      icon={`meteocons:${iconName}`}
      width={size}
      height={size}
      aria-hidden="true"
      style={{ filter: OUTLINE }}
    />
  );
}
