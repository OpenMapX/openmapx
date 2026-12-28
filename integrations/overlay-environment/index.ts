import { fetchJson } from "@openmapx/core";
import {
  type ContributingRecord,
  captureCacheWriter,
  dataSourceToAttribution,
  type IntegrationContext,
  type Logger,
  scalarQueries,
  snapshotContributors,
} from "@openmapx/integration-framework";

import manifest from "./manifest.json";

const supplierReceipt = (sourceId: string) =>
  snapshotContributors(
    manifest.dataSources.filter((s) => s.sourceId === sourceId).map(dataSourceToAttribution),
  );

const OPENSENSEMAP_RECEIPT = Object.freeze(supplierReceipt("opensensemap"));
const SENSOR_COMMUNITY_RECEIPT = Object.freeze(supplierReceipt("sensor-community"));

const FETCH_TIMEOUT_MS = 15_000;
/** openSenseMap describes every box in full; all of Germany is about 9 MB. */
const OPENSENSEMAP_MAX_BYTES = 32 * 1024 * 1024;
/** openSenseMap keeps the last reading of stations that stopped reporting years ago. */
const MAX_READING_AGE_MS = 3 * 60 * 60 * 1_000;
const STATION_CACHE_TTL = 600;
const MAX_IN_FLIGHT = 1_024;

type SensorType = "temperature" | "humidity" | "pm25" | "pm10" | "pressure" | "uv" | "noise";

interface SensorTypeInfo {
  /** The names stations on openSenseMap give this quantity, in lower case. */
  titles: string[];
  /** The unit of the colour scale. */
  unit: string;
  /** Matches the spellings of that unit, as {@link plainUnit} writes them. */
  acceptedUnits: RegExp;
  /** Values outside this range come from a broken or wrongly configured sensor. */
  range: [min: number, max: number];
}

const SENSOR_TYPES: Record<SensorType, SensorTypeInfo> = {
  temperature: {
    titles: [
      "temperatur",
      "temperature",
      "lufttemperatur",
      "außentemperatur",
      "temp",
      "air temperature",
    ],
    unit: "°C",
    // "�C" is a degree sign that lost its encoding.
    acceptedUnits: /^(?:[°o*\ufffd]|deg|grad)?c(?:elsius|elcius)?$|^c°$|^grad$/,
    range: [-60, 60],
  },
  humidity: {
    titles: [
      "rel. luftfeuchte",
      "luftfeuchte",
      "luftfeuchtigkeit",
      "rel. luftfeuchtigkeit",
      "relative luftfeuchtigkeit",
      "humidity",
      "relative humidity",
    ],
    unit: "%",
    acceptedUnits: /^[a-z.()]*%[a-z.()]*$/,
    range: [1, 100],
  },
  pm25: {
    titles: ["pm2.5", "pm 2.5", "pm25", "feinstaub pm2.5"],
    unit: "µg/m³",
    acceptedUnits: /^m?ug\/m3$/,
    range: [0, 1_000],
  },
  pm10: {
    titles: ["pm10", "pm 10", "feinstaub pm10"],
    unit: "µg/m³",
    acceptedUnits: /^m?ug\/m3$/,
    range: [0, 1_000],
  },
  pressure: {
    titles: [
      "luftdruck",
      "atm. luftdruck",
      "luftdruck absolut",
      "pressure",
      "air pressure",
      "barometric pressure",
    ],
    unit: "hPa",
    acceptedUnits: /^(?:h?pa|pascal|hektopascal|mb|m(?:illi)?bar)$/,
    range: [500, 1_100],
  },
  uv: {
    titles: ["uv-intensität", "uv intensity", "uv"],
    unit: "µW/cm²",
    acceptedUnits: /^uw\/cm2$/,
    range: [0, 10_000],
  },
  noise: {
    titles: ["lautstärke", "noise", "loudness", "schallpegel"],
    unit: "dB(A)",
    acceptedUnits: /^db(?:a|\(a\))?$/,
    range: [20, 140],
  },
};

