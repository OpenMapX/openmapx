"use client";

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale } from "next-intl";
import { useEffect, useRef } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { groundNavigationSettings } from "./groundPackage";
import type { TripSettingsPatch } from "./tripCommands";

function tripSettings(locale: string): TripSettingsPatch {
  return {
    ...groundNavigationSettings(),
    units: useSettingsStore.getState().units,
    locale: locale === "de" ? "de" : "en",
  };
}

/**
 * Tells the trip under way about each setting that changes, wherever in the app
 * that happens.
 *
 * A trip keeps the settings it was started with, because in the installed app it
 * guides without the page. A change is sent whether or not a trip is shown: one
 * made while a start is in flight waits behind it and reaches the new trip, and
 * one made without a trip is refused, while the next start reads the stored value.
 */
export function TripSettingsSync() {
  const { commands } = useMobileRuntimeContext();
  const locale = useLocale();
  const told = useRef<TripSettingsPatch | null>(null);

  useEffect(() => {
    const tell = () => {
      const settings = tripSettings(locale);
      const before = told.current ?? settings;
      told.current = settings;
      const changed = Object.entries(settings).filter(
        ([key, value]) => before[key as keyof TripSettingsPatch] !== value,
      );
      if (changed.length === 0) return;
      void commands?.updateSettings(Object.fromEntries(changed)).catch(() => undefined);
    };
    tell();
    const stops = [useNavigationStore.subscribe(tell), useSettingsStore.subscribe(tell)];
    return () => {
      for (const stop of stops) stop();
    };
  }, [commands, locale]);

  return null;
}
