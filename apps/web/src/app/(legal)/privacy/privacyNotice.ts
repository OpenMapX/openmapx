import type { IntegrationMetadata } from "@openmapx/core/api-contracts";

import { type PrivacyNotice, parsePrivacyNotice } from "@openmapx/core/legal";

export {
  type PrivacyNotice,
  type PrivacyNoticeParagraph,
  parsePrivacyNotice,
} from "@openmapx/core/legal";

export interface ResolvedPrivacyNotice {
  integrationId: string;
  notice: PrivacyNotice;
  /** The locale the notice is written in; differs from the page's on a fallback. */
  lang: string;
  enabled: boolean;
}

/**
 * The notice of every installed integration that ships one, in the given
 * order. A disabled integration keeps its notice because the data it collected
 * outlives the switch. The page locale wins, then English, then any locale, so
 * a reader is never told that no processing happens while an extension
 * describes it only in another language.
 */
export function resolvePrivacyNotices(
  integrations: IntegrationMetadata[],
  locale: string,
): ResolvedPrivacyNotice[] {
  return integrations.flatMap((integration) => {
    const strings = integration.strings ?? {};
    const candidates = [locale, "en", ...Object.keys(strings)];
    for (const lang of candidates) {
      const notice = parsePrivacyNotice(strings[lang]?.privacyNotice);
      if (notice)
        return [{ integrationId: integration.id, notice, lang, enabled: integration.enabled }];
    }
    return [];
  });
}
