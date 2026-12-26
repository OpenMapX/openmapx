/**
 * What navigation says, for browser bundles: the same output as
 * `./navigationCues` and `./translator`, read from a small generated catalogue
 * instead of every full message catalogue. Works offline and synchronously.
 */

import { createTranslatorOver } from "./createTranslatorOver";
import cueMessages from "./generated/navigation-cue-messages.json";
import { createNavigationCueFormatter } from "./navigationCueFormatter";

export {
  NavigationCueError,
  type NavigationCueIntent,
  type NavigationCueReference,
  type NavigationLandmarkCategory,
} from "./navigationCueFormatter";
export { startsWithReferenceStarter } from "./navigationReferenceStarters";

export const { formatNavigationCue } = createNavigationCueFormatter(cueMessages);

const TRIP_MESSAGES = {
  en: { navigation: cueMessages.en },
  de: { navigation: cueMessages.de },
};

/** Knows only the `navigation` messages of `NAVIGATION_CUE_KEYS` and `TRIP_MESSAGE_KEYS`. */
export function createTranslator(locale?: string | null, namespace?: string) {
  return createTranslatorOver(TRIP_MESSAGES, locale, namespace);
}
