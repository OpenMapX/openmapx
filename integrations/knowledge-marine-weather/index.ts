import {
  douglasFromWaveHeight,
  fetchJson,
  MARINE_REVISION,
  MARINE_SOURCES,
  type MarineCurrent,
  type MarineHourlyPoint,
  marineFieldProducts,
  parseMarineWeather,
} from "@openmapx/core";
import {
  asModifiedContributors,
  captureCacheWriter,
  type IntegrationContext,
  resolveIntegrationContributors,
  scalarQueries,
  snapshotContributors,
} from "@openmapx/integration-framework";
import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";

const BASE = "https://marine-api.open-meteo.com/v1/marine";
const FETCH_TIMEOUT_MS = 12_000;
const CACHE_TTL = 30 * 60; // 30 min — wave models refresh every 6–12h, but tighter is fine
const NOT_FOUND_TTL = 60 * 60; // 1h — cache "no marine data here" too

export { douglasFromWaveHeight, type MarineHourlyPoint };

const COLUMNS = [
  ["wave_height", "waveHeightM", "wave", "m"],
  ["wave_direction", "waveDirectionDeg", "wave", "°"],
  ["wave_period", "wavePeriodS", "wave", "s"],
  ["wind_wave_height", "windWaveHeightM", "wave", "m"],
  ["wind_wave_direction", "windWaveDirectionDeg", "wave", "°"],
  ["wind_wave_period", "windWavePeriodS", "wave", "s"],
  ["swell_wave_height", "swellHeightM", "wave", "m"],
  ["swell_wave_direction", "swellDirectionDeg", "wave", "°"],
  ["swell_wave_period", "swellPeriodS", "wave", "s"],
  ["ocean_current_velocity", "currentVelocityMs", "currents", "m/s"],
  ["ocean_current_direction", "currentDirectionDeg", "currents", "°"],
  ["sea_level_height_msl", "seaLevelHeightM", "currents", "m"],
] as const;
const HOURLY_FIELDS = COLUMNS.map(([field]) => field).join(",");

export interface OpenMeteoMarineResponse {
  utc_offset_seconds?: number;
  timezone?: string;
  hourly?: Record<string, unknown>;
  hourly_units?: Record<string, unknown>;
  error?: boolean;
}

interface MarineForecast extends ContributingRecord {
  current: MarineCurrent;
  hourly: MarineHourlyPoint[];
  source: "open-meteo-marine";
  marineRevision: typeof MARINE_REVISION;
  fieldContributors?: FieldContributors;
}

function round2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

export function normalizeMarineModels(data: OpenMeteoMarineResponse): MarineHourlyPoint[] {
  const { hourly, hourly_units: units } = data;
  if (
    data.error ||
    data.timezone !== "GMT" ||
    data.utc_offset_seconds !== 0 ||
    units?.time !== "iso8601" ||
    !Array.isArray(hourly?.time) ||
    !hourly.time.length ||
    hourly.time.length > 72
  )
    throw new Error("Invalid marine time axis");
  const points: MarineHourlyPoint[] = [];
  let previous = -Infinity;
  for (const time of hourly.time) {
    const instant = typeof time === "string" ? Date.parse(`${time}Z`) : NaN;
    if (
      !Number.isFinite(instant) ||
      new Date(instant).toISOString().slice(0, 16) !== time ||
      !time.endsWith(":00") ||
      instant <= previous
    )
      throw new Error("Invalid marine timestamp");
    previous = instant;
    points.push({ time: new Date(instant).toISOString() });
  }
  for (const [field, property, model, unit] of COLUMNS) {
    const key = `${field}_meteofrance_${model}`;
    const values = hourly[key];
    const convert = property === "currentVelocityMs" && units[key] === "km/h";
    if (
      !Array.isArray(values) ||
      values.length > points.length ||
      (!convert && units[key] !== unit)
    )
      throw new Error(`Invalid marine model column ${key}`);
    for (const [i, value] of values.entries()) {
      if (value === null) continue;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (property === "waveHeightM" && value < 0)
      )
        throw new Error("Invalid marine measurement");
      const point = points[i];
      if (point) point[property] = convert ? value / 3.6 : value;
    }
    // A truncated height column cannot prove that the entire cell is inland.
    if (
      property === "waveHeightM" &&
      values.length < points.length &&
      values.every((v) => v === null)
    )
      throw new Error("Incomplete marine coverage");
  }
  return points;
}

