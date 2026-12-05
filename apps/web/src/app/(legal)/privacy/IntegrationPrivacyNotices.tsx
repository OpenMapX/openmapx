import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { sectionSlug } from "@openmapx/core/legal";

type Locale = "en" | "de";

interface IntegrationPrivacyNotice {
  integrationId: string;
  title: string;
  paragraphs: string[];
  retention?: string;
}

/**
 * Strings are free-form JSON served by the API, so a notice is shown only when
 * it has the documented shape; anything else is left out rather than rendered
 * half-formed on a legal page.
 */
function readNotice(value: unknown): Omit<IntegrationPrivacyNotice, "integrationId"> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { title, paragraphs, retention } = value as Record<string, unknown>;
  if (typeof title !== "string" || title.trim() === "") return null;
  if (!Array.isArray(paragraphs) || !paragraphs.every((p) => typeof p === "string")) return null;
  if (retention !== undefined && typeof retention !== "string") return null;
  return { title, paragraphs, ...(retention ? { retention } : {}) };
}

/** The privacy notices enabled integrations ship for `locale`, in the order given. */
function integrationPrivacyNotices(
  integrations: IntegrationMetadata[],
  locale: Locale,
): IntegrationPrivacyNotice[] {
  return integrations.flatMap((integration) => {
    if (!integration.enabled) return [];
    const notice = readNotice(integration.strings?.[locale]?.privacyNotice);
    return notice ? [{ integrationId: integration.id, ...notice }] : [];
  });
}

/**
 * A short opening sentence ending in a full stop and a space is a label. The
 * length limit and the plain space keep an ordinary first sentence, or an
 * abbreviation such as "Art." followed by a non-breaking space, from being
 * taken for one.
 */
const LABEL = /^([^.]{1,79}\.) (\S[\s\S]*)$/;

function NoticeParagraph({ text }: { text: string }) {
  const match = LABEL.exec(text);
  return (
    <Typography sx={{ mt: 1 }}>
      {match ? (
        <>
          <strong>{match[1]}</strong> {match[2]}
        </>
      ) : (
        text
      )}
    </Typography>
  );
}

export function IntegrationPrivacyNotices({
  title,
  integrations,
  locale,
  empty,
}: {
  title: string;
  integrations: IntegrationMetadata[];
  locale: Locale;
  empty: string;
}) {
  const notices = integrationPrivacyNotices(integrations, locale);
  return (
    <Box id={sectionSlug(title)} sx={{ mb: 4, scrollMarginTop: 16 }}>
      <Typography variant="h6" component="h2" sx={{ fontWeight: 600, mb: 1 }}>
        {title}
      </Typography>
      {notices.length === 0 ? (
        <Typography>{empty}</Typography>
      ) : (
        notices.map((notice) => (
          <div key={notice.integrationId}>
            <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600, mt: 3, mb: 1 }}>
              {notice.title}
            </Typography>
            {notice.paragraphs.map((paragraph) => (
              <NoticeParagraph key={paragraph} text={paragraph} />
            ))}
          </div>
        ))
      )}
    </Box>
  );
}

/** One retention list item per notice that states a retention period. */
export function IntegrationRetentionItems({
  integrations,
  locale,
}: {
  integrations: IntegrationMetadata[];
  locale: Locale;
}) {
  return integrationPrivacyNotices(integrations, locale)
    .filter((notice) => notice.retention)
    .map((notice) => (
      <li key={notice.integrationId}>
        <Typography>
          <strong>{notice.title}</strong> &mdash; {notice.retention}
        </Typography>
      </li>
    ));
}
