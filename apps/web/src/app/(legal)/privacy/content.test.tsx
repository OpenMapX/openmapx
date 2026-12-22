// @vitest-environment jsdom

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { sectionSlug } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import {
  CACHE_STORAGE_NAMES,
  EXTENSION_STORAGE_PREFIX,
  STORAGE_KEYS,
} from "@openmapx/core/storage-keys";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import PrivacyContentDe from "./content.de";
import PrivacyContentEn from "./content.en";

const emptyRuntime = {
  policyReady: true,
  recipients: [],
  disabledNotices: [],
  openFreeMap: false,
  mapTiler: false,
};

const legal: PublicLegalConfig = {
  runtime: emptyRuntime,
  name: "Example Maps GmbH",
  street: "Map Street 1",
  postalCode: "10115",
  city: "Berlin",
  country: "Germany",
  email: "legal@example.test",
  phone: "",
  hostingProvider: "",
  hostingLocations: "",
  supervisoryAuthority: "",
  supervisoryAuthorityUrl: "",
  serverLogRetentionDays: 30,
  dataRequestEmail: "requests@example.test",
  dsarCaseRetentionDays: 1095,
  deploymentJurisdiction: "DE-BE",
  privacySources: [],
  backupRetentionDays: 14,
  auditLogRetentionDays: 730,
  backupTarget: null,
};

function integration(id: string): IntegrationMetadata {
  return { id, name: id, enabled: true, isBuiltIn: false, domains: [] };
}

function withNotice(id: string): IntegrationMetadata {
  return {
    ...integration(id),
    strings: {
      en: {
        privacyNotice: {
          title: "Demo reports",
          paragraphs: [{ label: "What is sent.", text: "A location." }, "Art. 6 applies."],
          retention: "kept for 12 months",
        },
      },
    },
  };
}

function backupStatement(container: HTMLElement, heading: string): string {
  const item = [...container.querySelectorAll("li")].find((element) =>
    element.querySelector("strong")?.textContent?.startsWith(heading),
  );
  return item?.textContent ?? "";
}

