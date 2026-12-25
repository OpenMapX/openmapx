import { createTranslator } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import de from "../../packages/i18n/locales/de.json";
import en from "../../packages/i18n/locales/en.json";

vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({}) }));
vi.mock("maplibre-gl", () => ({ Popup: class {} }));

const { liftPopupHtml, pistePopupHtml } = await import("./map-layer");

const translator = (locale: string, messages: typeof en) =>
  createTranslator({ locale, messages, namespace: "winterSports" }) as never;
const t = translator("en", en);
const german = translator("de", de);

/** The fact lines of a popup. */
const facts = (html: string) => [...html.matchAll(/__fact">([^<]*)</g)].map(([, fact]) => fact);

const MARKUP = '<img src="https://tracker.example/p.gif"><meta http-equiv="refresh" content="0">';

describe("pistePopupHtml", () => {
  it("shows an unlisted piste type as text, not markup", () => {
    const html = pistePopupHtml({ name: "Run", difficulty: "easy", pisteType: MARKUP }, t);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<meta");
    expect(html).toContain("&lt;img src=&quot;https://tracker.example/p.gif&quot;&gt;");
  });

  it("labels a known piste type", () => {
    const html = pistePopupHtml({ name: "Run", difficulty: "easy", pisteType: "nordic" }, t);
    expect(html).toContain("Cross-Country");
  });

  it("shows markup in the name and difficulty as text", () => {
    const html = pistePopupHtml({ name: MARKUP, difficulty: MARKUP, pisteType: "downhill" }, t);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<meta");
  });
});

describe("winter sports popups in German", () => {
  it("describes a run", () => {
    const html = pistePopupHtml(
      { difficulty: "easy", pisteType: "nordic", ref: "4", grooming: "classic+skating", lit: true },
      german,
    );
    expect(html).toContain("Piste ohne Namen");
    expect(html).toContain(">Leicht</span>");
    expect(html).toContain("Langlauf");
    expect(facts(html)).toEqual([
      "Nr. 4",
      "Für klassischen Stil und Skating präpariert",
      "Beleuchtet",
    ]);
  });

  it("describes a lift", () => {
    const html = liftPopupHtml(
      { aerialway: "chair_lift", capacity: 2400, duration: 6, occupancy: 4 },
      german,
    );
    expect(html).toContain("Lift ohne Namen");
    expect(html).toContain("Sessellift");
    expect(facts(html)).toEqual([
      "2.400 Personen pro Stunde",
      "6 Min.",
      "4 pro Sessel oder Kabine",
    ]);
  });
});

describe("liftPopupHtml", () => {
  it("shows an unknown aerialway type as text, not markup", () => {
    const html = liftPopupHtml({ name: "Lift", aerialway: MARKUP }, t);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<meta");
  });
});
