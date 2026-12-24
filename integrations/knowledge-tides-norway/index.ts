import { createPlace, type Place, USER_AGENT } from "@openmapx/core";
import {
  type ContributingRecord,
  captureCacheWriter,
  createTidesIntegration,
  type HttpClient,
  type IntegrationContext,
  resolveIntegrationContributors,
  snapshotContributors,
  type TideCurvePoint,
  type TideEvent,
  type TideStationResponse,
  withContributors,
} from "@openmapx/integration-framework";
import { loadKartverketStations } from "./catalog.js";

/**
 * Norwegian tide-prediction knowledge integration. Wraps Kartverket
 * Sehavnivå (https://vannstand.kartverket.no/tideapi.php), which publishes
 * tide predictions (PRE) and observations (OBS) for ~30 permanent stations
 * along Norway + Svalbard.
 *
 * Values are converted from centimeters to feet for the shared tide response
 * and stay above chart datum, the reference every request selects with
 * `refcode=CD`. The API form at https://vannstand.kartverket.no/tideapi_en.html
 * labels that choice "Chart datum" (alongside "Mean sea level" and "NN2000"),
 * and responses echo `<reflevelcode>CD</reflevelcode>`. Timestamps carry
 * their UTC offset, e.g. `time="2026-10-31T09:14:00+01:00"` with `dst=0`.
 *
 * Free + commercial use under NLOD 2.0.
 *
 * The place-resolver + `/tides` route shell (nearest-station lookup, per-day
 * `nearest:` cache, `{ notFound: true }` sentinel, `Cache-Control`) lives in
 * the shared `createTidesIntegration` factory; everything below is the
 * Kartverket-specific catalog/prediction handling.
 */
const BASE = "https://vannstand.kartverket.no/tideapi.php";
const FETCH_TIMEOUT_MS = 15_000;
const CATALOG_TTL = 7 * 24 * 60 * 60;
const TIDES_TTL = 6 * 60 * 60;
const MAX_STATION_DISTANCE_KM = 50; // Norway has only ~30 stations; widen the radius
const CM_TO_FT = 0.0328084;

export interface CachedStation extends ContributingRecord {
  code: string;
  name: string;
  lat: number;
  lng: number;
}

export function isoTimeFromKartverket(stamp: string): string {
  // Kartverket returns "2026-05-18T05:24:00+01:00" — keep the offset so the
  // place-panel parser picks the ISO branch in `parseLocalTime` and renders
  // the event in the user's browser-local zone. Dropping the offset made the
  // widget treat Norway-local numbers as the viewer's wall-clock, shifting
  // events by the user's UTC offset for anyone outside Norway.
  const [, iso] =
    stamp.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2}))/) ?? [];
  return iso ?? stamp;
}

/** The station list is a few KB and a 48 h curve a few tens of KB. */
const MAX_XML_BYTES = 2 * 1024 * 1024;

async function fetchText(http: HttpClient, url: string): Promise<string> {
  const res = await http.getText(url, {
    maxBytes: MAX_XML_BYTES,
    contentTypes: ["text/xml", "application/xml"],
    discardErrorBody: true,
    headers: { "User-Agent": USER_AGENT, Accept: "application/xml,text/xml,*/*" },
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (res.status !== 200) throw new Error(`Kartverket answered HTTP ${res.status}`);
  // Failures come with HTTP 200 too: `<error>Position outside area</error>`.
  const [, error] = /<error>([^<]*)/.exec(res.body) ?? [];
  if (error !== undefined) throw new Error(`Kartverket answered: ${error}`);
  return res.body;
}

async function loadStations(ctx: IntegrationContext): Promise<CachedStation[]> {
  const cached = await ctx.cache.get<CachedStation[]>("catalog:contributors-v1");
  if (cached?.length) return cached;
  const captured = resolveIntegrationContributors(ctx, ["kartverket-sehavniva"]);
  const writer = await captureCacheWriter(ctx.cache);

  const stations = await loadKartverketStations(ctx.http);
  const acquired = stations.map((station) => withContributors(station, captured));
  await writer.set("catalog:contributors-v1", acquired, CATALOG_TTL);
  return acquired;
}

function buildDateWindow(): { from: string; to: string } {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start.getTime() + 48 * 60 * 60 * 1000);
  return {
    from: start.toISOString().slice(0, 16),
    to: end.toISOString().slice(0, 16),
  };
}

export async function fetchHilo(http: HttpClient, station: CachedStation): Promise<TideEvent[]> {
  const { from, to } = buildDateWindow();
  const url =
    `${BASE}?lat=${station.lat}&lon=${station.lng}` +
    `&fromtime=${encodeURIComponent(from)}&totime=${encodeURIComponent(to)}` +
    `&datatype=TAB&refcode=CD&place=${encodeURIComponent(station.name)}` +
    `&lang=en&dst=0&tide_request=locationdata`;
  const xml = await fetchText(http, url);
  const events: TideEvent[] = [];
  // <waterlevel value="14.3" time="2026-05-18T05:24:00+01:00" flag="low"/>
  const re = /<waterlevel\s+value="([\d.-]+)"\s+time="([^"]+)"\s+flag="(high|low)"\s*\/>/g;
  for (const [, value = "", time = "", flag] of xml.matchAll(re)) {
    const cm = Number.parseFloat(value);
    if (!Number.isFinite(cm)) continue;
    events.push({
      time: isoTimeFromKartverket(time),
      type: flag === "high" ? "H" : "L",
      valueFt: Math.round(cm * CM_TO_FT * 100) / 100,
    });
  }
  return events;
}

