import { messages } from "./config";
import { createTranslatorOver } from "./createTranslatorOver";

/** ICU translations for server and background code, using the same catalogues as next-intl. */
export function createTranslator(locale?: string | null, namespace?: string) {
  return createTranslatorOver(messages, locale, namespace);
}