const VALID_SENSOR_TYPES = new Set(Object.keys(SENSOR_TYPES));

const SENSOR_TYPE_BY_TITLE = new Map(
  (Object.keys(SENSOR_TYPES) as SensorType[]).flatMap((type) =>
    SENSOR_TYPES[type].titles.map((title) => [title, type] as const),
  ),
);

/** Station owners type units themselves: "µg/m³", "ug/m^3" and "μg / m3" are the same one. */
function plainUnit(unit: string): string {
  return unit.normalize("NFKC").toLowerCase().replace(/[\s^]/g, "").replaceAll("μ", "u");
}

/** The reading in the unit of its colour scale, or null when no working sensor reports it. */
function readingOnScale(type: SensorType, raw: string): number | null {
  const reported = Number.parseFloat(raw);
  // Pressure comes in hPa or in Pa, and stations mix up the two units.
  const value = type === "pressure" && reported > 2_000 ? reported / 100 : reported;
  const [min, max] = SENSOR_TYPES[type].range;
  return value >= min && value <= max ? Math.round(value * 100) / 100 : null;
}

// Sensor.Community hardware type(s) for each SensorType.
// null means Sensor.Community has no equivalent for that type.
const SC_TYPE_MAP: Record<SensorType, string[] | null> = {
  temperature: ["BME280", "DHT22"],
  humidity: ["BME280", "DHT22"],
  pm25: ["SDS011"],
  pm10: ["SDS011"],
  pressure: ["BME280", "BMP280", "BMP180"],
  uv: null,
  noise: ["DNMS (Laerm)"],
};

// Maps Sensor.Community value_type to our SensorType and its title.
// P1 = PM10, P2 = PM2.5.
const SC_VALUE_TYPE_MAP: Record<string, { sensorType: SensorType; title: string }> = {
  temperature: { sensorType: "temperature", title: "Temperature" },
  humidity: { sensorType: "humidity", title: "Humidity" },
  pressure: { sensorType: "pressure", title: "Pressure" },
  P1: { sensorType: "pm10", title: "PM10" },
  P2: { sensorType: "pm25", title: "PM2.5" },
  noise_LAeq: { sensorType: "noise", title: "Noise LAeq" },
};

// Distance threshold in degrees (~50m at mid-latitudes) for cross-provider deduplication
export const DEDUP_THRESHOLD_DEG = 0.00045;
// Spatial grid cell size (0.0005° = 1/2000° > DEDUP_THRESHOLD_DEG) guarantees any pair
// within DEDUP_THRESHOLD_DEG lands in the same or an immediately adjacent cell even under
// IEEE 754 rounding.
const DEDUP_CELLS_PER_DEG = 2_000;
const DEDUP_GRID_MAX_ABS_COORD = 360;
const DEDUP_CELL_OFFSET = 1_048_576; // 2^20 > 360 * 2000 + 1
const DEDUP_LNG_STRIDE = 2_097_152; // 2^21 > 2 * (360 * 2000 + 1)

interface OpenSenseMapBox {
  _id: string;
  name: string;
  currentLocation: { coordinates: [number, number] };
  lastMeasurementAt?: string;
  exposure: string;
  model?: string;
  sensors: {
    title: string;
    unit: string;
    sensorType: string;
    lastMeasurement?: { value: string; createdAt: string } | string;
  }[];
}

interface SensorCommunityEntry {
  id: number;
  /** UTC without a marker, such as "2026-12-27 18:17:43". */
  timestamp: string;
  location: {
    id: number;
    latitude: string;
    longitude: string;
    indoor: number;
    country: string;
    altitude: string;
    exact_location: number;
  };
  sensor: {
    id: number;
    pin: string;
    sensor_type: { id: number; name: string; manufacturer: string };
  };
  sensordatavalues: { value_type: string; value: string; id?: number }[];
}