export async function fetchCurve(
  http: HttpClient,
  station: CachedStation,
): Promise<TideCurvePoint[]> {
  const { from, to } = buildDateWindow();
  const url =
    `${BASE}?lat=${station.lat}&lon=${station.lng}` +
    `&fromtime=${encodeURIComponent(from)}&totime=${encodeURIComponent(to)}` +
    `&datatype=PRE&refcode=CD&place=${encodeURIComponent(station.name)}` +
    `&lang=en&interval=30&dst=0&tide_request=locationdata`;
  const xml = await fetchText(http, url);
  const curve: TideCurvePoint[] = [];
  const re = /<waterlevel\s+value="([\d.-]+)"\s+time="([^"]+)"\s+flag="pre"\s*\/>/g;
  for (const [, value = "", time = ""] of xml.matchAll(re)) {
    const cm = Number.parseFloat(value);
    if (!Number.isFinite(cm)) continue;
    curve.push({
      time: isoTimeFromKartverket(time),
      valueFt: Math.round(cm * CM_TO_FT * 100) / 100,
    });
  }
  return curve;
}

async function buildTidesResponse(
  ctx: IntegrationContext,
  station: CachedStation,
  onIncomplete: () => void,
): Promise<TideStationResponse | null> {
  const dayKey = new Date().toISOString().slice(0, 10);
  const cacheKey = `tides:height-source-v1:${station.code}:${dayKey}`;
  const cached = await ctx.cache.get<TideStationResponse>(cacheKey);
  if (cached) return cached;
  const captured = resolveIntegrationContributors(ctx, ["kartverket-sehavniva"]);
  const writer = await captureCacheWriter(ctx.cache);

  const [hilo, series] = await Promise.allSettled([
    fetchHilo(ctx.http, station),
    fetchCurve(ctx.http, station),
  ]);
  const events = hilo.status === "fulfilled" ? hilo.value : [];
  const curve = series.status === "fulfilled" ? series.value : [];
  const failure = [hilo, series].find((result) => result.status === "rejected");
  if (events.length === 0 && curve.length === 0) {
    if (failure) throw failure.reason;
    return null;
  }

  const result: TideStationResponse = {
    contributors: snapshotContributors(station.contributors ?? [], captured),
    fieldContributors: {
      station: snapshotContributors(station.contributors ?? []),
      events: snapshotContributors(captured),
      curve: snapshotContributors(captured),
    },
    station: {
      id: station.code,
      name: station.name,
      lat: station.lat,
      lng: station.lng,
    },
    events,
    curve,
    datum: "chart_datum",
    units: "english",
    timeZone: "iso_offset",
    heightSource: "prediction",
  };
  if (failure) onIncomplete();
  else await writer.set(cacheKey, result, TIDES_TTL);
  return result;
}

export function setup(ctx: IntegrationContext): void {
  createTidesIntegration<CachedStation>(ctx, {
    scheme: "kartverket",
    sourceId: "kartverket-sehavniva",
    loadStations,
    findStationById: (stations, id) => stations.find((s) => s.code === id),
    createPlace: (station): Place =>
      createPlace({
        primaryScheme: "kartverket",
        ids: { kartverket: station.code },
        name: station.name,
        contributors: snapshotContributors(station.contributors ?? []),
        address: "",
        countryCode: "no",
        coordinates: [station.lng, station.lat],
        category: "Tide Station",
        rawCategory: "marine/tide_station",
      }),
    buildTidesResponse,
    maxStationDistanceKm: MAX_STATION_DISTANCE_KM,
    nearestCacheTtl: TIDES_TTL,
    cacheControlMaxAge: 3600,
    unavailableMessage: "Tide predictions unavailable",
  });
}
