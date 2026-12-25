import {
  type HttpClient,
  type Logger,
  tidePredictionWindow,
} from "@openmapx/integration-framework";
import type { MetReadings, TideEvent, WaterLevelReading } from "./types.js";

const DATA_API_URL = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
const FETCH_TIMEOUT_MS = 15_000;

interface DatagetterPredictionsResponse {
  predictions?: Array<{ t: string; v: string; type?: string }>;
  error?: { message?: string };
}

interface DatagetterWaterLevelResponse {
  data?: Array<{ t: string; v: string; s?: string; f?: string; q?: string }>;
  error?: { message?: string };
}

interface DatagetterMetResponse {
  data?: Array<{ t: string; v?: string; s?: string; d?: string; g?: string; f?: string }>;
  error?: { message?: string };
}

/** The predictions of a station from the start of `window`, in UTC. */
function predictionParams(
  stationId: string,
  interval: "hilo" | "30",
  { from, to }: { from: Date; to: Date },
): URLSearchParams {
  // A date without a time starts at midnight, so a later start adds its hours.
  const day = from.toISOString().slice(0, 10);
  return new URLSearchParams({
    station: stationId,
    product: "predictions",
    interval,
    begin_date: day.replaceAll("-", ""),
    range: String((to.getTime() - Date.parse(day)) / 3_600_000),
    datum: "MLLW",
    units: "english",
    time_zone: "gmt",
    format: "json",
    application: "OpenMapX",
  });
}

/** With `time_zone=gmt` NOAA writes UTC without saying so: "2026-12-24 08:19". */
function utcTime(stamp: string): string {
  return `${stamp.replace(" ", "T")}Z`;
}

/** One Data API answer, or null after a transport or HTTP failure, which `onError` hears about. */
async function getData<T>(
  http: HttpClient,
  params: URLSearchParams,
  onError?: (message: string) => void,
): Promise<T | null> {
  try {
    return await http.get<T>(`${DATA_API_URL}?${params.toString()}`, {
      timeoutMs: FETCH_TIMEOUT_MS,
    });
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Fetch the high and low tides of yesterday to tomorrow for a station from the
 * NOAA CO-OPS Data API. The client filters past events out.
 */
export async function fetchHighLowPredictions(
  http: HttpClient,
  stationId: string,
  log: Logger,
): Promise<TideEvent[] | null> {
  const params = predictionParams(stationId, "hilo", tidePredictionWindow("events"));

  const body = await getData<DatagetterPredictionsResponse>(http, params, (message) =>
    log.warn(`noaa-coops: predictions fetch failed for ${stationId}: ${message}`),
  );
  if (!body) return null;
  if (body.error?.message) {
    log.warn(`noaa-coops: predictions error for ${stationId}: ${body.error.message}`);
    return null;
  }
  return (body.predictions ?? [])
    .map((p) => ({
      time: utcTime(p.t),
      type: (p.type === "H" || p.type === "L" ? p.type : "H") as "H" | "L",
      valueFt: Number.parseFloat(p.v),
    }))
    .filter((e) => Number.isFinite(e.valueFt));
}

/**
 * Fetch a tide-prediction curve with a point every 30 minutes for charting.
 * Empty when the station has no curve, null when the request failed.
 */
export async function fetchTideCurve(
  http: HttpClient,
  stationId: string,
  log: Logger,
): Promise<TideEvent[] | null> {
  const params = predictionParams(stationId, "30", tidePredictionWindow("curve"));

  const body = await getData<DatagetterPredictionsResponse>(http, params, (message) =>
    log.warn(`noaa-coops: curve fetch failed for ${stationId}: ${message}`),
  );
  if (!body) return null;
  // NOAA answers a station without a curve with this message; anything else failed.
  if (body.error?.message) return /no predictions data/i.test(body.error.message) ? [] : null;
  return (body.predictions ?? [])
    .map((p) => ({
      time: utcTime(p.t),
      type: "H" as const,
      valueFt: Number.parseFloat(p.v),
    }))
    .filter((e) => Number.isFinite(e.valueFt));
}

/**
 * Latest 6-min observed water-level sample. NOAA returns `q=p` (preliminary)
 * for real-time data; verified values come in days later and carry `q=v`.
 * Surface the preliminary flag so the UI can warn users.
 */
export async function fetchLatestWaterLevel(
  http: HttpClient,
  stationId: string,
  log: Logger,
): Promise<WaterLevelReading | null> {
  const params = new URLSearchParams({
    station: stationId,
    product: "water_level",
    date: "latest",
    datum: "MLLW",
    units: "english",
    time_zone: "gmt",
    format: "json",
    application: "OpenMapX",
  });

  const body = await getData<DatagetterWaterLevelResponse>(http, params);
  if (!body) return null;
  if (body.error?.message) {
    log.debug?.(`noaa-coops: no water_level for ${stationId}: ${body.error.message}`);
    return null;
  }
  const latest = body.data?.[body.data.length - 1];
  if (!latest) return null;
  const v = Number.parseFloat(latest.v);
  if (!Number.isFinite(v)) return null;
  return {
    time: utcTime(latest.t),
    valueFt: v,
    quality: latest.q,
  };
}

/**
 * Met readings published by a subset of CO-OPS stations. NOAA exposes each
 * meteorological channel as a separate `product=`, so we fetch the latest
 * sample for each and merge into a single shape. Stations that don't
 * publish a given product return an error inside the JSON; we silently
 * drop those.
 */
export async function fetchLatestMet(
  http: HttpClient,
  stationId: string,
  log: Logger,
): Promise<MetReadings | null> {
  const products = ["wind", "air_pressure", "water_temperature", "air_temperature"] as const;

  const results = await Promise.all(
    products.map(async (product) => {
      const params = new URLSearchParams({
        station: stationId,
        product,
        date: "latest",
        units: "english",
        time_zone: "gmt",
        format: "json",
        application: "OpenMapX",
      });
      const body = await getData<DatagetterMetResponse>(http, params);
      if (!body || body.error?.message) return null;
      const latest = body.data?.[body.data.length - 1];
      if (!latest) return null;
      return { product, latest };
    }),
  );

  let result: MetReadings | null = null;
  for (const row of results) {
    if (!row) continue;
    result ??= {};
    if (row.latest.t) result.time = utcTime(row.latest.t);
    // Wind comes as a speed (`s`) where the other products have a value.
    const v = Number.parseFloat((row.product === "wind" ? row.latest.s : row.latest.v) ?? "");
    if (!Number.isFinite(v)) continue;
    switch (row.product) {
      case "wind":
        result.windKnots = v;
        if (row.latest.d) {
          const dir = Number.parseFloat(row.latest.d);
          if (Number.isFinite(dir)) result.windDirDeg = dir;
        }
        if (row.latest.g) {
          const gust = Number.parseFloat(row.latest.g);
          if (Number.isFinite(gust)) result.windGustKnots = gust;
        }
        break;
      case "air_pressure":
        result.pressureMb = v;
        break;
      case "water_temperature":
        result.waterTempF = v;
        break;
      case "air_temperature":
        result.airTempF = v;
        break;
    }
  }
  // Squelch unused-arg warning for the optional debug logger above.
  void log;
  return result;
}
