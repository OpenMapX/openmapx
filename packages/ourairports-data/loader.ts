import type {
  AirportFrequencyInfo,
  AirportNavaidInfo,
  AirportRunwayInfo,
  AirportType,
} from "@openmapx/core";
import type { HttpClient, Logger } from "@openmapx/integration-framework";
import { type BboxSpatialIndex, buildBboxIndex } from "./bboxIndex.js";
import { parseCsvRows, parseOptionalFloat, parseOptionalInt } from "./csv.js";
import { buildSearchIndex, type SearchIndex } from "./search.js";
import type { AirportRecord } from "./types.js";

const BASE_URL = "https://davidmegginson.github.io/ourairports-data";

const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_BACKOFF_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 60_000;
/** airports.csv, the largest file, is about 13 MB. */
const MAX_CSV_BYTES = 64 * 1024 * 1024;

const AIRPORT_TYPES = new Set<AirportType>([
  "balloonport",
  "closed_airport",
  "heliport",
  "large_airport",
  "medium_airport",
  "seaplane_base",
  "small_airport",
]);

/** Airport types eligible for the spatial fallback used by infra features. */
const SPATIAL_FALLBACK_TYPES = new Set<AirportType>([
  "large_airport",
  "medium_airport",
  "small_airport",
  "heliport",
  "seaplane_base",
]);

/**
 * Per-file conditional-GET state. When an upstream response carries an
 * `ETag` or `Last-Modified` header, we send the value back on the next
 * refresh and treat a 304 as "no change: reuse the previous body".
 */
interface ConditionalGet {
  etag?: string;
  lastModified?: string;
  body?: string;
}

export interface DataStore {
  byIata: Map<string, AirportRecord>;
  byIcao: Map<string, AirportRecord>;
  byIdent: Map<string, AirportRecord>;
  byGpsCode: Map<string, AirportRecord>;
  byLocalCode: Map<string, AirportRecord>;
  /**
   * Spatial index over real airport entities (aerodromes + heliports).
   * Bucketed by `${floor(lat)},${floor(lng)}` 1-degree cells. Lookup probes
   * the cell plus its 8 neighbours so airports near a bucket boundary are
   * found.
   */
  spatialBuckets: Map<string, AirportRecord[]>;
  /** Spatial grid index over all airports for fast bbox overlay queries. */
  bboxIndex: BboxSpatialIndex;
  /** All airport records: used by overlay bbox queries and search. */
  all: AirportRecord[];
  /** IATA / ICAO / name / keyword search index. */
  search: SearchIndex;
  loadedAt: number;
}

let store: DataStore | null = null;
let loadPromise: Promise<DataStore | null> | null = null;
let lastFailureAt = 0;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
/** Each live integration generation and the host client it loads with. */
const refreshOwners = new Map<symbol, HttpClient>();
/**
 * Conditional-GET state belongs to the client that fetched it, so a reloaded
 * generation starts afresh and a released one takes its bodies with it.
 */
const conditionalState = new WeakMap<HttpClient, Map<string, ConditionalGet>>();

/** The most recently registered live owner's client, which loads run with. */
function loaderClient(): HttpClient | undefined {
  let latest: HttpClient | undefined;
  for (const http of refreshOwners.values()) latest = http;
  return latest;
}

/**
 * Load the data with this generation's host client and keep it fresh until
 * every owner has called its release function. Lookups answer null until an
 * owner has registered.
 */
export function startBackgroundLoad(http: HttpClient, log: Logger): () => void {
  const owner = Symbol("ourairports-background-load-owner");
  refreshOwners.set(owner, http);
  void ensureLoaded(log);
  if (!refreshTimer) {
    refreshTimer = setInterval(() => {
      void ensureLoaded(log, /* force */ true);
    }, REFRESH_INTERVAL_MS);
    if (typeof refreshTimer.unref === "function") refreshTimer.unref();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refreshOwners.delete(owner);
    if (refreshOwners.size === 0) stopRefreshTimer();
  };
}

export function stopBackgroundLoad(): void {
  refreshOwners.clear();
  stopRefreshTimer();
}

