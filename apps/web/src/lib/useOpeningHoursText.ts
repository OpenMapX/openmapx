"use client";

import type { DaySchedule, OpeningHoursStatus, OpeningInterval } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

export interface OpeningHoursText {
  /** Translated open or closed state, else the note on the hours ("by appointment"). */
  state: (status: OpeningHoursStatus) => string;
  /**
   * e.g. "Closes at 17:00", "Opens Mon at 09:00", "Opens Sat, Jun 6 at 09:00",
   * "Open 24 hours", "No set closing time". Empty when the state says it all.
   */
  detail: (status: OpeningHoursStatus) => string;
  /** Localized weekday name for the expanded schedule, e.g. "Mittwoch". */
  weekday: (weekday: number) => string;
  /** One day's hours, e.g. "09:00–17:00", "from 17:00", "Open 24 hours", "Closed". */
  dayHours: (day: DaySchedule) => string;
}

/**
 * A Date carrying `hh:mm` as its *local* fields, so `formatClockTime` renders
 * exactly that wall-clock in the user's 12h/24h preference. The calendar day is
 * irrelevant, only hour and minute are formatted.
 */
function wallClock(hhmm: string): Date {
  const [h, m] = hhmm.split(":");
  const d = new Date(2000, 0, 1);
  // "24:00" means end-of-day; roll it to 00:00 so Intl renders it as midnight.
  d.setHours(Number(h) % 24, Number(m), 0, 0);
  return d;
}

const MAX_LOCALE_CACHE_SIZE = 64;

interface OpeningHoursFormatters {
  longWeekday: Intl.DateTimeFormat;
  shortWeekday: Intl.DateTimeFormat;
  datedLabel: Intl.DateTimeFormat;
  longWeekdays: readonly string[];
  shortWeekdays: readonly string[];
}

let openingHoursConstructor = Intl.DateTimeFormat;
const openingHoursFormatters = new Map<string, OpeningHoursFormatters>();

function getOpeningHoursFormatters(
  locale: string,
  DateTimeFormat: typeof Intl.DateTimeFormat,
): OpeningHoursFormatters {
  if (openingHoursConstructor !== DateTimeFormat) {
    openingHoursFormatters.clear();
    openingHoursConstructor = DateTimeFormat;
  }
  const cached = openingHoursFormatters.get(locale);
  if (cached) {
    openingHoursFormatters.delete(locale);
    openingHoursFormatters.set(locale, cached);
    return cached;
  }
  const longWeekday = new DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  const shortWeekday = new DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const datedLabel = new DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  // 2024-01-07 is a Sunday, so adding the weekday index lands on that day.
  const longWeekdays = Array.from({ length: 7 }, (_, day) =>
    longWeekday.format(new Date(Date.UTC(2024, 0, 7 + day))),
  );
  const shortWeekdays = Array.from({ length: 7 }, (_, day) =>
    shortWeekday.format(new Date(Date.UTC(2024, 0, 7 + day))),
  );
  const bundle: OpeningHoursFormatters = {
    longWeekday,
    shortWeekday,
    datedLabel,
    longWeekdays,
    shortWeekdays,
  };
  if (openingHoursFormatters.size >= MAX_LOCALE_CACHE_SIZE) {
    const oldest = openingHoursFormatters.keys().next().value;
    if (oldest !== undefined) openingHoursFormatters.delete(oldest);
  }
  openingHoursFormatters.set(locale, bundle);
  return bundle;
}

/**
 * Turns the server's structured `OpeningHoursStatus` into display text.
 *
 * The API deliberately ships data (weekday indices, "HH:MM" wall-clock spans,
 * an opens/closes descriptor) rather than sentences, so everything the user
 * reads is built here: translated through next-intl and formatted through the
 * Settings time-format preference. Both the place panel and the category list
 * go through this hook so they can't drift apart.
 */
export function useOpeningHoursText(): OpeningHoursText {
  const t = useTranslations("openingHours");
  const tc = useTranslations("common");
  const locale = useLocale();
  const { time } = useDateTimeFormat();
  const formatters = getOpeningHoursFormatters(locale, Intl.DateTimeFormat);

  return useMemo<OpeningHoursText>(() => {
    const { longWeekday, shortWeekday, datedLabel, longWeekdays, shortWeekdays } = formatters;
    const longName = (weekday: number) =>
      longWeekdays[weekday] ?? longWeekday.format(new Date(Date.UTC(2024, 0, 7 + weekday)));
    const shortName = (weekday: number) =>
      shortWeekdays[weekday] ?? shortWeekday.format(new Date(Date.UTC(2024, 0, 7 + weekday)));
    // A change a week or more away arrives dated; "Sat, Jun 6" rather than a
    // bare "Sat", which would read as the coming Saturday.
    const dateLabel = (isoDate: string, weekday: number) => {
      const date = new Date(`${isoDate}T00:00:00Z`);
      if (Number.isNaN(date.getTime())) return shortName(weekday);
      return datedLabel.format(date);
    };
    const at = (hhmm: string) => time(wallClock(hhmm));

    // Spelled out rather than built from `${kind}${day}At` so the translation
    // checker can see every key statically.
    const changeText = (status: OpeningHoursStatus) => {
      const next = status.nextChange;
      if (!next) {
        if (status.openEnd) return t("noClosingTime");
        // Nothing ahead within a year: open forever, or closed forever.
        return status.isOpen ? t("open24Hours") : "";
      }
      const day = next.date ? dateLabel(next.date, next.weekday) : shortName(next.weekday);
      const values = { time: at(next.at), day };
      if (next.kind === "closes") {
        if (next.day === "today") return t("closesAt", values);
        if (next.day === "tomorrow") return t("closesTomorrowAt", values);
        return t("closesOnAt", values);
      }
      if (next.day === "today") return t("opensAt", values);
      if (next.day === "tomorrow") return t("opensTomorrowAt", values);
      return t("opensOnAt", values);
    };

    const detail = (status: OpeningHoursStatus) => {
      if (status.isUnknown) return "";
      const change = changeText(status);
      const text = status.nextChange && status.openEnd ? t("orLater", { text: change }) : change;
      if (!text || !status.comment) return text || (status.comment ?? "");
      return `${text} (${status.comment})`;
    };

    return {
      state: (status) =>
        status.isUnknown
          ? (status.comment ?? t("unconfirmed"))
          : status.isOpen
            ? tc("open")
            : tc("closed"),
      detail,
      weekday: longName,
      dayHours: (day) => {
        if (day.intervals.length === 0) return tc("closed");
        const allDay = ({ from, to }: OpeningInterval) => from === "00:00" && to === "24:00";
        if (day.intervals.some((i) => allDay(i) && !i.unknown)) return t("open24Hours");
        return day.intervals
          .map((interval) => {
            const { from, to, openEnd, unknown } = interval;
            const note = unknown && (unknown.comment ?? t("unconfirmed"));
            if (note && allDay(interval)) return note;
            let span = `${at(from)}–${at(to)}`;
            if (openEnd) {
              span = from === to ? t("fromTime", { time: at(from) }) : t("orLater", { text: span });
            }
            return note ? `${span} (${note})` : span;
          })
          .join(", ");
      },
    };
  }, [t, tc, time, formatters]);
}
