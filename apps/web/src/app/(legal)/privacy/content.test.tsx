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

const legal: PublicLegalConfig = {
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

describe("privacy page backup statement", () => {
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
    expect(container.textContent).toContain(
      "Passing on what you submit through features of installed extensions",
    );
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
      "Auf dieser Instanz fügt keine installierte Erweiterung eine eigene Verarbeitung hinzu.",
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

  it("says so when no installed extension adds processing", () => {
    const { container } = render(<PrivacyContentEn legal={legal} />);
    expect(container.textContent).toContain("8. Features of Installed Extensions");
    expect(container.textContent).toContain(
      "No installed extension on this instance adds processing of its own.",
    );
    expect(container.textContent).not.toContain("features of installed extensions");
  });

  it("says the extensions could not be listed when their metadata is unavailable", () => {
    const { container } = render(<PrivacyContentEn legal={legal} integrations={null} />);
    expect(container.textContent).toContain(
      "The features of installed extensions could not be listed just now; reload this page to see them.",
    );
    expect(container.textContent).not.toContain(
      "No installed extension on this instance adds processing of its own.",
    );
    expect(container.textContent).toContain(
      "Passing on what you submit through features of installed extensions",
    );
  });

  it("says the extensions could not be listed on a German page when their metadata is unavailable", () => {
    const { container } = render(<PrivacyContentDe legal={legal} integrations={null} />);
    expect(container.textContent).toContain(
      "Die Funktionen installierter Erweiterungen konnten gerade nicht aufgelistet werden; laden Sie die Seite neu, um sie zu sehen.",
    );
    expect(container.textContent).not.toContain(
      "Auf dieser Instanz fügt keine installierte Erweiterung eine eigene Verarbeitung hinzu.",
    );
    expect(container.textContent).toContain(
      "Weitergabe dessen, was Sie über Funktionen installierter Erweiterungen übermitteln",
    );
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
