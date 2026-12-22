import {
  type ContributingRecord,
  contributorKey,
  type FieldContributors,
  parseContributors,
  parseFieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { z } from "zod";

export const MARINE_REVISION = "mfwam-smoc-ms-v1";
export const MARINE_SOURCES = {
  service: "open-meteo-marine",
  wave: "open-meteo-marine-mfwam",
  current: "open-meteo-marine-smoc",
} as const;

const measurements = {
  time: z.iso.datetime(),
  waveHeightM: z.number().nonnegative().optional(),
  waveDirectionDeg: z.number().optional(),
  wavePeriodS: z.number().optional(),
  swellHeightM: z.number().optional(),
  swellDirectionDeg: z.number().optional(),
  swellPeriodS: z.number().optional(),
  currentVelocityMs: z.number().optional(),
  currentDirectionDeg: z.number().optional(),
};
const point = z.strictObject({
  ...measurements,
  windWaveHeightM: z.number().optional(),
  windWaveDirectionDeg: z.number().optional(),
  windWavePeriodS: z.number().optional(),
  seaLevelHeightM: z.number().optional(),
});
const currentSchema = z.strictObject({
  ...measurements,
  waveHeightM: z.number().nonnegative(),
  seaState: z.enum([
    "calm-glassy",
    "calm-rippled",
    "smooth",
    "slight",
    "moderate",
    "rough",
    "very-rough",
    "high",
    "very-high",
    "phenomenal",
  ]),
});
const forecast = z.object({
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  current: currentSchema,
  hourly: z.array(point).min(1).max(48),
  marineRevision: z.literal(MARINE_REVISION),
  source: z.literal(MARINE_SOURCES.service),
  contributors: z.array(z.unknown()).min(4).max(5),
  fieldContributors: z.record(z.string(), z.array(z.unknown()).length(2)),
});

export type MarineHourlyPoint = z.infer<typeof point>;
export type MarineCurrent = z.infer<typeof currentSchema>;
export type DouglasSeaState = MarineCurrent["seaState"];
export interface MarineWeatherResponse extends ContributingRecord {
  location: { lat: number; lng: number };
  current: MarineCurrent;
  hourly: MarineHourlyPoint[];
  source: typeof MARINE_SOURCES.service;
  marineRevision: typeof MARINE_REVISION;
  fieldContributors?: FieldContributors;
}

export function douglasFromWaveHeight(waveHeightM: number): DouglasSeaState {
  if (waveHeightM <= 0) return "calm-glassy";
  if (waveHeightM <= 0.1) return "calm-rippled";
  if (waveHeightM <= 0.5) return "smooth";
  if (waveHeightM <= 1.25) return "slight";
  if (waveHeightM <= 2.5) return "moderate";
  if (waveHeightM <= 4) return "rough";
  if (waveHeightM <= 6) return "very-rough";
  if (waveHeightM <= 9) return "high";
  if (waveHeightM <= 14) return "very-high";
  return "phenomenal";
}

function hasCurrent(p: MarineHourlyPoint) {
  return p.currentVelocityMs !== undefined || p.currentDirectionDeg !== undefined;
}
function hasSwell(p: MarineHourlyPoint) {
  return (
    p.swellHeightM !== undefined ||
    p.swellDirectionDeg !== undefined ||
    p.swellPeriodS !== undefined
  );
}

/** One field contract for the acquiring integration and the HTTP reader. */
export function marineFieldProducts(current: MarineCurrent, hourly: MarineHourlyPoint[]) {
  const fields: Record<string, "wave" | "current"> = {
    "current.wave": "wave",
    "current.seaState": "wave",
  };
  if (hasSwell(current)) fields["current.swell"] = "wave";
  if (hasCurrent(current)) fields["current.current"] = "current";
  if (
    hourly.some(
      (p) =>
        hasSwell(p) ||
        p.waveHeightM !== undefined ||
        p.waveDirectionDeg !== undefined ||
        p.wavePeriodS !== undefined ||
        p.windWaveHeightM !== undefined ||
        p.windWaveDirectionDeg !== undefined ||
        p.windWavePeriodS !== undefined,
    )
  )
    fields["hourly.wave"] = "wave";
  if (hourly.some(hasCurrent)) fields["hourly.current"] = "current";
  if (hourly.some((p) => p.seaLevelHeightM !== undefined)) fields["hourly.seaLevel"] = "current";
  return fields;
}

/** A revision alone does not establish that the field/product assignments survived serialization. */
export function parseMarineWeather(body: unknown): MarineWeatherResponse | null {
  const result = forecast.safeParse(body);
  if (!result.success) return null;
  const { current, hourly } = result.data;
  if (current.seaState !== douglasFromWaveHeight(current.waveHeightM)) return null;
  if (hourly.some((p, i) => i > 0 && Date.parse(p.time) <= Date.parse(hourly[i - 1]?.time ?? "")))
    return null;
  const at = hourly.find((p) => p.time === current.time);
  if (at) {
    for (const key of Object.keys(measurements) as (keyof typeof measurements)[]) {
      if (current[key] !== at[key]) return null;
    }
  } else if (
    hourly.length !== 48 ||
    Date.parse(current.time) <= Date.parse(hourly.at(-1)?.time ?? "")
  )
    return null;
  const contributors = parseContributors(result.data.contributors);
  const fields = parseFieldContributors(result.data.fieldContributors);
  if (!contributors || !fields) return null;
  const products = marineFieldProducts(current, hourly);
  if (Object.keys(products).length !== Object.keys(fields).length) return null;
  const original = new Map<string, string>();
  for (const [field, product] of Object.entries(products)) {
    const pair = fields[field];
    if (
      pair?.length !== 2 ||
      pair[0]?.sourceId !== MARINE_SOURCES.service ||
      pair[1]?.sourceId !== MARINE_SOURCES[product]
    )
      return null;
    for (const credit of pair) {
      if (
        !credit.attributionText ||
        !credit.licensing?.bindings.length ||
        Boolean(credit.modified) !== (field === "current.seaState")
      )
        return null;
      const key = contributorKey({ ...credit, modified: undefined });
      if (original.has(credit.sourceId) && original.get(credit.sourceId) !== key) return null;
      original.set(credit.sourceId, key);
    }
  }
  const expected = snapshotContributors(...Object.values(fields));
  const keys = new Set(contributors.map(contributorKey));
  if (
    keys.size !== contributors.length ||
    keys.size !== expected.length ||
    expected.some((c) => !keys.has(contributorKey(c)))
  )
    return null;
  return { ...result.data, contributors, fieldContributors: fields };
}
