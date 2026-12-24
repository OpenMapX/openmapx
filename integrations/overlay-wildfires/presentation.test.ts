import { nth } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import de from "../../packages/i18n/locales/de.json";
import en from "../../packages/i18n/locales/en.json";
import {
  acresToHectares,
  buildEffisPopupModel,
  buildNifcPopupModel,
  buildNoaaSmokePopupModel,
  EFFIS_BURNED_AREA_STYLE,
  formatWildfireDate,
  NIFC_PERIMETER_STYLE,
  NOAA_SMOKE_DENSITY_STYLE,
  renderWildfirePopupModel,
  type WildfirePopupValue,
} from "./presentation.js";

const dateTime = (value: string | number | Date, options?: { timeZone?: string }) =>
  new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", ...options }).format(
    new Date(value),
  );
const JA_UNITS = {
  acres: "エーカー",
  hectares: "ヘクタール",
} as const;

const JA_DENSITIES = {
  light: "薄い",
  medium: "中程度",
  heavy: "濃い",
} as const;

function renderJapaneseValue(value: WildfirePopupValue): string {
  if (typeof value === "string") return value;
  if (value.kind === "density") return JA_DENSITIES[value.value];
  return value.values
    .map((measurement) => `${measurement.formatted} ${JA_UNITS[measurement.unitKey]}`)
    .join(" / ");
}

