import Typography from "@mui/material/Typography";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { type PrivacyNoticeParagraph, resolvePrivacyNotices } from "./privacyNotice";

type Locale = "en" | "de";

const HOST_NOTES: Record<Locale, { switchedOff: string; onlyIn: (language: string) => string }> = {
  en: {
    switchedOff:
      "This feature is currently switched off on this instance; data collected while it was on is kept as described below.",
    onlyIn: (language) => `This extension provides this notice only in ${language}.`,
  },
  de: {
    switchedOff:
      "Diese Funktion ist auf dieser Instanz derzeit ausgeschaltet; Daten, die erfasst wurden, während sie eingeschaltet war, werden wie unten beschrieben aufbewahrt.",
    onlyIn: (language) => `Diese Erweiterung stellt diesen Hinweis nur auf ${language} bereit.`,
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

/** The body of the privacy page's section on what installed extensions process. */
export function IntegrationPrivacyNotices({
  integrations,
  locale,
  empty,
}: {
  integrations: IntegrationMetadata[];
  locale: Locale;
  empty: string;
}) {
  const notices = resolvePrivacyNotices(integrations, locale);
  if (notices.length === 0) return <Typography>{empty}</Typography>;
  const notes = HOST_NOTES[locale];
  return notices.map(({ integrationId, notice, lang, enabled }) => (
    <div key={integrationId}>
      {!enabled && <Typography sx={{ mt: 3 }}>{notes.switchedOff}</Typography>}
      {lang !== locale && (
        <Typography sx={{ mt: enabled ? 3 : 1 }}>
          {notes.onlyIn(languageName(lang, locale))}
        </Typography>
      )}
      <div lang={lang === locale ? undefined : lang}>
        <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
          {notice.title}
        </Typography>
        {notice.paragraphs.map((paragraph, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: paragraphs have no identity beyond their position
          <NoticeParagraph key={index} paragraph={paragraph} />
        ))}
      </div>
    </div>
  ));
}

/** One retention list item per notice that states a retention period. */
export function IntegrationRetentionItems({
  integrations,
  locale,
}: {
  integrations: IntegrationMetadata[];
  locale: Locale;
}) {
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
