import { isOpenAtSlot } from "../opening-hours/openingHoursClient";
import type { OpeningHoursFilter } from "../stores/openingHoursStore";
import type { CategoryPlace } from "../types/category";

/**
 * Filters category search results by the active opening-hours filter.
 *
 * Operates purely on the server-precomputed `openingHoursInfo` field — no
 * `opening_hours` library import — so it is safe to call from the browser.
 */
export function applyHoursFilter(
  results: CategoryPlace[],
  filter: OpeningHoursFilter,
  openAtDay: number | null,
  openAtHour: number | null,
): CategoryPlace[] {
  if (filter === "any") return results;
  if (filter === "open_24h") {
    return results.filter((p) => p.openingHoursInfo?.isAlwaysOpen === true);
  }
  if (filter === "open_now") {
    return results.filter((p) => {
      // Unknown schedules also carry isOpen: false. Only a confirmed
      // closure should hide the row. The list labels uncertainty separately.
      const status = p.openingHoursInfo?.status;
      return status?.isUnknown || (status?.isOpen ?? p.isOpen) !== false;
    });
  }
  if (filter === "open_at") {
    if (openAtDay === null && openAtHour === null) return results;
    return results.filter((p) => isOpenAtSlot(p.openingHoursInfo, openAtDay, openAtHour));
  }
  return results;
}
