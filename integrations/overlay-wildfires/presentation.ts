import { buildPopup } from "@/integration-api/map/popup";
import type { DateTimeFormatters } from "@/integration-api/runtime/useDateTimeFormat";
import type { EffisProperties, NifcProperties, NoaaSmokeProperties } from "./types.js";

const ACRES_TO_HECTARES = 0.40468564224;

export const NOAA_SMOKE_DENSITY_STYLE = {
  light: { fillColor: "#cbd5e1", fillOpacity: 0.08 },
  medium: { fillColor: "#94a3b8", fillOpacity: 0.15 },
  heavy: { fillColor: "#64748b", fillOpacity: 0.24 },
} as const;

export const NIFC_PERIMETER_STYLE = {
  fillColor: "#dc5a36",
  fillOpacity: 0.18,
  lineColor: "#b91c1c",
  lineWidth: 1.5,
} as const;

export const EFFIS_BURNED_AREA_STYLE = {
  fillColor: "#8b6f47",
  fillOpacity: 0.2,
  lineColor: "#5f4630",
  lineWidth: 1,
  lineDasharray: [3, 2] as number[],
} as const;

export const NOAA_SMOKE_STYLE = {
  lineColor: "#64748b",
  lineOpacity: 0.35,
  lineWidth: 0.75,
} as const;

export type WildfireMeasurementUnitKey = "acres" | "hectares";

export interface WildfirePopupMeasurement {
  formatted: string;
  unitKey: WildfireMeasurementUnitKey;
}

export type WildfirePopupValue =
  | string
  | { kind: "measurements"; values: WildfirePopupMeasurement[] }
  | { kind: "density"; value: NoaaSmokeProperties["density"] };

export interface WildfirePopupField {
  key: string;
  value: WildfirePopupValue;
}

export interface WildfirePopupModel {
  title:
    | { kind: "text"; value: string }
    | { kind: "message"; key: "satelliteDerivedBurnedArea" | "observedSmoke" };
  fields: WildfirePopupField[];
  caveatKeys: Array<"effisBurnedAreaCaveat" | "noaaObservedSmokeCaveat" | "noaaSmokeDensityCaveat">;
}

export type WildfirePopupTranslate = (key: string, values?: { value?: string }) => string;

function renderPopupValue(value: WildfirePopupValue, translate: WildfirePopupTranslate): string {
  if (typeof value === "string") return value;
  if (value.kind === "density") return translate(value.value);
  return value.values
    .map(({ formatted, unitKey }) => translate(unitKey, { value: formatted }))
    .join(" / ");
}

/** Render a safe popup from a semantic model; all user-facing copy is supplied by i18n. */
export function renderWildfirePopupModel(
  model: WildfirePopupModel,
  translate: WildfirePopupTranslate,
): string {
  const title = model.title.kind === "text" ? model.title.value : translate(model.title.key);
  return buildPopup({
    title,
    rows: model.fields.map(({ key, value }) => ({
      label: translate(key),
      value: renderPopupValue(value, translate),
    })),
    notes: model.caveatKeys.map((key) => translate(key)),
  });
}

export function acresToHectares(acres: number): number {
  return acres * ACRES_TO_HECTARES;
}

export function formatWildfireDate(
  value: string | undefined,
  dateTime: DateTimeFormatters["dateTime"],
): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return dateTime(date, { timeZone: "UTC" }) || null;
}

function formatAreaNumber(value: number | undefined, locale: string): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);
}

function textField(key: string, value: string | undefined): WildfirePopupField | null {
  if (!value) return null;
  return { key, value };
}

function dateField(
  key: string,
  value: string | undefined,
  dateTime: DateTimeFormatters["dateTime"],
): WildfirePopupField | null {
  const formatted = formatWildfireDate(value, dateTime);
  return formatted ? { key, value: formatted } : null;
}

function compactFields(fields: Array<WildfirePopupField | null | undefined>): WildfirePopupField[] {
  return fields.filter(
    (field): field is WildfirePopupField => field !== null && field !== undefined,
  );
}

export function buildNifcPopupModel(
  properties: NifcProperties,
  locale: string,
  dateTime: DateTimeFormatters["dateTime"],
): WildfirePopupModel {
  const areaAcres = formatAreaNumber(properties.areaAcres, locale);
  const areaHectares =
    properties.areaAcres !== undefined &&
    Number.isFinite(properties.areaAcres) &&
    properties.areaAcres >= 0
      ? formatAreaNumber(acresToHectares(properties.areaAcres), locale)
      : null;
  const reportedArea =
    areaAcres && areaHectares
      ? {
          kind: "measurements" as const,
          values: [
            { formatted: areaAcres, unitKey: "acres" as const },
            { formatted: areaHectares, unitKey: "hectares" as const },
          ],
        }
      : null;
  const containment =
    properties.containmentPercent !== undefined &&
    Number.isFinite(properties.containmentPercent) &&
    properties.containmentPercent >= 0 &&
    properties.containmentPercent <= 100
      ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(properties.containmentPercent)}%`
      : null;

  return {
    title: { kind: "text", value: properties.name },
    fields: compactFields([
      reportedArea ? { key: "reportedArea", value: reportedArea } : null,
      containment ? { key: "containment", value: containment } : null,
      dateField("observed", properties.observedAt, dateTime),
      dateField("updated", properties.updatedAt, dateTime),
      dateField("discovered", properties.discoveredAt, dateTime),
      textField("region", properties.region),
      textField("cause", properties.cause),
    ]),
    caveatKeys: [],
  };
}

export function buildEffisPopupModel(
  properties: EffisProperties,
  locale: string,
  dateTime: DateTimeFormatters["dateTime"],
): WildfirePopupModel {
  const area = formatAreaNumber(properties.areaHectares, locale);

  return {
    title: { kind: "message", key: "satelliteDerivedBurnedArea" },
    fields: compactFields([
      area
        ? {
            key: "area",
            value: {
              kind: "measurements",
              values: [{ formatted: area, unitKey: "hectares" }],
            },
          }
        : null,
      dateField("detected", properties.detectedAt, dateTime),
      dateField("updated", properties.updatedAt, dateTime),
      textField("region", properties.region),
      textField("locality", properties.locality),
      textField("country", properties.countryCode),
      textField("sourceClass", properties.sourceClass),
    ]),
    caveatKeys: ["effisBurnedAreaCaveat"],
  };
}

export function buildNoaaSmokePopupModel(
  properties: NoaaSmokeProperties,
  dateTime: DateTimeFormatters["dateTime"],
): WildfirePopupModel {
  return {
    title: { kind: "message", key: "observedSmoke" },
    fields: compactFields([
      { key: "density", value: { kind: "density", value: properties.density } },
      textField("satellite", properties.satellite),
      dateField("started", properties.startedAt, dateTime),
      dateField("ended", properties.endedAt, dateTime),
    ]),
    caveatKeys: ["noaaObservedSmokeCaveat", "noaaSmokeDensityCaveat"],
  };
}
