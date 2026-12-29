// @vitest-environment jsdom

import { useSettingsStore } from "@openmapx/core";
import { de, en } from "@openmapx/i18n";
import { renderHook } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { useOpeningHoursText } from "./useOpeningHoursText";

// The real catalogs and the real provider: the point of this hook is that the
// strings come from next-intl, so mocking it would test nothing.
const MESSAGES = { en, de } as const;

function wrapperFor(locale: "en" | "de") {
  return ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale={locale} messages={MESSAGES[locale]} timeZone="Europe/Berlin">
      {children}
    </NextIntlClientProvider>
  );
}

function textFor(locale: "en" | "de") {
  return renderHook(() => useOpeningHoursText(), { wrapper: wrapperFor(locale) }).result.current;
}

// 2026-07-22 is a Wednesday; weekday indices are 0 = Sunday.
const WEDNESDAY = 3;
const MONDAY = 1;

beforeEach(() => {
  useSettingsStore.setState({ timeFormat: "auto" });
});

describe("useOpeningHoursText: status detail", () => {
  it("renders an always-open place in the active locale", () => {
    const status = { isOpen: true };
    expect(textFor("en").detail(status)).toBe("Open 24 hours");
    expect(textFor("de").detail(status)).toBe("24 Stunden geöffnet");
  });

  it("renders the state word in the active locale", () => {
    expect(textFor("de").state({ isOpen: true })).toBe("Geöffnet");
    expect(textFor("de").state({ isOpen: false })).toBe("Geschlossen");
  });

  it("renders a same-day closing time", () => {
    const status = {
      isOpen: true,
      nextChange: { kind: "closes", at: "18:00", weekday: WEDNESDAY, day: "today" },
    } as const;
    // "auto" follows the locale's own convention: 12h for en, 24h for de.
    expect(textFor("en").detail(status)).toBe("Closes at 6:00 PM");
    expect(textFor("de").detail(status)).toBe("Schließt um 18:00");
  });

  it("renders tomorrow separately from a named weekday", () => {
    const tomorrow = {
      isOpen: false,
      nextChange: { kind: "opens", at: "06:30", weekday: WEDNESDAY, day: "tomorrow" },
    } as const;
    expect(textFor("en").detail(tomorrow)).toBe("Opens tomorrow at 6:30 AM");
    expect(textFor("de").detail(tomorrow)).toBe("Öffnet morgen um 06:30");

    const later = {
      isOpen: false,
      nextChange: { kind: "opens", at: "09:00", weekday: MONDAY, day: "other" },
    } as const;
    expect(textFor("en").detail(later)).toBe("Opens Mon at 9:00 AM");
    // German short weekday, from Intl rather than a translation key.
    expect(textFor("de").detail(later)).toBe("Öffnet Mo um 09:00");
  });

  it("dates a change a week or more away instead of naming a bare weekday", () => {
    const nextWeek = {
      isOpen: false,
      nextChange: { kind: "opens", at: "08:00", weekday: 6, day: "other", date: "2026-06-06" },
    } as const;
    expect(textFor("en").detail(nextWeek)).toBe("Opens Sat, Jun 6 at 8:00 AM");
    expect(textFor("de").detail(nextWeek)).toBe("Öffnet Sa., 6. Juni um 08:00");

    const closesLater = {
      isOpen: true,
      nextChange: { kind: "closes", at: "18:00", weekday: 0, day: "other", date: "2026-06-07" },
    } as const;
    expect(textFor("de").detail(closesLater)).toBe("Schließt So., 7. Juni um 18:00");
  });

  it("does not turn unevaluable hours into a closed verdict or primary raw syntax", () => {
    const status = { isOpen: false, isUnknown: true, text: "Mo-Su, PH 00:00-24:00" };
    expect(textFor("en").state(status)).toBe("Opening hours unconfirmed");
    expect(textFor("de").state(status)).toBe("Öffnungszeiten unbestätigt");
    expect(textFor("de").detail(status)).toBe("");
    expect(textFor("de").state({ isOpen: false, isUnknown: true })).toBe(
      "Öffnungszeiten unbestätigt",
    );
  });

  it("says that no closing time is set, or that it may be later", () => {
    const evening = { isOpen: true, openEnd: true } as const;
    expect(textFor("en").detail(evening)).toBe("No set closing time");
    expect(textFor("de").detail(evening)).toBe("Ende offen");
    const untilAtLeast = {
      ...evening,
      nextChange: { kind: "closes", at: "18:00", weekday: WEDNESDAY, day: "today" },
    } as const;
    expect(textFor("en").detail(untilAtLeast)).toBe("Closes at 6:00 PM or later");
    expect(textFor("de").detail(untilAtLeast)).toBe("Schließt um 18:00 oder später");
  });

  it("shows the note on hours that are not definite", () => {
    const status = { isOpen: false, isUnknown: true, comment: "nach Vereinbarung" };
    expect(textFor("en").state(status)).toBe("nach Vereinbarung");
    expect(textFor("en").detail(status)).toBe("");
  });

  it("adds only the reason to a place that stays closed", () => {
    expect(textFor("de").detail({ isOpen: false })).toBe("");
    expect(textFor("de").detail({ isOpen: false, comment: "Umbau" })).toBe("Umbau");
  });

  it("appends the opening_hours comment", () => {
    const status = {
      isOpen: true,
      comment: "ring the bell",
      nextChange: { kind: "closes", at: "18:00", weekday: WEDNESDAY, day: "today" },
    } as const;
    expect(textFor("en").detail(status)).toBe("Closes at 6:00 PM (ring the bell)");
  });
});

