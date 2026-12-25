import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import type { Disclosure, IntegrationMetadata } from "@openmapx/core/api-contracts";
import { sectionSlug } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import { safeHref } from "@openmapx/core/utils/format";
import type { ReactNode } from "react";
import { emailCountryName, emailTransferNote } from "../emailDisclosure";
import { generatePrivacySectionsFromManifests } from "../generateLegalSections";

type Locale = "en" | "de";
export interface PolicyProps {
  integrations?: IntegrationMetadata[] | null;
  disclosures?: Disclosure[];
  legal: PublicLegalConfig;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Box
      component="section"
      id={sectionSlug(title)}
      sx={{
        mb: 4,
        scrollMarginTop: 16,
        "& p": { mt: 1, mb: 0 },
        "& li": { mb: 1 },
        "& ul": { pl: 3 },
        overflowWrap: "anywhere",
      }}
    >
      <Typography variant="h6" component="h2" sx={{ fontWeight: 600, mb: 1 }}>
        {title}
      </Typography>
      {children}
    </Box>
  );
}

export function Contact({ legal, locale }: { legal: PublicLegalConfig; locale: Locale }) {
  const { name, street, postalCode, city, country, dataRequestEmail, email, dpoContact } = legal;
  const de = locale === "de";
  return (
    <>
      <p>
        {[name, street, [postalCode, city].filter(Boolean).join(" "), country]
          .filter(Boolean)
          .join(", ")}
      </p>
      {email && (
        <p>
          <Link href={`mailto:${email}`}>{email}</Link>
        </p>
      )}
      {dataRequestEmail && (
        <p>
          {de ? "Datenschutzanfragen an" : "Privacy requests to"}{" "}
          <Link href={`mailto:${dataRequestEmail}`}>{dataRequestEmail}</Link>
        </p>
      )}
      {dpoContact && (
        <p>
          {de
            ? "Kontakt zur Datenschutzbeauftragten oder zum Datenschutzbeauftragten"
            : "Data protection officer"}{" "}
          — {dpoContact}
        </p>
      )}
      {(!name || !street || !city || !country || !dataRequestEmail) && (
        <p role="alert">
          {de
            ? "Die Kontaktdaten des Betreibers sind unvollständig."
            : "The operator’s contact details are incomplete."}
        </p>
      )}
    </>
  );
}

export function withDisabledNotices({
  legal,
  integrations = [],
}: PolicyProps): IntegrationMetadata[] {
  const active = new Set(integrations?.map((i) => i.id));
  const disabled = legal.runtime?.disabledNotices.filter((i) => !active.has(i.id)) ?? [];
  return [
    ...(integrations ?? []),
    ...disabled.map(({ id, strings }) => ({
      id,
      name: id,
      strings,
      enabled: false,
      isBuiltIn: false,
      domains: [],
    })),
  ];
}

function Provider({
  name,
  url,
  country,
  locale,
}: {
  name: string;
  url?: string;
  country: string;
  locale: Locale;
}) {
  return (
    <>
      {safeHref(url) ? (
        <Link href={safeHref(url)} rel="noreferrer">
          {name}
        </Link>
      ) : (
        name
      )}
      {country && ` (${emailCountryName(country, locale)})`}
    </>
  );
}

export function MailProvider({
  disclosures = [],
  locale,
}: {
  disclosures?: Disclosure[];
  locale: Locale;
}) {
  const mail = disclosures.find((d) => d.type === "email");
  if (!mail?.vendorName)
    return (
      <p>
        {locale === "de"
          ? "Der Versanddienst ist hier nicht näher angegeben."
          : "Details of the mail service are unavailable."}
      </p>
    );
  return (
    <p>
      <Provider
        name={mail.vendorName}
        country={mail.countryCode}
        url={mail.privacyUrl}
        locale={locale}
      />{" "}
      {emailTransferNote(mail.transfer, locale)}
    </p>
  );
}

