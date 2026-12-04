"use client";

import { addCollection, Icon } from "@iconify/react/offline";
import { type LngLat, weatherCodeToIcon, weatherIconIsDay } from "@openmapx/core";
import weatherMeteocons from "./meteocons.json";

addCollection(weatherMeteocons);

interface Props {
  code: number;
  isDay?: boolean;
  time: string;
  location?: LngLat;
  size?: number;
}

export function WeatherIcon({ code, isDay, time, location, size = 24 }: Props) {
  const iconName = weatherCodeToIcon(code, weatherIconIsDay(isDay, time, location));

  return <Icon icon={`meteocons:${iconName}`} width={size} height={size} aria-hidden="true" />;
}
