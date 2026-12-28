import { describe, expect, it, vi } from "vitest";
import de from "../../packages/i18n/locales/de.json";
import en from "../../packages/i18n/locales/en.json";

vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({}) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("maplibre-gl", () => ({ Popup: class {} }));

const { buildEarthquakePopupHtml } = await import("./map-layer");

const { createTranslator } = await vi.importActual<typeof import("next-intl")>("next-intl");
const { formatDateAndTime, formatRelativeTime } = await import("@openmapx/core");

/** The popup as the app shows it in a language. */
function popupIn(locale: "en" | "de", properties: Record<string, string | number>): string {
  const t = createTranslator({ locale, messages: { en, de }[locale], namespace: "earthquakes" });
  return buildEarthquakePopupHtml(properties, t as never, {
    dateTime: (value) => formatDateAndTime(value, { locale }),
    relative: (value) => formatRelativeTime(value, { locale }),
  });
}

const FEATURE_PROPERTIES = {
  mag: 7.1,
  depth: 12,
  ageMs: 3_600_000,
  time: Date.parse("2026-10-09T05:00:00Z"),
  place: "Pacific Ocean",
  tsunami: 1,
  url: "https://earthquake.usgs.gov/earthquakes/eventpage/us7000abcd",
};

describe("buildEarthquakePopupHtml", () => {
  it("labels the tsunami flag as an oceanic region, not a warning", () => {
    const html = popupIn("en", FEATURE_PROPERTIES);
    expect(html).toContain("Tsunami possible in this ocean region");
    expect(html).not.toContain("advisory");
  });

  it("links the event page without naming the publisher", () => {
    const html = popupIn("en", FEATURE_PROPERTIES);
    expect(html).toContain("Event page");
    expect(html).toContain('href="https://earthquake.usgs.gov/earthquakes/eventpage/us7000abcd"');
    expect(html).not.toContain("View on USGS");
  });

  it("has the German labels", () => {
    const html = popupIn("de", FEATURE_PROPERTIES);
    expect(html).toContain("Tsunami im Meeresgebiet möglich");
    expect(html).toContain("Ereignisseite");
    expect(html).toContain("M 7,1");
    expect(html).toContain("Groß");
    expect(html).toContain('Tiefe</span><span class="omx-overlay-popup__value">12,0 km (flach)');
  });

  it("shows no tsunami line and no link when the event has neither", () => {
    const html = popupIn("en", { ...FEATURE_PROPERTIES, tsunami: 0, url: "" });
    expect(html).not.toContain("tsunami possible");
    expect(html).not.toContain("Event page");
  });

  it("words the event's age in the viewer's language", () => {
    const threeHoursAgo = Date.now() - 3 * 3_600_000;
    const properties = { ...FEATURE_PROPERTIES, time: threeHoursAgo, ageMs: 3 * 3_600_000 };
    const german = popupIn("de", properties);
    expect(german).toContain("vor 3 Stunden");
    expect(german).not.toMatch(/\bago\b|\d+[smhd] ago/);
    expect(popupIn("en", properties)).toContain("3 hours ago");
  });
});