interface SensorReading {
  title: string;
  /** Set where the title is this app's own word rather than the station's. */
  sensorType?: SensorType;
  value: number;
  unit: string;
}

interface Station extends ContributingRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  value: number;
  unit: string;
  sensorTitle: string;
  sensorType: string;
  lastUpdated: string;
  exposure: string;
  model: string;
  allSensors: SensorReading[];
}

/** What one provider returned and whether its requests succeeded. */
interface ProviderRead {
  stations: Station[];
  /** "skipped": provider has no data for this sensor; "partial": some of its requests failed. */
  outcome: "ok" | "partial" | "failed" | "skipped";
}

/** Cache cell step in degrees: the key and the upstream request both use this grid. */
const BBOX_STEP_TENTHS = 10;

interface Bbox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * The 0.1° grid box enclosing the request. The cache key names this box and
 * the upstream fetch asks for exactly it, so every viewport sharing a key is
 * served from the same complete area.
 */
function snapBboxOutward(south: number, west: number, north: number, east: number): Bbox {
  const down = (v: number) =>
    Number((Math.floor(v * BBOX_STEP_TENTHS) / BBOX_STEP_TENTHS).toFixed(1));
  const up = (v: number) => Number((Math.ceil(v * BBOX_STEP_TENTHS) / BBOX_STEP_TENTHS).toFixed(1));
  return {
    south: Math.max(-90, down(south)),
    west: down(west),
    north: Math.min(90, up(north)),
    east: up(east),
  };
}

function bboxKey(b: Bbox): string {
  return `${b.south.toFixed(1)},${b.west.toFixed(1)},${b.north.toFixed(1)},${b.east.toFixed(1)}`;
}

function inBbox(stations: Station[], s: number, w: number, n: number, e: number): Station[] {
  return stations.filter((st) => st.lat >= s && st.lat <= n && st.lng >= w && st.lng <= e);
}

export function setup(ctx: IntegrationContext): void {
  const inFlight = new Map<string, Promise<Station[]>>();
  let retired = false;
  ctx.onShutdown(async () => {
    retired = true;
    inFlight.clear();
  });

  ctx.registerRoute("GET", "/stations", async (req, reply) => {
    const {
      south = "",
      west = "",
      north = "",
      east = "",
      sensor,
      exposure,
    } = scalarQueries(req.query) as Record<string, string>;

    const s = Number.parseFloat(south);
    const w = Number.parseFloat(west);
    const n = Number.parseFloat(north);
    const e = Number.parseFloat(east);

    if ([s, w, n, e].some(Number.isNaN)) {
      reply.status(400).send({ error: "Invalid bbox coordinates" });
      return;
    }

    const sensorType = (sensor ?? "temperature") as SensorType;
    if (!VALID_SENSOR_TYPES.has(sensorType)) {
      reply.status(400).send({ error: "Invalid sensor type" });
      return;
    }

    const cell = snapBboxOutward(s, w, n, e);
    // v2: entries now hold the whole snapped cell; v1 entries held one caller's exact bbox.
    // v3: entries hold only checked readings; v2 entries held every value and unit as reported.
    const cacheKey = `env:contributors-v3:${sensorType}:${exposure ?? "outdoor"}:${bboxKey(cell)}`;
    const cached = await ctx.cache.get<Station[]>(cacheKey);
    if (cached) {
      reply.send(inBbox(cached, s, w, n, e));
      return;
    }

    try {
      let pending = inFlight.get(cacheKey);
      if (!pending) {
        const loadStations = async (): Promise<Station[]> => {
          const writer = await captureCacheWriter(ctx.cache);
          const log = ctx.log;
          const query = [
            cell.south,
            cell.west,
            cell.north,
            cell.east,
            sensorType,
            exposure,
            log,
          ] as const;
          const [osm, sc] = await Promise.all([
            fetchOpenSenseMap(...query),
            fetchSensorCommunity(...query).catch((err): ProviderRead => {
              log.warn("[overlay-environment] Sensor.Community answer unreadable: %s", err);
              return { stations: [], outcome: "failed" };
            }),
          ]);

          const attempted = [osm, sc].filter((r) => r.outcome !== "skipped");
          // Nothing back from failed providers is not "no stations": caching it would blank the overlay.
          if (attempted.every((r) => r.outcome === "failed")) {
            throw new Error("every sensor data source failed");
          }
          const stations = deduplicateStations(osm.stations, sc.stations);
          // A partial read is served but not shared, so the next request retries the failed provider.
          if (attempted.every((r) => r.outcome === "ok")) {
            await writer.set(cacheKey, stations, STATION_CACHE_TTL);
          }
          return stations;
        };

        if (!retired && inFlight.size < MAX_IN_FLIGHT) {
          const shared = loadStations().finally(() => {
            if (inFlight.get(cacheKey) === shared) {
              inFlight.delete(cacheKey);
            }
          });
          inFlight.set(cacheKey, shared);
          pending = shared;
        } else {
          pending = loadStations();
        }
      }

      const stations = await pending;
      reply.send(inBbox(stations, s, w, n, e));
    } catch (err) {
      ctx.log.error("[overlay-environment] Error fetching stations:", err);
      reply.status(502).send({ error: "Sensor data sources unavailable" });
    }
  });
}