function stopRefreshTimer(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * Return the currently-loaded store, awaiting a load if one isn't ready yet.
 * Idempotent: multiple callers can race and all get the same Promise.
 */
export async function getStore(log: Logger): Promise<DataStore | null> {
  return store ?? (await ensureLoaded(log));
}

async function ensureLoaded(log: Logger, force = false): Promise<DataStore | null> {
  if (store && !force && Date.now() - store.loadedAt < REFRESH_INTERVAL_MS) return store;
  if (loadPromise) return loadPromise;
  if (!force && lastFailureAt && Date.now() - lastFailureAt < RETRY_BACKOFF_MS) return store;
  const http = loaderClient();
  if (!http) return store;

  loadPromise = doLoad(http, log)
    .then((next) => {
      store = next;
      lastFailureAt = 0;
      return next;
    })
    .catch((err) => {
      // A load the host refused never reached the provider. Waiting would only
      // keep airports away for an hour after an administrator approves it.
      if (err?.code !== "HTTP_DESTINATION_REFUSED") lastFailureAt = Date.now();
      log.warn(
        `ourairports-data: failed to load CSV data: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return store;
    })
    .finally(() => {
      loadPromise = null;
    });

  return loadPromise;
}

async function doLoad(http: HttpClient, log: Logger): Promise<DataStore> {
  log.info("ourairports-data: fetching CSV dumps");
  const start = Date.now();

  const [airportsCsv, runwaysCsv, frequenciesCsv, navaidsCsv] = await Promise.all([
    fetchText(http, `${BASE_URL}/airports.csv`),
    fetchText(http, `${BASE_URL}/runways.csv`),
    fetchText(http, `${BASE_URL}/airport-frequencies.csv`),
    fetchText(http, `${BASE_URL}/navaids.csv`),
  ]);

  const runwaysByAirportId = new Map<number, AirportRunwayInfo[]>();
  let runwayCols: {
    airportRef: number;
    leIdent: number;
    heIdent: number;
    lengthFt: number;
    widthFt: number;
    surface: number;
    closed: number;
    lighted: number;
    leHeadingDegT: number;
  } | null = null;
  parseCsvRows(runwaysCsv, (fields, headers) => {
    if (!runwayCols) {
      runwayCols = {
        airportRef: headers.indexOf("airport_ref"),
        leIdent: headers.indexOf("le_ident"),
        heIdent: headers.indexOf("he_ident"),
        lengthFt: headers.indexOf("length_ft"),
        widthFt: headers.indexOf("width_ft"),
        surface: headers.indexOf("surface"),
        closed: headers.indexOf("closed"),
        lighted: headers.indexOf("lighted"),
        leHeadingDegT: headers.indexOf("le_heading_degT"),
      };
    }
    const airportId = parseOptionalInt(col(fields, runwayCols.airportRef));
    if (airportId === undefined) return;
    let list = runwaysByAirportId.get(airportId);
    if (!list) {
      list = [];
      runwaysByAirportId.set(airportId, list);
    }
    const le = col(fields, runwayCols.leIdent).trim();
    const he = col(fields, runwayCols.heIdent).trim();
    list.push({
      ident: le && he ? `${le}/${he}` : le || he || "?",
      lengthFt: parseOptionalInt(col(fields, runwayCols.lengthFt)),
      widthFt: parseOptionalInt(col(fields, runwayCols.widthFt)),
      surface: col(fields, runwayCols.surface).trim() || undefined,
      closed: col(fields, runwayCols.closed) === "1",
      lighted: col(fields, runwayCols.lighted) === "1",
      headingDegT: parseOptionalInt(col(fields, runwayCols.leHeadingDegT)),
    });
  });

  const frequenciesByAirportId = new Map<number, AirportFrequencyInfo[]>();
  let freqCols: {
    airportRef: number;
    type: number;
    description: number;
    frequencyMhz: number;
  } | null = null;
  parseCsvRows(frequenciesCsv, (fields, headers) => {
    if (!freqCols) {
      freqCols = {
        airportRef: headers.indexOf("airport_ref"),
        type: headers.indexOf("type"),
        description: headers.indexOf("description"),
        frequencyMhz: headers.indexOf("frequency_mhz"),
      };
    }
    const airportId = parseOptionalInt(col(fields, freqCols.airportRef));
    const freq = parseOptionalFloat(col(fields, freqCols.frequencyMhz));
    if (airportId === undefined || freq === undefined) return;
    let list = frequenciesByAirportId.get(airportId);
    if (!list) {
      list = [];
      frequenciesByAirportId.set(airportId, list);
    }
    list.push({
      type: col(fields, freqCols.type) || "UNKNOWN",
      description: col(fields, freqCols.description) || undefined,
      frequencyMhz: freq,
    });
  });

  // Navaids are keyed by associated_airport (ident), not airport_ref.
  const navaidsByIdent = new Map<string, AirportNavaidInfo[]>();
  let navaidCols: {
    associatedAirport: number;
    ident: number;
    name: number;
    type: number;
    frequencyKhz: number;
  } | null = null;
  parseCsvRows(navaidsCsv, (fields, headers) => {
    if (!navaidCols) {
      navaidCols = {
        associatedAirport: headers.indexOf("associated_airport"),
        ident: headers.indexOf("ident"),
        name: headers.indexOf("name"),
        type: headers.indexOf("type"),
        frequencyKhz: headers.indexOf("frequency_khz"),
      };
    }
    const ident = col(fields, navaidCols.associatedAirport).trim().toUpperCase();
    if (!ident) return;
    let list = navaidsByIdent.get(ident);
    if (!list) {
      list = [];
      navaidsByIdent.set(ident, list);
    }
    list.push({
      ident: col(fields, navaidCols.ident) || "?",
      name: col(fields, navaidCols.name) || undefined,
      type: col(fields, navaidCols.type) || "UNKNOWN",
      frequencyKhz: parseOptionalInt(col(fields, navaidCols.frequencyKhz)),
    });
  });

  const byIata = new Map<string, AirportRecord>();
  const byIcao = new Map<string, AirportRecord>();
  const byIdent = new Map<string, AirportRecord>();
  const byGpsCode = new Map<string, AirportRecord>();
  const byLocalCode = new Map<string, AirportRecord>();
  const spatialBuckets = new Map<string, AirportRecord[]>();
  const all: AirportRecord[] = [];

  let airportCols: {
    id: number;
    type: number;
    ident: number;
    lat: number;
    lng: number;
    name: number;
    iataCode: number;
    icaoCode: number;
    gpsCode: number;
    localCode: number;
    elevationFt: number;
    scheduledService: number;
    municipality: number;
    isoCountry: number;
    isoRegion: number;
    homeLink: number;
    wikipediaLink: number;
    continent: number;
    keywords: number;
  } | null = null;

  parseCsvRows(airportsCsv, (fields, headers) => {
    if (!airportCols) {
      airportCols = {
        id: headers.indexOf("id"),
        type: headers.indexOf("type"),
        ident: headers.indexOf("ident"),
        lat: headers.indexOf("latitude_deg"),
        lng: headers.indexOf("longitude_deg"),
        name: headers.indexOf("name"),
        iataCode: headers.indexOf("iata_code"),
        icaoCode: headers.indexOf("icao_code"),
        gpsCode: headers.indexOf("gps_code"),
        localCode: headers.indexOf("local_code"),
        elevationFt: headers.indexOf("elevation_ft"),
        scheduledService: headers.indexOf("scheduled_service"),
        municipality: headers.indexOf("municipality"),
        isoCountry: headers.indexOf("iso_country"),
        isoRegion: headers.indexOf("iso_region"),
        homeLink: headers.indexOf("home_link"),
        wikipediaLink: headers.indexOf("wikipedia_link"),
        continent: headers.indexOf("continent"),
        keywords: headers.indexOf("keywords"),
      };
    }

    const id = parseOptionalInt(col(fields, airportCols.id));
    if (id === undefined) return;
    const rawType = col(fields, airportCols.type);
    const type = AIRPORT_TYPES.has(rawType as AirportType)
      ? (rawType as AirportType)
      : "small_airport";
    const ident = col(fields, airportCols.ident).trim().toUpperCase();
    if (!ident) return;
    const lat = parseOptionalFloat(col(fields, airportCols.lat));
    const lng = parseOptionalFloat(col(fields, airportCols.lng));
    if (lat === undefined || lng === undefined) return;
    const name = col(fields, airportCols.name).trim();
    if (!name) return;

    const rawIata = col(fields, airportCols.iataCode);
    const rawIcao = col(fields, airportCols.icaoCode);
    const rawGps = col(fields, airportCols.gpsCode);
    const rawLocal = col(fields, airportCols.localCode);

    const record: AirportRecord = {
      id,
      ident,
      type,
      iata: rawIata ? rawIata.trim().toUpperCase() : undefined,
      icao: rawIcao ? rawIcao.trim().toUpperCase() : undefined,
      gpsCode: rawGps ? rawGps.trim().toUpperCase() : undefined,
      localCode: rawLocal ? rawLocal.trim().toUpperCase() : undefined,
      elevationFt: parseOptionalInt(col(fields, airportCols.elevationFt)),
      scheduledService: col(fields, airportCols.scheduledService).toLowerCase() === "yes",
      municipality: col(fields, airportCols.municipality) || undefined,
      isoCountry: col(fields, airportCols.isoCountry) || undefined,
      isoRegion: col(fields, airportCols.isoRegion) || undefined,
      homeLink: col(fields, airportCols.homeLink) || undefined,
      wikipediaLink: col(fields, airportCols.wikipediaLink) || undefined,
      runways: dedupeRunways(runwaysByAirportId.get(id)),
      frequencies: sortFrequencies(frequenciesByAirportId.get(id)),
      navaids: sortNavaids(navaidsByIdent.get(ident)),
      lat,
      lng,
      name,
      continent: col(fields, airportCols.continent) || undefined,
      keywords: col(fields, airportCols.keywords) || undefined,
    };

    byIdent.set(ident, record);
    if (record.iata) byIata.set(record.iata, record);
    if (record.icao) byIcao.set(record.icao, record);
    if (record.gpsCode) byGpsCode.set(record.gpsCode, record);
    if (record.localCode) byLocalCode.set(record.localCode, record);
    all.push(record);

    if (SPATIAL_FALLBACK_TYPES.has(type)) {
      const key = `${Math.floor(lat)},${Math.floor(lng)}`;
      const bucket = spatialBuckets.get(key);
      if (bucket) bucket.push(record);
      else spatialBuckets.set(key, [record]);
    }
  });

  const bboxIndex = buildBboxIndex(all);
  const search = buildSearchIndex(all);

  log.info(
    `ourairports-data: loaded ${byIdent.size} airports ` +
      `(${byIata.size} with IATA, ${byIcao.size} with ICAO) in ${Date.now() - start}ms`,
  );

  return {
    byIata,
    byIcao,
    byIdent,
    byGpsCode,
    byLocalCode,
    spatialBuckets,
    bboxIndex,
    all,
    search,
    loadedAt: Date.now(),
  };
}

function col(fields: readonly string[], index: number): string {
  return index >= 0 ? (fields[index] ?? "") : "";
}

function dedupeRunways(runways: AirportRunwayInfo[] | undefined): AirportRunwayInfo[] | undefined {
  if (!runways?.length) return undefined;
  // Show open runways first, then closed; preserve length-desc ordering within each.
  return [...runways].sort((a, b) => {
    if (a.closed !== b.closed) return a.closed ? 1 : -1;
    return (b.lengthFt ?? 0) - (a.lengthFt ?? 0);
  });
}

function sortFrequencies(
  freqs: AirportFrequencyInfo[] | undefined,
): AirportFrequencyInfo[] | undefined {
  if (!freqs?.length) return undefined;
  // Stable type order: tower/ground/clearance/atis on top, info channels later.
  const priority: Record<string, number> = {
    TWR: 1,
    GND: 2,
    CLD: 3,
    DEL: 3,
    APP: 4,
    ARR: 5,
    DEP: 6,
    CTAF: 7,
    UNICOM: 8,
    ATIS: 9,
    AWOS: 10,
    ASOS: 11,
    RMP: 12,
    RCO: 13,
    RDO: 14,
    ATF: 15,
  };
  return [...freqs].sort((a, b) => {
    const pa = priority[a.type] ?? 99;
    const pb = priority[b.type] ?? 99;
    if (pa !== pb) return pa - pb;
    return a.frequencyMhz - b.frequencyMhz;
  });
}

function sortNavaids(navaids: AirportNavaidInfo[] | undefined): AirportNavaidInfo[] | undefined {
  if (!navaids?.length) return undefined;
  return [...navaids].sort((a, b) => a.ident.localeCompare(b.ident));
}

/**
 * Fetch one CSV file with conditional-GET support. Sends `If-None-Match` and
 * `If-Modified-Since` from the previous response; if the server returns 304
 * (Not Modified) we reuse the previous body, which saves about 19 MB of
 * download per refresh when upstream is unchanged.
 */
async function fetchText(http: HttpClient, url: string): Promise<string> {
  let state = conditionalState.get(http);
  if (!state) {
    state = new Map();
    conditionalState.set(http, state);
  }
  const prior = state.get(url);
  const headers: Record<string, string> = {};
  if (prior?.etag) headers["If-None-Match"] = prior.etag;
  if (prior?.lastModified) headers["If-Modified-Since"] = prior.lastModified;

  const res = await http.getText(url, {
    maxBytes: MAX_CSV_BYTES,
    contentTypes: ["text/csv", "text/plain"],
    successStatuses: [200],
    discardErrorBody: true,
    responseHeaders: ["etag", "last-modified"],
    headers,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (res.status === 304 && prior?.body) return prior.body;
  if (res.status !== 200) throw new Error(`OurAirports CSV HTTP ${res.status}`);
  state.set(url, {
    etag: res.headers.etag,
    lastModified: res.headers["last-modified"],
    body: res.body,
  });
  return res.body;
}