describe("wildfire presentation", () => {
  it("converts acres to hectares", () => {
    expect(acresToHectares(100)).toBeCloseTo(40.4686, 4);
  });

  it("formats valid dates in the requested locale and omits invalid dates", () => {
    expect(formatWildfireDate("2026-01-02T15:04:00.000Z", dateTime)).toBe("2 Jan 2026, 15:04");
    expect(formatWildfireDate("not-a-date", dateTime)).toBeNull();
  });

  it("builds a plain-text NIFC popup and converts its reported area", () => {
    expect(
      buildNifcPopupModel(
        {
          id: "nifc:1",
          kind: "reported-perimeter",
          provider: "us-nifc-fires",
          name: '<img src=x onerror="alert(1)"> Pine Fire',
          areaAcres: 100,
          containmentPercent: 25,
          updatedAt: "2026-01-02T15:04:00.000Z",
          region: "US-CA & NV",
          cause: "Lightning",
        },
        "en-GB",
        dateTime,
      ),
    ).toEqual({
      title: {
        kind: "text",
        value: '<img src=x onerror="alert(1)"> Pine Fire',
      },
      fields: [
        {
          key: "reportedArea",
          value: {
            kind: "measurements",
            values: [
              { formatted: "100", unitKey: "acres" },
              { formatted: "40.5", unitKey: "hectares" },
            ],
          },
        },
        { key: "containment", value: "25%" },
        { key: "updated", value: "2 Jan 2026, 15:04" },
        { key: "region", value: "US-CA & NV" },
        { key: "cause", value: "Lightning" },
      ],
      caveatKeys: [],
    });
  });

  it("omits missing and non-finite NIFC numbers", () => {
    const model = buildNifcPopupModel(
      {
        id: "nifc:2",
        kind: "reported-perimeter",
        provider: "us-nifc-fires",
        name: "Unnamed",
        areaAcres: Number.NaN,
        containmentPercent: Number.POSITIVE_INFINITY,
      },
      "en-US",
      dateTime,
    );

    expect(model.fields).toEqual([]);
  });

  it("builds an EFFIS popup from normalized burned-area fields", () => {
    expect(
      buildEffisPopupModel(
        {
          id: "effis:1",
          kind: "satellite-burned-area",
          provider: "effis",
          areaHectares: 1234.56,
          detectedAt: "2026-01-02T15:04:00.000Z",
          countryCode: "PT",
          region: "Norte",
          locality: "Vila <Nova>",
          sourceClass: "MODIS & VIIRS",
        },
        "en-GB",
        dateTime,
      ),
    ).toEqual({
      title: { kind: "message", key: "satelliteDerivedBurnedArea" },
      fields: [
        {
          key: "area",
          value: {
            kind: "measurements",
            values: [{ formatted: "1,234.6", unitKey: "hectares" }],
          },
        },
        { key: "detected", value: "2 Jan 2026, 15:04" },
        { key: "region", value: "Norte" },
        { key: "locality", value: "Vila <Nova>" },
        { key: "country", value: "PT" },
        { key: "sourceClass", value: "MODIS & VIIRS" },
      ],
      caveatKeys: ["effisBurnedAreaCaveat"],
    });
  });

  it("builds a NOAA popup from normalized smoke fields", () => {
    expect(
      buildNoaaSmokePopupModel(
        {
          id: "noaa-hms:1",
          kind: "observed-smoke",
          provider: "noaa-hms",
          density: "heavy",
          satellite: "GOES-18 <West>",
          startedAt: "2026-01-02T15:04:00.000Z",
          endedAt: "2026-01-02T17:04:00.000Z",
        },
        dateTime,
      ),
    ).toEqual({
      title: { kind: "message", key: "observedSmoke" },
      fields: [
        { key: "density", value: { kind: "density", value: "heavy" } },
        { key: "satellite", value: "GOES-18 <West>" },
        { key: "started", value: "2 Jan 2026, 15:04" },
        { key: "ended", value: "2 Jan 2026, 17:04" },
      ],
      caveatKeys: ["noaaObservedSmokeCaveat", "noaaSmokeDensityCaveat"],
    });
  });

  it("lets a non-English renderer localize units and smoke density without parsing values", () => {
    const nifc = buildNifcPopupModel(
      {
        id: "nifc:ja",
        kind: "reported-perimeter",
        provider: "us-nifc-fires",
        name: "Pine Fire",
        areaAcres: 100,
      },
      "ja-JP",
      dateTime,
    );
    const effis = buildEffisPopupModel(
      {
        id: "effis:ja",
        kind: "satellite-burned-area",
        provider: "effis",
        areaHectares: 1234.56,
      },
      "ja-JP",
      dateTime,
    );
    const noaa = buildNoaaSmokePopupModel(
      {
        id: "noaa-hms:ja",
        kind: "observed-smoke",
        provider: "noaa-hms",
        density: "heavy",
      },
      dateTime,
    );

    expect(renderJapaneseValue(nth(nifc.fields, 0).value)).toBe("100 エーカー / 40.5 ヘクタール");
    expect(renderJapaneseValue(nth(effis.fields, 0).value)).toBe("1,234.6 ヘクタール");
    expect(renderJapaneseValue(nth(noaa.fields, 0).value)).toBe("濃い");
    expect(JSON.stringify([nifc, effis, noaa])).not.toMatch(
      /100 acres \(40\.5 ha\)|1,234\.6 ha|"Heavy"/,
    );
  });

  it("maps NOAA smoke density to the specified colors and restrained opacity", () => {
    expect(NOAA_SMOKE_DENSITY_STYLE).toEqual({
      light: { fillColor: "#cbd5e1", fillOpacity: 0.08 },
      medium: { fillColor: "#94a3b8", fillOpacity: 0.15 },
      heavy: { fillColor: "#64748b", fillOpacity: 0.24 },
    });
  });

  it("keeps operational NIFC and satellite-derived EFFIS polygons visually distinct", () => {
    expect(NIFC_PERIMETER_STYLE).toEqual({
      fillColor: "#dc5a36",
      fillOpacity: 0.18,
      lineColor: "#b91c1c",
      lineWidth: 1.5,
    });
    expect(EFFIS_BURNED_AREA_STYLE).toEqual({
      fillColor: "#8b6f47",
      fillOpacity: 0.2,
      lineColor: "#5f4630",
      lineWidth: 1,
      lineDasharray: [3, 2],
    });
  });

  it("renders semantic popup values through translated labels and units", () => {
    const model = buildEffisPopupModel(
      {
        id: "effis:render",
        kind: "satellite-burned-area",
        provider: "effis",
        areaHectares: 12.5,
      },
      "en-GB",
      dateTime,
    );
    const translate = (key: string, values?: { value?: string }) =>
      values?.value === undefined ? `[${key}]` : `[${key}:${values.value}]`;

    model.fields.push({ key: "region", value: "<img> & Pine" });
    const html = renderWildfirePopupModel(model, translate);
    expect(html).toContain("&lt;img&gt; &amp; Pine");
    expect(html).not.toContain("<img>");

    expect(html).toContain("[satelliteDerivedBurnedArea]");
    expect(html).toContain("[area]");
    expect(html).toContain("[hectares:12.5]");
    expect(html).toContain("[effisBurnedAreaCaveat]");
  });

  it.each([
    ["en", en],
    ["de", de],
  ])("ships every polygon popup message used by the %s renderer", (_locale, messages) => {
    const required = [
      "satelliteDerivedBurnedArea",
      "reportedArea",
      "acres",
      "hectares",
      "containment",
      "observed",
      "updated",
      "discovered",
      "region",
      "cause",
      "area",
      "detected",
      "locality",
      "country",
      "sourceClass",
      "effisBurnedAreaCaveat",
      "observedSmoke",
      "density",
      "light",
      "medium",
      "heavy",
      "started",
      "ended",
      "noaaObservedSmokeCaveat",
      "noaaSmokeDensityCaveat",
    ];
    const wildfireMessages = messages.wildfires as Record<string, string>;

    for (const key of required) expect(wildfireMessages[key]).toBeTypeOf("string");
    expect(wildfireMessages.effisBurnedAreaCaveat).toMatch(/wildfire|Waldbrand/i);
  });
});