async function fetchOpenSenseMap(
  s: number,
  w: number,
  n: number,
  e: number,
  sensorType: SensorType,
  exposure: string | undefined,
  log: Logger,
): Promise<ProviderRead> {
  try {
    // Only the full description of a box contains its sensors and their last readings.
    const url =
      `https://api.opensensemap.org/boxes?bbox=${w},${s},${e},${n}` +
      `&exposure=${exposure ?? "outdoor"}&format=json&full=true`;

    const boxes = await fetchJson<OpenSenseMapBox[]>(url, {
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: OPENSENSEMAP_MAX_BYTES,
      nullOnError: true,
    });
    if (!boxes) {
      log.warn("[overlay-environment] openSenseMap request failed");
      return { stations: [], outcome: "failed" };
    }

    const oldestReading = Date.now() - MAX_READING_AGE_MS;
    const stations: Station[] = [];

    for (const box of boxes) {
      const allSensors: SensorReading[] = [];
      let shown:
        | Pick<Station, "value" | "unit" | "sensorTitle" | "sensorType" | "lastUpdated">
        | undefined;

      for (const sensor of box.sensors ?? []) {
        const last = sensor.lastMeasurement;
        if (!last || typeof last === "string") continue;
        if (!(Date.parse(last.createdAt) >= oldestReading)) continue;

        const named = SENSOR_TYPE_BY_TITLE.get(sensor.title?.trim().toLowerCase());
        const type =
          named && SENSOR_TYPES[named].acceptedUnits.test(plainUnit(sensor.unit ?? ""))
            ? named
            : undefined;
        const value = type ? readingOnScale(type, last.value) : Number.parseFloat(last.value);
        if (value === null || Number.isNaN(value)) continue;

        const unit = type ? SENSOR_TYPES[type].unit : (sensor.unit ?? "");
        allSensors.push({ title: sensor.title, value, unit });
        if (type === sensorType) {
          shown ??= {
            value,
            unit,
            sensorTitle: sensor.title,
            sensorType: sensor.sensorType,
            lastUpdated: last.createdAt,
          };
        }
      }
      if (!shown) continue;

      stations.push({
        contributors: [...OPENSENSEMAP_RECEIPT],
        id: box._id,
        name: box.name,
        lat: box.currentLocation.coordinates[1],
        lng: box.currentLocation.coordinates[0],
        ...shown,
        exposure: box.exposure,
        model: box.model ?? "",
        allSensors,
      });
    }

    return { stations, outcome: "ok" };
  } catch (err) {
    log.warn("[overlay-environment] openSenseMap fetch failed: %s", err);
    return { stations: [], outcome: "failed" };
  }
}

