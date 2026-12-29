import type { ServiceAlert } from "./types/transit.js";

/** Whether an alert applies at some time between two instants: feeds list planned works for months ahead. */
export function appliesBetween(
  { activePeriods }: Pick<ServiceAlert, "activePeriods">,
  from: number,
  to: number,
): boolean {
  return (
    activePeriods.length === 0 ||
    activePeriods.some(
      ({ start, end }) => (!start || Date.parse(start) <= to) && (!end || Date.parse(end) > from),
    )
  );
}

/** Station boards show service alerts for the next 24 hours. */
export function inStopAlertWindow(alert: ServiceAlert, now: number): boolean {
  return appliesBetween(alert, now, now + 24 * 60 * 60_000);
}
