"use client";

import {
  formatCalendarDate,
  formatClockTime,
  formatDateAndTime,
  formatRecentOrDateTime,
  formatRelativeTime,
  useSettingsStore,
} from "@openmapx/core";
import type { DateTimeFormatters } from "@openmapx/web-sdk";
import { useLocale } from "next-intl";
import { useMemo } from "react";

export type { DateTimeFormatters };

/**
 * Reactive date/time formatters bound to the active locale and the user's
 * Settings preferences (`timeFormat`/`dateFormat`). Re-renders consumers when
 * the preference changes. Use this for any user-facing wall-clock time or
 * calendar date so the Settings → Time/Date format choice takes effect.
 */
export function useDateTimeFormat(): DateTimeFormatters {
  const locale = useLocale();
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const dateFormat = useSettingsStore((s) => s.dateFormat);
  return useMemo<DateTimeFormatters>(
    () => ({
      time: (value, opts) =>
        formatClockTime(value, {
          locale,
          timeFormat,
          timeZone: opts?.timeZone,
          seconds: opts?.seconds,
        }),
      date: (value, opts) =>
        formatCalendarDate(value, { locale, dateFormat, timeZone: opts?.timeZone }),
      dateTime: (value, opts) =>
        formatDateAndTime(value, { locale, timeFormat, dateFormat, timeZone: opts?.timeZone }),
      relative: (value) => formatRelativeTime(value, { locale }),
      recent: (value) => formatRecentOrDateTime(value, { locale, timeFormat, dateFormat }),
    }),
    [locale, timeFormat, dateFormat],
  );
}