describe("privacy page", () => {
  it.each([PrivacyContentEn, PrivacyContentDe])(
    "renders the operator's facts and only live recipients, preserving disabled notices",
    (Content) => {
      const dataSources = ["active", "credit"].map((sourceId) => ({
        sourceId,
        name: `${sourceId} supplier`,
        url: "https://example.test",
        providerCountry: "DE",
        providerPrivacyUrl: "https://example.test/privacy",
        licensing: {
          version: 1,
          bindings: [
            { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC0-1.0" } },
          ],
        } as const,
      }));
      const { container } = render(
        <Content
          legal={{
            ...legal,
            dsarCaseRetentionDays: 421,
            dpoContact: "dpo@example.test",
            privacyDetails: { en: "Transit in Canada", de: "Transit in Kanada" },
            runtime: {
              policyReady: true,
              recipients: [{ id: "demo", sources: ["active"] }],
              openFreeMap: false,
              mapTiler: true,
              disabledNotices: [
                {
                  id: "old",
                  strings: {
                    en: {
                      privacyNotice: {
                        title: "Old survey",
                        paragraphs: ["Earlier reports"],
                        retention: "90 days",
                      },
                    },
                  },
                },
              ],
            },
          }}
          integrations={[{ ...integration("demo"), dataSources }]}
        />,
      );
      expect(container.textContent).toContain("active supplier");
      expect(container.textContent).not.toContain("credit supplier");
      expect(container.textContent).toContain("MapTiler");
      expect(container.textContent).not.toContain("OpenFreeMap");
      expect(container.textContent).toContain("Old survey");
      expect(container.textContent).toContain("90 days");
      expect(container.textContent).toContain("421");
      expect(container.textContent).toContain("dpo@example.test");
      expect(container.textContent).toContain(
        Content === PrivacyContentDe ? "Transit in Kanada" : "Transit in Canada",
      );
    },
  );
  it("shows a cloud offer even before an individual grant, without implying an EEA-only guarantee", () => {
    const { container } = render(
      <PrivacyContentEn
        legal={{ ...legal, runtime: undefined }}
        disclosures={[
          {
            type: "ai-search",
            integrationId: "search-nlp",
            aiActive: true,
            localActive: true,
            cloudAvailable: true,
            cloudActive: false,
            cloudConsentRequired: true,
            cloudProviderLabels: ["Model"],
            cloudProcessors: [
              {
                id: "a",
                name: "Provider A",
                countryCode: "DE",
                privacyUrl: "https://a.example.test",
              },
              {
                id: "a",
                name: "Provider B",
                countryCode: "AT",
                privacyUrl: "https://b.example.test",
              },
            ],
          },
          {
            type: "email",
            provider: "smtp",
            vendorName: "Post",
            countryCode: "DE",
            transfer: "eea",
            privacyUrl: "javascript:untrusted",
          },
        ]}
      />,
    );
    expect(container.textContent).toContain("Provider A");
    expect(container.textContent).toContain("Provider B");
    expect(container.textContent).toContain("at most two decimal places");
    expect(container.textContent).toContain("Post");
    expect(container.textContent).not.toContain("no transfer to a third country");
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.textContent).toContain("The recipient list is incomplete.");
  });
  it("reports failed policy reads instead of treating them as proof that no service receives requests", () => {
    const { container } = render(
      <PrivacyContentEn
        legal={{
          ...legal,
          runtime: {
            policyReady: false,
            recipients: [],
            disabledNotices: [],
            openFreeMap: false,
            mapTiler: false,
          },
        }}
      />,
    );
    expect(container.textContent).toContain("The recipient list is incomplete.");
    expect(container.textContent).not.toContain("OpenFreeMap");
  });
  it("states the configured retention, recovery-only use, journal replay and the contact", () => {
    const { container } = render(<PrivacyContentEn legal={legal} />);
    const statement = backupStatement(container, "Backups");
    expect(statement).toContain("up to 14 days");
    expect(statement).toContain("only to recover from failure");
    expect(statement).toContain("may remain in backups until they expire");
    expect(statement).toContain("erasure journal");
    expect(statement).toContain("requests@example.test");
  });

  it("states the periods the API's retention enforces in both languages", () => {
    const en = render(<PrivacyContentEn legal={legal} />).container;
    expect(backupStatement(en, "Sessions, sign-in confirmations")).toContain(
      "deleted 30 days after they expire",
    );
    expect(backupStatement(en, "Share links")).toContain("deleted 30 days after it expires");
    expect(backupStatement(en, "Receipts of administrative changes")).toContain(
      "one year after the change",
    );
    expect(backupStatement(en, "Records of disclosures")).toContain("three years");
    const de = render(<PrivacyContentDe legal={legal} />).container;
    expect(backupStatement(de, "Sitzungen, Anmeldebestätigungen")).toContain(
      "30 Tage nach ihrem Ablauf gelöscht",
    );
    expect(backupStatement(de, "Freigabelinks")).toContain("30 Tage nach seinem Ablauf");
    expect(backupStatement(de, "Belege administrativer Änderungen")).toContain(
      "ein Jahr nach der Änderung",
    );
    expect(backupStatement(de, "Aufzeichnungen über Offenlegungen")).toContain("drei Jahre");
  });

  it("states the configured administrator activity-log retention", () => {
    const en = render(<PrivacyContentEn legal={legal} />).container;
    expect(backupStatement(en, "Administrator activity log")).toContain("deleted after 730 days.");
    const de = render(<PrivacyContentDe legal={legal} />).container;
    expect(backupStatement(de, "Protokoll administrativer Tätigkeiten")).toContain(
      "nach 730 Tagen gelöscht",
    );
  });

  it("renders a bilingual extension notice and its retention in both languages", () => {
    const bilingual: IntegrationMetadata = {
      ...integration("example-reports"),
      strings: {
        en: {
          privacyNotice: {
            title: "Example Reports",
            paragraphs: [
              {
                label: "Reporting identity.",
                text: "Stored on this device, not linked to your account.",
              },
              { label: "What is sent.", text: "Report details and coordinates." },
              "Legal basis applies.",
            ],
            retention: "kept for 12 months",
          },
        },
        de: {
          privacyNotice: {
            title: "Beispielmeldungen",
            paragraphs: [
              {
                label: "Meldeidentität.",
                text: "Auf diesem Gerät gespeichert, nie mit Ihrem Konto verbunden.",
              },
              { label: "Was übermittelt wird.", text: "Meldungsdetails und Koordinaten." },
              "Rechtsgrundlage gilt.",
            ],
            retention: "12\u00a0Monate gespeichert",
          },
        },
      },
    };
    const en = render(<PrivacyContentEn legal={legal} integrations={[bilingual]} />).container;
    expect(
      within(en).getByRole("heading", { level: 3, name: "Example Reports" }),
    ).toBeInTheDocument();
    expect(en.textContent).toContain("not linked to your account");
    expect(backupStatement(en, "Example Reports")).toContain("12 months");
    const de = render(<PrivacyContentDe legal={legal} integrations={[bilingual]} />).container;
    expect(
      within(de).getByRole("heading", { level: 3, name: "Beispielmeldungen" }),
    ).toBeInTheDocument();
    expect(de.textContent).toContain("nie mit Ihrem Konto verbunden");
    expect(backupStatement(de, "Beispielmeldungen")).toContain("12\u00a0Monate");
  });

  it("bolds exactly the labels an extension privacy notice declares", () => {
    const labeled: IntegrationMetadata = {
      ...integration("example-reports"),
      strings: {
        en: {
          privacyNotice: {
            title: "Example Reports",
            paragraphs: [
              { label: "Reporting identity.", text: "Local key." },
              { label: "What is sent.", text: "Coordinates." },
              { label: "What is published.", text: "Status." },
              "Plain paragraph without a label.",
            ],
          },
        },
      },
    };
    render(<PrivacyContentEn legal={legal} integrations={[labeled]} />);
    const section = document.getElementById(sectionSlug("8. Features of Installed Extensions"));
    expect(section).not.toBeNull();
    expect([...(section?.querySelectorAll("strong") ?? [])].map((s) => s.textContent)).toEqual([
      "Reporting identity.",
      "What is sent.",
      "What is published.",
    ]);
  });

  it("shows the privacy notice an enabled integration ships", () => {
    const { container } = render(
      <PrivacyContentEn legal={legal} integrations={[withNotice("demo")]} />,
    );
    expect(screen.getByRole("heading", { name: "Demo reports" })).toBeInTheDocument();
    expect(screen.getByText("What is sent.").tagName).toBe("STRONG");
    expect(screen.getByText("Art. 6 applies.").querySelector("strong")).toBeNull();
    expect(backupStatement(container, "Demo reports")).toContain("kept for 12 months");
  });

  it("falls back to the English notice and says so on a German page", () => {
    const { container } = render(
      <PrivacyContentDe legal={legal} integrations={[withNotice("demo")]} />,
    );
    const heading = screen.getByRole("heading", { level: 3, name: "Demo reports" });
    expect(heading.closest("[lang]")?.getAttribute("lang")).toBe("en");
    expect(container.textContent).toContain(
      "Diese Erweiterung stellt diesen Hinweis nicht auf Deutsch bereit; er wird auf Englisch angezeigt.",
    );
    expect(
      screen
        .getByText(/nicht auf Deutsch bereit/)
        .closest("[lang]")
        ?.getAttribute("lang"),
    ).toBe("de");
    expect(backupStatement(container, "Demo reports")).toContain("kept for 12 months");
    expect(container.textContent).not.toContain(
      "Es liegen keine zusätzlichen Hinweise zu Erweiterungen vor.",
    );
  });

  it("keeps the notice and retention of a switched-off integration and says it is off", () => {
    const { container } = render(
      <PrivacyContentEn legal={legal} integrations={[{ ...withNotice("off"), enabled: false }]} />,
    );
    expect(screen.getByRole("heading", { level: 3, name: "Demo reports" })).toBeInTheDocument();
    expect(container.textContent).toContain(
      "This feature is currently switched off on this instance; data collected while it was on is kept as described below.",
    );
    expect(backupStatement(container, "Demo reports")).toContain("kept for 12 months");
  });

  it("places the switched-off note under the heading of the integration it concerns", () => {
    const off = withNotice("off");
    const offNotice = { ...(off.strings?.en?.privacyNotice as object), title: "Old reports" };
    render(
      <PrivacyContentEn
        legal={legal}
        integrations={[
          withNotice("demo"),
          { ...off, enabled: false, strings: { en: { privacyNotice: offNotice } } },
        ]}
      />,
    );
    const note = screen.getByText(/currently switched off on this instance/);
    const following = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(following(screen.getByRole("heading", { level: 3, name: "Old reports" }), note)).toBe(
      true,
    );
    const offParagraphs = screen.getAllByText("What is sent.");
    expect(following(note, offParagraphs[1] as Node)).toBe(true);
  });

  it.each([PrivacyContentEn, PrivacyContentDe])(
    "distinguishes missing disabled notices from an empty list and keeps available notices",
    (Content) => {
      const unavailable =
        Content === PrivacyContentEn
          ? /Extension details could not/
          : /Hinweise zu Erweiterungen konnten nicht/;
      const missing = { ...legal, runtime: undefined };
      const { container, rerender } = render(<Content legal={missing} integrations={[]} />);
      expect(container.textContent).toMatch(unavailable);
      expect(container.textContent).not.toMatch(
        /No additional extension|keine zusätzlichen Hinweise/,
      );
      rerender(<Content legal={missing} integrations={[withNotice("demo")]} />);
      expect(container.textContent).toContain("Demo reports");
      expect(container.textContent).toMatch(unavailable);
    },
  );

  it.each([PrivacyContentEn, PrivacyContentDe])(
    "names the approved remote extension service without listing its feed catalogue",
    (Content) => {
      const runtime = { ...emptyRuntime, remoteQueryIntegrations: ["reports"] };
      const { container } = render(
        <Content
          legal={{ ...legal, runtime }}
          integrations={[{ ...integration("reports"), name: "Example Reports" }]}
        />,
      );
      expect(container.textContent).toContain("Example Reports");
      expect(container.textContent).toMatch(/record IDs|Datensatzkennungen/);
    },
  );
  it.each([PrivacyContentEn, PrivacyContentDe])(
    "identifies operator engines and preserves line breaks in deployment details",
    (Content) => {
      const runtime = {
        ...emptyRuntime,
        controlledEngines: ["OSRM", "OpenTripPlanner"],
        separateLocalAi: true,
      };
      const { container, rerender } = render(<Content legal={{ ...legal, runtime }} />);
      expect(container.textContent).toContain("OSRM, OpenTripPlanner");
      expect(container.textContent).toMatch(/five decimal places|fünf Nachkommastellen/);
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/operator|Betreiber/i);
      const details = "Log policy\nRetention: 30 days";
      rerender(
        <Content legal={{ ...legal, runtime, privacyDetails: { en: details, de: details } }} />,
      );
      expect(screen.getByText("Log policy Retention: 30 days")).toHaveStyle({
        whiteSpace: "pre-line",
      });
      expect(container.textContent).not.toMatch(/has not published|keine ergänzenden Angaben/);
    },
  );

  it("reports the absence of notices without implying no processing", () => {
    const { container } = render(<PrivacyContentEn legal={legal} />);
    expect(container.textContent).toContain("8. Features of Installed Extensions");
    expect(container.textContent).toContain("No additional extension notices are listed.");
    expect(container.textContent).not.toContain("adds processing of its own");
  });

  it("says the extensions could not be listed when their metadata is unavailable", () => {
    const { container } = render(<PrivacyContentEn legal={legal} integrations={null} />);
    expect(container.textContent).toContain(
      "Extension details could not be loaded. Please reload this page.",
    );
    expect(container.textContent).not.toContain("No additional extension notices are listed.");
    expect(container.textContent).toContain("The recipient list is incomplete.");
  });

  it("says the extensions could not be listed on a German page when their metadata is unavailable", () => {
    const { container } = render(<PrivacyContentDe legal={legal} integrations={null} />);
    expect(container.textContent).toContain(
      "Die Hinweise zu Erweiterungen konnten nicht geladen werden. Bitte laden Sie die Seite neu.",
    );
    expect(container.textContent).not.toContain(
      "Es liegen keine zusätzlichen Hinweise zu Erweiterungen vor.",
    );
    expect(container.textContent).toContain("Die Liste der Empfänger ist unvollständig.");
  });

  it("names no extension in the static text", () => {
    for (const Content of [PrivacyContentEn, PrivacyContentDe])
      expect(render(<Content legal={legal} />).container.textContent).not.toMatch(
        /OpenConditions|openmapx:crowd/,
      );
  });

  it("names the browser storage and cache of installed extensions in both languages", () => {
    const names = [
      `${EXTENSION_STORAGE_PREFIX}<`,
      STORAGE_KEYS.integrationStorageOwners.key,
      CACHE_STORAGE_NAMES.integrationFiles,
    ];
    const en = render(<PrivacyContentEn legal={legal} />).container;
    const enStorage = backupStatement(en, "Storage of installed extensions");
    for (const name of names.slice(0, 2)) expect(enStorage).toContain(name);
    expect(enStorage).toContain("deleted when you delete your account in this browser");
    const enCache = backupStatement(en, "Service Worker cache");
    expect(enCache).toContain(names[2]);
    expect(enCache).toContain("30 days without use");
    const de = render(<PrivacyContentDe legal={legal} />).container;
    const deStorage = backupStatement(de, "Speicher installierter Erweiterungen");
    for (const name of names.slice(0, 2)) expect(deStorage).toContain(name);
    expect(deStorage).toContain("Konto in diesem Browser löschen");
    const deCache = backupStatement(de, "Service-Worker-Cache");
    expect(deCache).toContain(names[2]);
    expect(deCache).toContain("30 Tagen ohne Nutzung");
  });

  it("renders the same facts in German", () => {
    const { container } = render(<PrivacyContentDe legal={legal} />);
    const statement = backupStatement(container, "Sicherungskopien");
    expect(statement).toContain("bis zu 14 Tage");
    expect(statement).toContain("Wiederherstellung nach einem Ausfall");
    expect(statement).toContain("Löschjournal");
    expect(statement).toContain("requests@example.test");
  });

  it("says the instance deletes backups at the end of the retention while no target is enabled", () => {
    const en = backupStatement(render(<PrivacyContentEn legal={legal} />).container, "Backups");
    expect(en).toContain("This instance deletes each backup when that period ends.");
    expect(en).not.toMatch(/off-host/i);
    const de = backupStatement(
      render(<PrivacyContentDe legal={legal} />).container,
      "Sicherungskopien",
    );
    expect(de).toContain("Diese Instanz löscht jede Sicherung, wenn diese Frist endet.");
    expect(de).not.toContain("externe Kopien");
  });

  it.each([
    [true, "encrypted", "verschlüsselt"],
    [false, "not encrypted", "nicht verschlüsselt"],
  ])(
    "reports known backup file encryption and the target's expiry rule (%s)",
    (encrypted, en, de) => {
      const withTarget = { ...legal, backupTarget: { label: "Example Storage", encrypted } };
      const english = backupStatement(
        render(<PrivacyContentEn legal={withTarget} />).container,
        "Backups",
      );
      expect(english).toContain(`Off-host backup files stored with Example Storage are ${en}.`);
      expect(english).toContain("storage provider's expiry rule");
      expect(english).toContain("same retention period");
      const german = backupStatement(
        render(<PrivacyContentDe legal={withTarget} />).container,
        "Sicherungskopien",
      );
      expect(german).toContain(
        `Die bei Example Storage gespeicherten Sicherungsdateien sind ${de}.`,
      );
      expect(german).toContain("Ablaufregel des Speicheranbieters");
    },
  );

  it("names the configured destination without claiming copies exist or are encrypted", () => {
    const withTarget = { ...legal, backupTarget: { label: "Example Storage", encrypted: null } };
    const english = backupStatement(
      render(<PrivacyContentEn legal={withTarget} />).container,
      "Backups",
    );
    expect(english).toContain("configured destination for off-host copies is Example Storage");
    expect(english).toContain("any copies");
    expect(english).not.toMatch(/stored|encrypted/);
    const german = backupStatement(
      render(<PrivacyContentDe legal={withTarget} />).container,
      "Sicherungskopien",
    );
    expect(german).toContain("Example Storage ist als Ziel für externe Kopien eingerichtet");
    expect(german).toContain("dieselbe Aufbewahrungsfrist");
    expect(german).not.toMatch(/gespeichert|verschlüsselt/);
  });
});
