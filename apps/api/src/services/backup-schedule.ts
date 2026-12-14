import { isoWeekStart } from "@openmapx/core/services/backup-schedule";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** The ISO week holding `date` as `YYYY-Www`, such as `2026-W49`; the year is that of the week's Thursday. */
export function isoWeekKey(date: Date): string {
  const start = isoWeekStart(date);
  const year = new Date(start.getTime() + 3 * DAY_MS).getUTCFullYear();
  const firstWeek = isoWeekStart(new Date(Date.UTC(year, 0, 4)));
  const week = Math.round((start.getTime() - firstWeek.getTime()) / WEEK_MS) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** The start of the ISO week `weeks` weeks before (negative) or after the week holding `date`. */
export function isoWeekStartOffset(date: Date, weeks: number): Date {
  return new Date(isoWeekStart(date).getTime() + weeks * WEEK_MS);
}