/** Join only the effective recipient IDs. The full catalog still feeds terms and attribution. */
export function Recipients({
  legal,
  integrations = [],
  disclosures = [],
  locale,
}: PolicyProps & { locale: Locale }) {
  const de = locale === "de";
  const { runtime, privacySources } = legal;
  const ids = new Map(runtime?.recipients.map(({ id, sources }) => [id, new Set(sources)]));
  const selected = (integrations ?? []).map((i) => ({
    ...i,
    dataSources: i.dataSources?.filter((s) => ids.get(i.id)?.has(s.sourceId)),
  }));
  const sections = generatePrivacySectionsFromManifests(selected, locale);
  const remoteIds = runtime?.remoteQueryIntegrations ?? [];
  const remotes = remoteIds.map((id) => selected.find((i) => i.id === id && i.enabled));
  const incomplete =
    !runtime?.policyReady ||
    !integrations ||
    remotes.some((i) => !i) ||
    runtime.recipients.some(
      ({ id, sources }) =>
        !selected.some((i) => i.enabled && i.id === id && i.dataSources?.length === sources.length),
    );
  const cloud = disclosures.filter((d) => d.type === "ai-search").filter((d) => d.cloudAvailable);
  const processors = [
    ...new Map(cloud.flatMap((d) => d.cloudProcessors).map((p) => [JSON.stringify(p), p])).values(),
  ];
  const details = legal.privacyDetails?.[locale]?.trim();
  const engines = runtime?.controlledEngines?.join(", ");
  return (
    <>
      {incomplete && (
        <p role="alert">
          {de
            ? "Die Liste der Empfänger ist unvollständig. Bitte laden Sie die Seite neu oder fragen Sie uns."
            : "The recipient list is incomplete. Reload the page or contact us for details."}
        </p>
      )}
      {runtime?.openFreeMap && (
        <p>
          <Provider
            name="OpenFreeMap"
            country="HU"
            url="https://openfreemap.org/privacy/"
            locale={locale}
          />{" "}
          —{" "}
          {de
            ? "Ihr Gerät lädt Kartenkacheln und Schriftzeichen direkt. IP-Adresse und Kachelkoordinaten können den betrachteten Bereich erkennen lassen."
            : "Your device requests tiles and glyphs directly. The provider sees your IP address and the map area in tile coordinates."}
        </p>
      )}
      {runtime?.mapTiler && (
        <p>
          <Provider
            name="MapTiler Cloud"
            country="CH"
            url="https://www.maptiler.com/privacy-policy/"
            locale={locale}
          />{" "}
          —{" "}
          {de
            ? "Unser Server sendet die Kachelkoordinaten für Satellitenbilder."
            : "Our server sends tile coordinates for satellite imagery."}
        </p>
      )}
      {runtime?.separateLocalAi && (
        <p>
          <strong>{de ? "Lokale KI-Suche" : "Local AI search"}.</strong>{" "}
          {de
            ? "Auch ohne Cloud-Suche kann ein separat eingerichteter KI-Server im privaten Netz den vollständigen Suchtext und die Kartenmitte mit bis zu fünf Nachkommastellen erhalten. Sie können die KI-Suche in den Einstellungen ausschalten."
            : "Even with cloud search off, a separately configured AI server on the private network can receive your full search text and map coordinates with up to five decimal places. You can turn off AI search in Settings."}
        </p>
      )}
      {cloud.length > 0 && (
        <>
          <p>
            <strong>{de ? "KI-Suche in der Cloud" : "Cloud AI search"}.</strong>{" "}
            {de
              ? "Mit Ihrer Einwilligung (Art. 6 Abs. 1 lit. a DSGVO) erhalten die folgenden Dienste Ihren Suchtext und die Koordinaten der Kartenmitte, gerundet auf höchstens zwei Nachkommastellen. Der Suchtext kann genaue Adressen enthalten. Widerrufen Sie die Einwilligung unter Einstellungen → Suche → KI-Suche in der Cloud. Die lokale Suche bleibt verfügbar."
              : "With your consent (Art. 6(1)(a) GDPR), the following services may receive your full search text and the map centre rounded to at most two decimal places. Search text can include exact addresses. Withdraw consent in Settings → Search → Cloud AI search. Local search remains available."}
          </p>
          <ul>
            {processors.map((p) => (
              <li key={JSON.stringify(p)}>
                <Provider
                  name={p.name}
                  country={p.countryCode}
                  url={p.privacyUrl}
                  locale={locale}
                />
              </li>
            ))}
          </ul>
        </>
      )}
      {sections.map((s) => (
        <Box
          key={s.key}
          component="details"
          sx={{ my: 1.5, "& summary": { cursor: "pointer", fontWeight: 600 } }}
        >
          <summary>
            {de ? s.labelDe : s.labelEn} —{" "}
            {[...new Set(s.rows.map((row) => row.service))].join(", ")}
          </summary>
          <ul>
            {s.rows.map((row, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: one provider can serve several operations
              <li key={index}>
                <Provider
                  name={row.service}
                  country={row.country}
                  url={row.privacy}
                  locale={locale}
                />{" "}
                {row.endUserExposure && `(${row.endUserExposure})`}
                {row.purpose && (
                  <>
                    <br />
                    {row.purpose}
                  </>
                )}
                <br />
                <strong>{de ? "Übermittelte Daten" : "Data sent"}</strong> —{" "}
                {row.dataSent ||
                  (de ? "Angaben zur Übermittlung fehlen." : "Transfer details unavailable.")}
              </li>
            ))}
          </ul>
        </Box>
      ))}
      {remotes.length > 0 && (
        <p>
          <strong>{de ? "Server von Erweiterungen" : "Extension servers"}</strong> —{" "}
          {remotes.map((i, index) => i?.name || remoteIds[index]).join(", ")}.{" "}
          {de
            ? "Je nach Anfrage können diese Dienste Kartenausschnitte, Filter, Zeiten oder Datensatzkennungen erhalten."
            : "Depending on your request, these services can receive map areas, filters, times or record IDs."}
        </p>
      )}
      {engines && (
        <p>
          <strong>{de ? "Separat eingerichtete Server" : "Separately configured servers"}</strong> —{" "}
          {engines}.{" "}
          {de
            ? "Diese Server unter der Kontrolle des Betreibers können je nach Funktion Suchbegriffe, Koordinaten und Reisedaten erhalten. Das gilt auch bei der Einstellung „Nur lokale Anfragen“."
            : "These operator-controlled servers can receive search terms, coordinates or trip details depending on the feature, even with Local queries only enabled."}
        </p>
      )}
      {privacySources.length > 0 && (
        <>
          <p>
            {de
              ? "Weitere vom Betreiber gemeldete Stellen mit Standort und Aufbewahrung"
              : "Additional sources declared by the operator, with location and retention"}
          </p>
          <ul>
            {privacySources.map((source) => (
              <li key={source.sourceId}>
                {source.sourceId} ({source.relationship}) — {source.location}, {source.retention}
              </li>
            ))}
          </ul>
        </>
      )}
      <p>
        <strong>
          {de
            ? "Infrastruktur und Drittlandtransfers"
            : "Infrastructure and international transfers"}
        </strong>
      </p>
      <p role={details ? undefined : "alert"} style={{ whiteSpace: "pre-line" }}>
        {details ||
          (de
            ? "Der Betreiber hat keine ergänzenden Angaben zum Betrieb separater Server, zu Infrastrukturprotokollen, Drittländern und Garantien veröffentlicht. Bitte wenden Sie sich an den Datenschutzkontakt."
            : "The operator has not published details of any separate servers, infrastructure logs, international transfers and safeguards. Please contact the privacy address above.")}
      </p>
      <p>
        {de
          ? "Ein Anbietersitz sagt allein nichts über alle Verarbeitungsorte aus. Eine Kopie der Garantien für Übermittlungen außerhalb des EWR erhalten Sie über den Datenschutzkontakt."
          : "A provider’s home country does not establish all processing locations. Contact us for a copy of the safeguards for transfers outside the EEA."}
      </p>
    </>
  );
}
