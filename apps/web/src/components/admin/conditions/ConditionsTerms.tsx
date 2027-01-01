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
import { useReadable } from "./useReadable";

type Json = Record<string, unknown>;
/** A part of the review by its path, as `terms.licence`. One this page does not know keeps that. */
const fieldName = (t: ReturnType<typeof useTranslations<"adminConditions">>, field: string) =>
  t("terms.field", { field: field.replaceAll(".", "_"), path: field });
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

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
  "rights",
]);
/** The grants among these are the permissions once more. The rest is what the publisher asks for. */
const DUTIES = ["attributionRequired", "changeNotice", "shareAlike"] as const;
const GRANTS = new Set([
  "display",
  "redistribution",
  "derivedRedistribution",
  "commercialUse",
  "retention",
]);
const WORLD = [-180, -90, 180, 90];

/** The terms, servers and requests an approval covers. */
export function ConditionsTerms({
  description,
}: {
  description: NonNullable<ConditionsFeedDetail["description"]>;
}) {
  const t = useTranslations("adminConditions");
  const readable = useReadable();
  const source = object(description.source);
  const terms = object(description.terms);
  const rights = object(terms.rights);
  const access = object(description.access);
  const credentials = object(description.credentials);
  const licence = text(terms.licence);
  const termsUrl = text(terms.termsUrl);
  const { cellDegrees: cell, within, ...readerArea } = object(access.sendsReaderArea);
  const [west, south, east, north] = Array.isArray(within) ? within.map(readable) : [];
  const limits = object(access.requestLimits);
  const permissions = Object.entries(object(terms.permissions));
  const { names, auth, accountChanges, ...moreOfCredentials } = credentials;
  const inputs = (Array.isArray(names) ? (names as unknown[]) : []).map((entry) => {
    const { name, optional, addresses, ...more } = object(entry);
    return { name: text(name) ?? readable(entry), optional: optional === true, addresses, more };
  });
  const { kind, ...sentWith } = object(auth);
  const resources = Object.entries(object(description.resources)).flatMap(([role, value]) => {
    const { method, from, use, ...rest } = object(value);
    const name = text(use) ?? "—";
    const where = { role, use: t("terms.use", { use: name.replaceAll(" ", "_"), name }) };
    return [
      ...strings(from).map((url) =>
        t("terms.resource", { ...where, request: `${readable(method)} ${url}` }),
      ),
      ...Object.entries(rest).map(
        ([key, entry]) => `${role}, ${t("terms.part", { part: key })}: ${readable(entry)}`,
      ),
    ];
  });
  const others = [
    ...Object.entries(description).filter(([key]) => !WORDED.has(key)),
    ...Object.entries(source).filter(
      ([key]) => !["domain", "operator", "product", "format"].includes(key),
    ),
    ...Object.entries(terms).filter(([key]) => !WORDED_TERMS.has(key)),
    ...Object.entries(rights).filter(
      ([key]) => !GRANTS.has(key) && !DUTIES.some((duty) => duty === key),
    ),
    ...Object.entries(access).filter(
      ([key]) => !["mode", "sendsReaderArea", "requestLimits"].includes(key),
    ),
    ...Object.entries(readerArea),
    ...Object.entries(moreOfCredentials),
    ...inputs.flatMap(({ name, more }) =>
      Object.keys(more).length ? [[name, more] as const] : [],
    ),
  ];
  return (
    <Stack sx={{ gap: 0.75 }}>
      <MetaRow
        label={t("terms.source")}
        value={[source.operator, source.product, source.format]
          .flatMap((value) => text(value) ?? [])
          .join(", ")}
      />
      <MetaRow
        label={t("terms.licence")}
        value={licence && <External href={text(terms.licenceUrl)}>{licence}</External>}
      />
      <MetaRow
        label={t("terms.page")}
        value={termsUrl && <External href={termsUrl}>{termsUrl}</External>}
      />
      <MetaRow
        label={t("terms.revision")}
        value={terms.revision === undefined ? undefined : readable(terms.revision)}
      />
      <MetaRow label={t("terms.notice")} value={text(terms.notice)} />
      <MetaRow
        label={t("terms.permissions")}
        value={permissions
          .map(([use, grant]) => t("terms.permission", { use, grant: readable(grant) }))
          .join(", ")}
      />
      <MetaRow
        label={t("terms.duties")}
        value={
          Object.keys(rights).length > 0
            ? DUTIES.filter((duty) => rights[duty] !== false && rights[duty] !== undefined)
                .map((duty) => t("terms.duty", { duty }))
                .join(", ") || t("terms.noDuties")
            : t("unknown")
        }
      />
      <MetaRow
        label={t("terms.publicAccess")}
        value={t(terms.restricted === true ? "terms.withheld" : "terms.served")}
      />
      <MetaRow
        label={t("terms.rawFiles")}
        value={
          terms.keepsRawFiles === undefined
            ? undefined
            : t("terms.rawFilesKept", { kept: String(terms.keepsRawFiles) })
        }
      />
      <MetaRow
        label={t("terms.access")}
        value={
          typeof cell === "number"
            ? t("terms.onDemand", { degrees: cell })
            : t("terms.mode", { mode: text(access.mode) ?? "" })
        }
      />
      <MetaRow
        label={t("terms.readerArea")}
        value={
          Array.isArray(within)
            ? within.length === 4 && within.every((side, index) => side === WORLD[index])
              ? t("terms.anywhere")
              : t("area", {
                  west: west ?? "—",
                  south: south ?? "—",
                  east: east ?? "—",
                  north: north ?? "—",
                })
            : undefined
        }
      />
      <MetaRow
        label={t("terms.limits")}
        value={Object.entries(limits)
          .map(([limit, value]) => t("terms.limit", { limit, value: readable(value) }))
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
      <MetaRow
        label={t("terms.credentials")}
        value={inputs
          // A setting that holds addresses stands among the credentials and is none.
          .filter(({ addresses }) => addresses === undefined)
          .map(({ name, optional }) => (optional ? t("terms.optional", { name }) : name))
          .join(", ")}
      />
      <MetaRow
        label={t("terms.auth")}
        value={
          auth === undefined
            ? undefined
            : t("terms.authKind", { kind: text(kind) ?? "" }) +
              (Object.keys(sentWith).length > 0 ? ` (${readable(sentWith)})` : "")
        }
      />
      <MetaRow
        label={t("terms.accounts")}
        value={
          accountChanges === undefined
            ? undefined
            : Object.entries(object(accountChanges))
                .map(([account, count]) =>
                  t("terms.accountChanged", { account, count: Number(count) }),
                )
                .join(", ")
        }
      />
      <MetaRow
        label={t("terms.addresses")}
        value={inputs
          .filter(({ addresses }) => strings(addresses).length > 0)
          .map(({ name, addresses }) => `${name}: ${strings(addresses).join(", ")}`)
          .join("; ")}
      />
      <MetaRow
        label={t("terms.parent")}
        value={description.parent ? readable(description.parent) : undefined}
      />
      {others.map(([key, value]) => (
        <MetaRow key={key} label={fieldName(t, key)} value={readable(value)} />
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
  const readable = useReadable();
  if (changes.length === 0) return null;
  return (
    <Alert severity="warning">
      <AlertTitle>{t("terms.changed")}</AlertTitle>
      <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
        {changes.map(({ field, was, now }) => (
          <Typography key={field} component="li" variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {t("terms.change", {
              field: fieldName(t, field),
              was: readable(was),
              now: readable(now),
            })}
          </Typography>
        ))}
      </Box>
    </Alert>
  );
}
