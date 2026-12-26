import type { MobileNavigationSession } from "@openmapx/core/navigation";
import type { AlightAlertCopy } from "./AlightAlertPolicy";

/**
 * The get-off notification's text.
 *
 * Composed by the session because the notification is scheduled with the operating
 * system and fires whether or not a page exists. The names of the stop and the
 * platform come with the trip, bounded and without control characters.
 */
const COPY: Record<MobileNavigationSession["locale"], AlightAlertCopy> = {
  en: {
    title: (stop) => `Get off at ${stop}`,
    body: (stop, platform) =>
      [
        `Your stop ${stop} is coming up.`,
        platform ? `Platform ${platform}.` : null,
        "Time estimate; check the stops on your service.",
      ]
        .filter(Boolean)
        .join(" "),
  },
  de: {
    title: (stop) => `Aussteigen: ${stop}`,
    body: (stop, platform) =>
      [
        `Gleich erreichst du ${stop}.`,
        platform ? `Gleis ${platform}.` : null,
        "Zeitschätzung; beachte die Haltestellen deiner Verbindung.",
      ]
        .filter(Boolean)
        .join(" "),
  },
};

export function alightAlertCopy(locale: MobileNavigationSession["locale"]): AlightAlertCopy {
  return COPY[locale];
}
