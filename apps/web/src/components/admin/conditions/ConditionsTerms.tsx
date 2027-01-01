import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import type { ConditionsFeedDetail } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { MetaRow } from "../shared/MetaRow";

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
/** Any value of the review as one line: a person decides on it, so nothing is dropped. */
export const plainValue = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value === undefined || value === null
      ? "—"
      : Array.isArray(value)
        ? value.map(plainValue).join(", ")
        : typeof value === "object"
          ? Object.entries(value)
              .map(([key, entry]) => `${key}: ${plainValue(entry)}`)
              .join(", ")
          : String(value);

function External({ href, children }: { href: string | undefined; children: ReactNode }) {
  const safe = href ? safeHref(href) : undefined;
  return safe ? (
    <Link
      variant="body2"
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      sx={{ overflowWrap: "anywhere" }}
    >
      {children}
    </Link>
  ) : (
    children
  );
}
function Lines({ values }: { values: readonly string[] }) {
  return (
    <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
      {values.map((value) => (
        <Typography key={value} component="li" variant="body2" sx={{ overflowWrap: "anywhere" }}>
          {value}
        </Typography>
      ))}
    </Box>
  );
}

/** The parts of a review this page words. Anything else is shown as the service names it. */
const WORDED = new Set([
  "source",
  "terms",
  "access",
  "destinations",
  "resources",
  "alsoRequests",
  "credentials",
  "parent",
]);
const WORDED_TERMS = new Set([
  "licence",
  "licenceUrl",
  "termsUrl",
  "revision",
  "notice",
  "permissions",
  "restricted",
  "keepsRawFiles",
  // The permissions state the same after the publisher's terms are read.
  "rights",
]);

/** The terms, servers and requests an approval covers. */
export function ConditionsTerms({
  description,
}: {
  description: NonNullable<ConditionsFeedDetail["description"]>;
}) {
  const t = useTranslations("adminConditions");
  const terms = object(description.terms);
  const access = object(description.access);
  const licence = text(terms.licence);
  const termsUrl = text(terms.termsUrl);
  const cell = object(access.sendsReaderArea).cellDegrees;
  const limits = object(access.requestLimits);
  const permissions = Object.entries(object(terms.permissions));
  const named = object(description.credentials).names;
  const inputs = (Array.isArray(named) ? (named as unknown[]) : []).map((entry) => ({
    name: text(object(entry).name) ?? plainValue(entry),
    addresses: object(entry).addresses,
  }));
  // A setting that holds addresses stands among the credentials and is none.
  const credentials = inputs.filter(({ addresses }) => addresses === undefined);
  const addresses = inputs.filter((input) => strings(input.addresses).length > 0);
  const resources = Object.entries(object(description.resources)).flatMap(([role, value]) => {
    const { method, from, use, ...rest } = object(value);
    const more = Object.entries(rest).filter(([, entry]) => entry !== undefined);
    return [
      ...strings(from).map((url) => `${plainValue(method)} ${url} (${role})`),
      ...more.map(([key, entry]) => `${role}, ${key}: ${plainValue(entry)}`),
    ];
  });
  const others = [
    ...Object.entries(description).filter(([key]) => !WORDED.has(key)),
    ...Object.entries(terms).filter(([key]) => !WORDED_TERMS.has(key)),
    ...Object.entries(access).filter(
      ([key]) => !["mode", "sendsReaderArea", "requestLimits"].includes(key),
    ),
  ];
  return (
    <Stack sx={{ gap: 0.75 }}>
      <MetaRow
        label={t("terms.licence")}
        value={licence && <External href={text(terms.licenceUrl)}>{licence}</External>}
      />
      <MetaRow
        label={t("terms.page")}
        value={termsUrl && <External href={termsUrl}>{termsUrl}</External>}
      />
      <MetaRow label={t("terms.notice")} value={text(terms.notice)} />
      <MetaRow
        label={t("terms.permissions")}
        value={permissions
          .map(([use, grant]) => t("terms.permission", { use, grant: plainValue(grant) }))
          .join(", ")}
      />
      <MetaRow
        label={t("terms.publicAccess")}
        value={t(terms.restricted === true ? "terms.withheld" : "terms.served")}
      />
      <MetaRow
        label={t("terms.access")}
        value={
          typeof cell === "number" ? t("terms.onDemand", { degrees: cell }) : t("terms.scheduled")
        }
      />
      <MetaRow
        label={t("terms.limits")}
        value={Object.entries(limits)
          .map(([limit, value]) => t("terms.limit", { limit, value: plainValue(value) }))
          .join(", ")}
      />
      <MetaRow
        label={t("terms.servers")}
        value={strings(description.destinations).join(", ") || undefined}
      />
      <MetaRow
        label={t("terms.requests")}
        value={
          resources.length || strings(description.alsoRequests).length ? (
            <Lines
              values={[
                ...resources,
                ...strings(description.alsoRequests).map((url) => `GET ${url}`),
              ]}
            />
          ) : undefined
        }
      />
      <MetaRow label={t("terms.credentials")} value={credentials.join(", ") || undefined} />
      <MetaRow
        label={t("terms.addresses")}
        value={addresses
          .map((input) => `${input.name}: ${strings(input.addresses).join(", ")}`)
          .join("; ")}
      />
      <MetaRow
        label={t("terms.parent")}
        value={description.parent ? plainValue(description.parent) : undefined}
      />
      {others.map(([key, value]) => (
        <MetaRow key={key} label={key} value={plainValue(value)} />
      ))}
    </Stack>
  );
}

/** What is different since the last approval, old value first. */
export function ConditionsTermChanges({
  changes,
}: {
  changes: NonNullable<ConditionsFeedDetail["changes"]>;
}) {
  const t = useTranslations("adminConditions");
  if (changes.length === 0) return null;
  return (
    <Alert severity="warning">
      <AlertTitle>{t("terms.changed")}</AlertTitle>
      <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
        {changes.map(({ field, was, now }) => (
          <Typography key={field} component="li" variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {t("terms.change", { field, was: plainValue(was), now: plainValue(now) })}
          </Typography>
        ))}
      </Box>
    </Alert>
  );
}
