import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({}) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("maplibre-gl", () => ({ Popup: class {} }));

const { buildAlertPopupHtml } = await import("./map-layer");

const LABELS = {
  untitled: "Weather alert",
  issued: "Issued",
  issuer: "Issued by",
  severityText: "Severe",
  moreInfo: "More information",
};
const DATES = { dateTime: (value: string | number | Date) => `at ${String(value)}` };
const SOURCE = { name: "MeteoAlarm", url: "https://www.meteoalarm.org/" };
const LONG_TEXT = "Heavy rain. ".repeat(80).trim();

const PROPERTIES = {
  title: "Orange rain warning",
  severity: "Severe",
  event: "Rain",
  areaDesc: "Valencia",
  onset: "2026-10-09T08:00:00Z",
  expires: "2026-10-09T20:00:00Z",
  sent: "2026-10-09T06:00:00Z",
  senderName: "AEMET <Spain>",
  description: LONG_TEXT,
  instruction: "Avoid <underpasses>.",
  notices: JSON.stringify(["Provided as issued by the national services."]),
  // MeteoAlarm's CAP `web` is the national service's page, not MeteoAlarm's.
  sourceUrl: "https://www.aemet.es/en/eltiempo/prediccion/avisos",
};

describe("buildAlertPopupHtml", () => {
  it("shows the issuer, the issue time, the notice and the source name", () => {
    const html = buildAlertPopupHtml(PROPERTIES, LABELS, SOURCE, DATES);
    expect(html).toContain(
      'Issued by</span><span class="omx-overlay-popup__value">AEMET &lt;Spain&gt;',
    );
    expect(html).toContain(
      'Issued</span><span class="omx-overlay-popup__value">at 2026-10-09T06:00:00Z',
    );
    expect(html).toContain("at 2026-10-09T08:00:00Z — at 2026-10-09T20:00:00Z");
    expect(html).toContain("Provided as issued by the national services.");
    expect(html).toContain(">MeteoAlarm</a>");
  });

  it("links the source name to the data source's own site, the alert's page separately", () => {
    const html = buildAlertPopupHtml(PROPERTIES, LABELS, SOURCE, DATES);
    expect(html).toMatch(/<a [^>]*href="https:\/\/www\.meteoalarm\.org\/"[^>]*>MeteoAlarm<\/a>/);
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/www\.aemet\.es\/en\/eltiempo\/prediccion\/avisos"[^>]*>More information<\/a>/,
    );
  });

  it("names the source without a link when it has no site, and drops a page that is no web URL", () => {
    const html = buildAlertPopupHtml(
      { ...PROPERTIES, sourceUrl: "javascript:alert(1)" },
      LABELS,
      { name: "MeteoAlarm", url: null },
      DATES,
    );
    expect(html).not.toContain("<a ");
    expect(html).toContain("MeteoAlarm");
  });

  it("shows the whole description and instruction in a scrollable block", () => {
    const html = buildAlertPopupHtml(PROPERTIES, LABELS, SOURCE, DATES);
    expect(html).toContain(LONG_TEXT);
    expect(html).not.toContain("...");
    expect(html).toContain("Avoid &lt;underpasses&gt;.");
    expect(html).toContain(
      `<p class="omx-overlay-popup__text">${LONG_TEXT}\n\nAvoid &lt;underpasses&gt;.</p>`,
    );
    const css = readFileSync("apps/web/src/app/globals.css", "utf8");
    expect(css).toMatch(/\.omx-overlay-popup__text\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/);
  });

  it("omits the issue line and the notices when the alert has none", () => {
    const html = buildAlertPopupHtml(
      { ...PROPERTIES, sent: "", senderName: null, notices: "[]" },
      LABELS,
      SOURCE,
      DATES,
    );
    expect(html).not.toContain("Issued");
    expect(html).not.toContain("color:#777");
  });
});