export function buildCurrent(hourly: MarineHourlyPoint[]): MarineCurrent | null {
  const now = Date.now();
  let selected: MarineHourlyPoint | undefined;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const point of hourly) {
    if (!Number.isFinite(point.waveHeightM)) continue;
    const diff = Math.abs(Date.parse(point.time) - now);
    if (diff < bestDiff) {
      bestDiff = diff;
      selected = point;
    }
  }
  const h = selected;
  if (!h || h.waveHeightM === undefined) return null;
  return {
    time: h.time,
    waveHeightM: h.waveHeightM,
    waveDirectionDeg: h.waveDirectionDeg,
    wavePeriodS: h.wavePeriodS,
    swellHeightM: h.swellHeightM,
    swellDirectionDeg: h.swellDirectionDeg,
    swellPeriodS: h.swellPeriodS,
    currentVelocityMs: h.currentVelocityMs,
    currentDirectionDeg: h.currentDirectionDeg,
    seaState: douglasFromWaveHeight(h.waveHeightM),
  };
}

async function fetchMarine(
  lat: number,
  lng: number,
  signal: AbortSignal,
): Promise<MarineHourlyPoint[] | null> {
  // GMT has a single offset across DST transitions. Pin models in the same call.
  const url =
    `${BASE}?latitude=${round2(lat)}&longitude=${round2(lng)}` +
    `&hourly=${HOURLY_FIELDS}&forecast_days=3&timezone=GMT` +
    "&models=meteofrance_wave,meteofrance_currents&wind_speed_unit=ms";
  try {
    const data = await fetchJson<OpenMeteoMarineResponse>(url, {
      signal,
      timeoutMs: FETCH_TIMEOUT_MS,
      label: "Open-Meteo Marine",
    });
    return normalizeMarineModels(data);
  } catch {
    // An unsupported model parameter can also return HTTP 400. Only a
    // successful, understood response may establish negative coverage.
    return null;
  }
}

export function setup(ctx: IntegrationContext): void {
  ctx.registerRoute("GET", "/marine", async (req, reply) => {
    const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
    const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      reply.status(400).send({ error: "Invalid coordinates" });
      return;
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      reply.status(400).send({ error: "Out-of-range coordinates" });
      return;
    }

    const captured = {
      service: resolveIntegrationContributors(ctx, [MARINE_SOURCES.service]),
      wave: resolveIntegrationContributors(ctx, [MARINE_SOURCES.wave]),
      current: resolveIntegrationContributors(ctx, [MARINE_SOURCES.current]),
    };
    const cacheKey = `marine:utc-v3:${round2(lat)},${round2(lng)}`;
    // Share reads and acquisition through the host. Write both outcomes
    // through the captured fence, with exact TTLs instead of the host's
    // jitter. Only the stored value is reusable, never the loader envelope.
    type Stored = MarineForecast | { notFound: true };
    const lookup = await ctx.cache.withCache<Stored | { acquired: Stored | null }>(
      cacheKey,
      CACHE_TTL,
      async (signal) => {
        const writer = await captureCacheWriter(ctx.cache);
        const points = await fetchMarine(lat, lng, signal);
        signal.throwIfAborted();
        if (!points) return { acquired: null };
        const current = buildCurrent(points);
        if (!current) {
          const missing = { notFound: true } as const;
          await writer.set(cacheKey, missing, NOT_FOUND_TTL);
          return { acquired: missing };
        }
        const hourly = points.slice(0, 48);
        const fields = Object.entries(marineFieldProducts(current, hourly)).map(
          ([field, product]) => {
            const pair = snapshotContributors(captured.service, captured[product]);
            return [
              field,
              field === "current.seaState" ? asModifiedContributors(pair) : pair,
            ] as const;
          },
        );
        const acquired: MarineForecast = {
          current,
          hourly,
          source: MARINE_SOURCES.service,
          marineRevision: MARINE_REVISION,
          fieldContributors: Object.fromEntries(fields),
          contributors: snapshotContributors(...fields.map(([, credits]) => credits)),
        };
        if (!parseMarineWeather({ ...acquired, location: { lat, lng } })) return { acquired: null };
        await writer.set(cacheKey, acquired, CACHE_TTL);
        return { acquired };
      },
      req.signal,
      (value) => !("acquired" in value),
    );
    const result = "acquired" in lookup ? lookup.acquired : lookup;
    if (!result || "notFound" in result) {
      if (!result) reply.header("Cache-Control", "no-store");
      reply.status(204).send(null);
      return;
    }
    // Requests sharing a model grid point still own their exact coordinates.
    const response = parseMarineWeather({ ...result, location: { lat, lng } });
    if (!response) {
      reply.header("Cache-Control", "no-store");
      reply.status(204).send(null);
      return;
    }
    reply.header("Cache-Control", "public, max-age=1800");
    reply.send(response);
  });
}
