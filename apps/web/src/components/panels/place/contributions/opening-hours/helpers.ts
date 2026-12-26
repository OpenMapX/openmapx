import {
  OSM_MONTHS,
  type OsmMonth,
  type OsmNthEntry,
  type OsmNthValue,
  type OsmSolarEvent,
  type OsmWeekday,
} from "@openmapx/core";

export const WEEKDAY_LABEL_KEY: Record<OsmWeekday, string> = {
  Mo: "ohDayMo",
  Tu: "ohDayTu",
  We: "ohDayWe",
  Th: "ohDayTh",
  Fr: "ohDayFr",
  Sa: "ohDaySa",
  Su: "ohDaySu",
};

/** A month's short name in the reader's language; the saved value stays in OSM's own. */
export function monthLabel(month: OsmMonth, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(
    Date.UTC(2024, OSM_MONTHS.indexOf(month), 1),
  );
}

export const SOLAR_LABEL_KEY: Record<OsmSolarEvent, string> = {
  dawn: "ohSolarDawn",
  sunrise: "ohSolarSunrise",
  sunset: "ohSolarSunset",
  dusk: "ohSolarDusk",
};

export const VALID_NTH_VALUES: readonly OsmNthValue[] = [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5];

export function wholeNumber(min: number, max = Number.MAX_SAFE_INTEGER) {
  return (value: number) => Number.isInteger(value) && value >= min && value <= max;
}

/** Years the opening hours syntax can hold. */
export const isYear = wholeNumber(1901, 9999);

/** Minutes before or after a solar event the opening hours syntax can hold: a day at most. */
export const isSolarOffset = wholeNumber(-24 * 60, 24 * 60);

export function withPosition<T>(
  items: readonly T[],
  prefix: string,
): Array<{ item: T; position: number; slotKey: string }> {
  return items.map((item, position) => ({
    item,
    position,
    slotKey: `${prefix}-${position}`,
  }));
}

export function formatNthEntries(entries?: OsmNthEntry[]): string {
  if (!entries || entries.length === 0) return "";
  return entries.map((e) => (e.to !== undefined ? `${e.from}-${e.to}` : `${e.from}`)).join(",");
}

export function parseNthEntriesInput(raw: string): OsmNthEntry[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(",");
  const result: OsmNthEntry[] = [];
  for (const part of parts) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = /^([1-5])-([1-5])$/.exec(token);
    const fromRaw = rangeMatch?.[1];
    const toRaw = rangeMatch?.[2];
    if (fromRaw && toRaw) {
      const from = Number.parseInt(fromRaw, 10) as OsmNthValue;
      const to = Number.parseInt(toRaw, 10) as OsmNthValue;
      if (to >= from) {
        result.push({ from, to });
      }
      continue;
    }
    const singleMatch = /^(-?[1-5])$/.exec(token);
    const singleRaw = singleMatch?.[1];
    if (singleRaw) {
      const val = Number.parseInt(singleRaw, 10) as OsmNthValue;
      if (VALID_NTH_VALUES.includes(val)) {
        result.push({ from: val });
      }
    }
  }
  return result.length > 0 ? result : undefined;
}