async function fetchSensorCommunity(
  s: number,
  w: number,
  n: number,
  e: number,
  sensorType: SensorType,
  exposure: string | undefined,
  log: Logger,
): Promise<ProviderRead> {
  const hwTypes = SC_TYPE_MAP[sensorType];
  if (!hwTypes) return { stations: [], outcome: "skipped" };

  const stations: Station[] = [];
  const wantOutdoor = (exposure ?? "outdoor") === "outdoor";

  // Fetch each hardware type in parallel (usually 1-2 types per sensor)
  const fetches = hwTypes.map(async (hwType) => {
    try {
      // Sensor.Community bbox format: lat_sw,lon_sw,lat_ne,lon_ne
      const url =
        `https://data.sensor.community/airrohr/v1/filter/box=${s},${w},${n},${e}` +
        `&type=${encodeURIComponent(hwType)}`;

      const entries = await fetchJson<SensorCommunityEntry[]>(url, {
        timeoutMs: FETCH_TIMEOUT_MS,
        nullOnError: true,
      });
      if (!entries) {
        log.warn("[overlay-environment] Sensor.Community request failed for %s", hwType);
        return null;
      }
      return entries;
    } catch (err) {
      log.warn("[overlay-environment] Sensor.Community fetch failed for %s: %s", hwType, err);
      return null;
    }
  });

  const results = await Promise.all(fetches);
  const succeeded = results.filter((entries) => entries !== null);
  const outcome: ProviderRead["outcome"] =
    succeeded.length === 0 ? "failed" : succeeded.length < results.length ? "partial" : "ok";

  // Group entries by location ID — multiple hardware sensors at the same
  // location produce separate entries; we merge them into one station.
  const byLocation = new Map<number, SensorCommunityEntry[]>();
  for (const entries of succeeded) {
    for (const entry of entries) {
      if (wantOutdoor && entry.location.indoor === 1) continue;

      const existing = byLocation.get(entry.location.id);
      if (existing) {
        existing.push(entry);
      } else {
        byLocation.set(entry.location.id, [entry]);
      }
    }
  }

  for (const [locId, entries] of byLocation) {
    const [first] = entries;
    if (!first) continue;
    const loc = first.location;
    const lat = Number.parseFloat(loc.latitude);
    const lng = Number.parseFloat(loc.longitude);
    if (Number.isNaN(lat) || Number.isNaN(lng)) continue;

    // Each sensor appears once per report of the last five minutes: the newest reading counts.
    entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    const readings = new Map<SensorType, SensorReading>();
    let source = first;
    for (const entry of entries) {
      for (const sv of entry.sensordatavalues) {
        const mapping = SC_VALUE_TYPE_MAP[sv.value_type];
        if (!mapping || readings.has(mapping.sensorType)) continue;
        const value = readingOnScale(mapping.sensorType, sv.value);
        if (value === null) continue;
        readings.set(mapping.sensorType, {
          ...mapping,
          value,
          unit: SENSOR_TYPES[mapping.sensorType].unit,
        });
        if (mapping.sensorType === sensorType) source = entry;
      }
    }
    const shown = readings.get(sensorType);
    if (!shown) continue;

    const hardware = source.sensor.sensor_type.name;
    stations.push({
      contributors: [...SENSOR_COMMUNITY_RECEIPT],
      id: `sc-${locId}`,
      name: `Sensor.Community #${source.sensor.id}`,
      lat,
      lng,
      value: shown.value,
      unit: shown.unit,
      sensorTitle: shown.title,
      sensorType: hardware,
      lastUpdated: `${source.timestamp.replace(" ", "T")}Z`,
      exposure: loc.indoor === 0 ? "outdoor" : "indoor",
      model: `Sensor.Community ${hardware}`,
      allSensors: [...readings.values()],
    });
  }

  return { stations, outcome };
}