describe("useOpeningHoursText: week schedule", () => {
  it("names weekdays in the active locale", () => {
    expect(textFor("en").weekday(WEDNESDAY)).toBe("Wednesday");
    expect(textFor("de").weekday(WEDNESDAY)).toBe("Mittwoch");
    expect(textFor("de").weekday(0)).toBe("Sonntag");
  });

  it("matches Intl.DateTimeFormat for all weekdays, out-of-range indices, and invalid ISO dates", () => {
    for (const locale of ["en", "de"] as const) {
      const api = textFor(locale);
      const longFmt = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
      for (const day of [-1, 0, 1, 2, 3, 4, 5, 6, 7]) {
        expect(api.weekday(day)).toBe(longFmt.format(new Date(Date.UTC(2024, 0, 7 + day))));
      }
      const badDate = {
        isOpen: false,
        nextChange: {
          kind: "opens" as const,
          at: "09:00",
          weekday: MONDAY,
          day: "other" as const,
          date: "not-a-date",
        },
      };
      const noDate = {
        isOpen: false,
        nextChange: { kind: "opens" as const, at: "09:00", weekday: MONDAY, day: "other" as const },
      };
      expect(api.detail(badDate)).toBe(api.detail(noDate));
    }
  });

  it("renders open ends and a day without definite hours", () => {
    const day = (from: string, to: string) => ({
      weekday: 0,
      intervals: [{ from, to, openEnd: true as const }],
      isToday: false,
    });
    expect(textFor("en").dayHours(day("17:00", "17:00"))).toBe("from 5:00 PM");
    expect(textFor("de").dayHours(day("17:00", "17:00"))).toBe("ab 17:00");
    expect(textFor("de").dayHours(day("12:00", "18:00"))).toBe("12:00–18:00 oder später");
    const doubtful = (from: string, to: string, comment?: string) => ({
      weekday: 0,
      intervals: [{ from, to, unknown: { comment } }],
      isToday: false,
    });
    const de = textFor("de");
    expect(de.dayHours(doubtful("00:00", "24:00", "nach Vereinbarung"))).toBe("nach Vereinbarung");
    expect(de.dayHours(doubtful("16:00", "19:00", "14-tägig"))).toBe("16:00–19:00 (14-tägig)");
    expect(de.dayHours(doubtful("00:00", "24:00"))).toBe("Öffnungszeiten unbestätigt");
  });

  it("renders a closed day, an all-day span, and split spans", () => {
    const t = textFor("de");
    expect(t.dayHours({ weekday: 0, intervals: [], isToday: false })).toBe("Geschlossen");
    expect(
      t.dayHours({ weekday: 0, intervals: [{ from: "00:00", to: "24:00" }], isToday: false }),
    ).toBe("24 Stunden geöffnet");
    expect(
      t.dayHours({
        weekday: 0,
        intervals: [
          { from: "09:00", to: "12:00" },
          { from: "13:00", to: "17:00" },
        ],
        isToday: false,
      }),
    ).toBe("09:00–12:00, 13:00–17:00");
  });
});

describe("useOpeningHoursText: time format preference", () => {
  // German defaults to a 24h clock, so an explicit 12h preference has to
  // override the locale for this to prove anything.
  it("lets the Settings 12-hour preference override the locale default", () => {
    useSettingsStore.setState({ timeFormat: "12h" });
    const status = {
      isOpen: true,
      nextChange: { kind: "closes", at: "18:00", weekday: WEDNESDAY, day: "today" },
    } as const;
    expect(textFor("de").detail(status)).toBe("Schließt um 6:00 PM");
  });
});

it("refreshes weekdays on a live Intl replacement and restoration", () => {
  const { result, rerender } = renderHook(() => useOpeningHoursText(), {
    wrapper: wrapperFor("en"),
  });
  const { DateTimeFormat } = Intl;
  expect(result.current.weekday(MONDAY)).toBe("Monday");
  try {
    Intl.DateTimeFormat = new Proxy(DateTimeFormat, {
      construct: (ctor, [locale, opts]) => new ctor(opts?.weekday ? "de" : locale, opts),
    });
    rerender();
    expect(result.current.weekday(MONDAY)).toBe("Montag");
  } finally {
    Intl.DateTimeFormat = DateTimeFormat;
  }
  rerender();
  expect(result.current.weekday(MONDAY)).toBe("Monday");
});
