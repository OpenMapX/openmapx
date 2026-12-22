import Typography from "@mui/material/Typography";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { type PrivacyNoticeParagraph, resolvePrivacyNotices } from "./privacyNotice";

type Locale = "en" | "de";

const HOST_NOTES: Record<Locale, { switchedOff: string; shownIn: (language: string) => string }> = {
  en: {
    switchedOff:
      "This feature is currently switched off on this instance; data collected while it was on is kept as described below.",
    shownIn: (language) =>
      `This extension does not provide this notice in English; it is shown in ${language}.`,
  },
  de: {
    switchedOff:
      "Diese Funktion ist auf dieser Instanz derzeit ausgeschaltet; Daten, die erfasst wurden, während sie eingeschaltet war, werden wie unten beschrieben aufbewahrt.",
    shownIn: (language) =>
      `Diese Erweiterung stellt diesen Hinweis nicht auf Deutsch bereit; er wird auf ${language} angezeigt.`,
  },
};

function languageName(lang: string, locale: Locale): string {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(lang) ?? lang;
  } catch {
    return lang;
  }
}

function NoticeParagraph({ paragraph }: { paragraph: PrivacyNoticeParagraph }) {
  return (
    <Typography sx={{ mt: 1 }}>
      {typeof paragraph === "string" ? (
        paragraph
      ) : (
        <>
          <strong>{paragraph.label}</strong> {paragraph.text}
        </>
      )}
    </Typography>
  );
}

/**
 * The body of the privacy page's section on what installed extensions process.
 * If one metadata source is missing, keep the available notices and flag the gap.
 */
export function IntegrationPrivacyNotices({
  integrations,
  incomplete,
  locale,
  empty,
  unavailable,
}: {
  integrations: IntegrationMetadata[];
  incomplete: boolean;
  locale: Locale;
  empty: string;
  unavailable: string;
}) {
  const notices = resolvePrivacyNotices(integrations, locale);
  if (!incomplete && notices.length === 0) return <Typography>{empty}</Typography>;
  const notes = HOST_NOTES[locale];
  // The host notes sit under the integration's heading, in the page's language
  // even inside a notice shown in another one.
  return (
    <>
      {incomplete && <Typography role="alert">{unavailable}</Typography>}
      {notices.map(({ integrationId, notice, lang, enabled }) => (
        <div key={integrationId} lang={lang === locale ? undefined : lang}>
          <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
            {notice.title}
          </Typography>
          {!enabled && (
            <Typography lang={locale} sx={{ mt: 1 }}>
              {notes.switchedOff}
            </Typography>
          )}
          {lang !== locale && (
            <Typography lang={locale} sx={{ mt: 1 }}>
              {notes.shownIn(languageName(lang, locale))}
            </Typography>
          )}
          {notice.paragraphs.map((paragraph, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: paragraphs have no identity beyond their position
            <NoticeParagraph key={index} paragraph={paragraph} />
          ))}
        </div>
      ))}
    </>
  );
}

/** One retention list item per notice that states a retention period. */
export function IntegrationRetentionItems({
  integrations,
  locale,
}: {
  integrations: IntegrationMetadata[] | null;
  locale: Locale;
}) {
  if (integrations === null) return null;
  return resolvePrivacyNotices(integrations, locale).flatMap(({ integrationId, notice, lang }) =>
    notice.retention
      ? [
          <li key={integrationId} lang={lang === locale ? undefined : lang}>
            <Typography>
              <strong>{notice.title}</strong> &mdash; {notice.retention}
            </Typography>
          </li>,
        ]
      : [],
  );
}
