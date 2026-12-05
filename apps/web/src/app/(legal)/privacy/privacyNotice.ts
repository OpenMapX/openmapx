import type { IntegrationMetadata } from "@openmapx/core/api-contracts";

/** A plain paragraph, or one that opens with a label the page shows in bold. */
export type PrivacyNoticeParagraph = string | { label: string; text: string };

/** The `privacyNotice` value of an integration's `strings/<locale>.json`. */
export interface PrivacyNotice {
  title: string;
  paragraphs: PrivacyNoticeParagraph[];
  retention?: string;
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

function isParagraph(value: unknown): value is PrivacyNoticeParagraph {
  if (isText(value)) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { label, text, ...rest } = value as Record<string, unknown>;
  return isText(label) && isText(text) && Object.keys(rest).length === 0;
}

/**
 * Strings are free-form JSON, so a notice counts only when it has the
 * documented shape; anything else is refused rather than rendered half-formed
 * on a legal page.
 */
export function parsePrivacyNotice(value: unknown): PrivacyNotice | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { title, paragraphs, retention } = value as Record<string, unknown>;
  if (!isText(title)) return null;
  if (!Array.isArray(paragraphs) || paragraphs.length === 0 || !paragraphs.every(isParagraph))
    return null;
  if (retention !== undefined && !isText(retention)) return null;
  return { title, paragraphs, ...(retention ? { retention } : {}) };
}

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