function dedupCellKey(latCell: number, lngCell: number): number {
  return (latCell + DEDUP_CELL_OFFSET) * DEDUP_LNG_STRIDE + (lngCell + DEDUP_CELL_OFFSET);
}

function isWithinDedupGrid(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= DEDUP_GRID_MAX_ABS_COORD &&
    Math.abs(lng) <= DEDUP_GRID_MAX_ABS_COORD
  );
}

export function deduplicateStations<T extends { lat: number; lng: number }>(
  osmStations: readonly T[],
  scStations: readonly T[],
): T[] {
  // openSenseMap stations take priority; remove Sensor.Community stations
  // that are within ~50m of an openSenseMap station (many SC stations
  // also report to openSenseMap, so this avoids cross-provider duplicates).
  if (osmStations.length === 0) return [...scStations];
  if (scStations.length === 0) return [...osmStations];

  const grid = new Map<number, T[]>();
  const overflow: T[] = [];

  for (let i = 0; i < osmStations.length; i++) {
    const osm = osmStations[i];
    if (!osm) continue;
    if (!isWithinDedupGrid(osm.lat, osm.lng)) {
      overflow.push(osm);
      continue;
    }
    const key = dedupCellKey(
      Math.floor(osm.lat * DEDUP_CELLS_PER_DEG),
      Math.floor(osm.lng * DEDUP_CELLS_PER_DEG),
    );
    const bucket = grid.get(key);
    if (bucket) {
      bucket.push(osm);
    } else {
      grid.set(key, [osm]);
    }
  }

  const merged: T[] = [...osmStations];

  for (let i = 0; i < scStations.length; i++) {
    const sc = scStations[i];
    if (!sc) continue;
    if (!Number.isFinite(sc.lat) || !Number.isFinite(sc.lng)) {
      merged.push(sc);
      continue;
    }

    let isDuplicate = false;
    if (
      Math.abs(sc.lat) > DEDUP_GRID_MAX_ABS_COORD ||
      Math.abs(sc.lng) > DEDUP_GRID_MAX_ABS_COORD
    ) {
      for (let j = 0; j < osmStations.length; j++) {
        const osm = osmStations[j];
        if (
          osm &&
          Math.abs(osm.lat - sc.lat) < DEDUP_THRESHOLD_DEG &&
          Math.abs(osm.lng - sc.lng) < DEDUP_THRESHOLD_DEG
        ) {
          isDuplicate = true;
          break;
        }
      }
    } else {
      const baseLat = Math.floor(sc.lat * DEDUP_CELLS_PER_DEG);
      const baseLng = Math.floor(sc.lng * DEDUP_CELLS_PER_DEG);
      outer: for (let dLat = -1; dLat <= 1; dLat++) {
        const rowBase = (baseLat + dLat + DEDUP_CELL_OFFSET) * DEDUP_LNG_STRIDE + DEDUP_CELL_OFFSET;
        for (let dLng = -1; dLng <= 1; dLng++) {
          const bucket = grid.get(rowBase + baseLng + dLng);
          if (!bucket) continue;
          for (let j = 0; j < bucket.length; j++) {
            const osm = bucket[j];
            if (
              osm &&
              Math.abs(osm.lat - sc.lat) < DEDUP_THRESHOLD_DEG &&
              Math.abs(osm.lng - sc.lng) < DEDUP_THRESHOLD_DEG
            ) {
              isDuplicate = true;
              break outer;
            }
          }
        }
      }
      if (!isDuplicate && overflow.length > 0) {
        for (let j = 0; j < overflow.length; j++) {
          const osm = overflow[j];
          if (
            osm &&
            Math.abs(osm.lat - sc.lat) < DEDUP_THRESHOLD_DEG &&
            Math.abs(osm.lng - sc.lng) < DEDUP_THRESHOLD_DEG
          ) {
            isDuplicate = true;
            break;
          }
        }
      }
    }

    if (!isDuplicate) {
      merged.push(sc);
    }
  }

  return merged;
}
