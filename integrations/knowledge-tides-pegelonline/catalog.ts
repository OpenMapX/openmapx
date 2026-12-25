import { USER_AGENT } from "@openmapx/core";
import type { HttpClient } from "@openmapx/integration-framework";

/** Every gauge with its characteristic values, which tell the tidal ones from the others. */
const STATION_LIST_URL =
  "https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations.json?timeseries=W&includeTimeseries=true&includeCharacteristicValues=true";
const TIMEOUT_MS = 20_000;
/** The list is about 1.2 MB. */
const MAX_BYTES = 4 * 1024 * 1024;

/** Waters with gauges by the open sea, where one stands for a longer stretch of coast. */
const SEA_WATERS = new Set<unknown>(["NORDSEE", "OSTSEE", "JADE"]);
/** Gauges along the tidal rivers stand close together. */
const RIVER_REACH_KM = 10;

/** A WSV Pegelonline gauge by the sea or on a tidal river. */
export interface PegelonlineCatalogStation {
  uuid: string;
  name: string;
  lat: number;
  lng: number;
  /** How far a river gauge speaks for the places around it. */
  reachKm?: number;
}

interface PegelStationRaw {
  uuid?: unknown;
  shortname?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  water?: { shortname?: unknown };
  timeseries?: Array<{ characteristicValues?: Array<{ shortname?: unknown }> }>;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Only a tidal gauge has a mean high tide ("mittleres Tidehochwasser"). */
const isTidal = (station: PegelStationRaw): boolean =>
  !!station.timeseries?.some((series) =>
    series.characteristicValues?.some((value) => value.shortname === "MThw"),
  );

/** Germany's Pegelonline gauges by the sea and on tidal rivers. A failed request rejects. */
export async function loadPegelonlineStations(
  http: HttpClient,
  signal?: AbortSignal,
): Promise<PegelonlineCatalogStation[]> {
  const raw = await http.get<unknown>(STATION_LIST_URL, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_BYTES,
    ...(signal ? { signal } : {}),
  });
  if (!Array.isArray(raw)) throw new Error("Pegelonline station list is not a list");
  const stations: PegelonlineCatalogStation[] = [];
  for (const entry of raw as PegelStationRaw[]) {
    if (typeof entry?.uuid !== "string" || !entry.uuid) continue;
    if (!finite(entry.latitude) || !finite(entry.longitude)) continue;
    const bySea = SEA_WATERS.has(entry.water?.shortname);
    if (!bySea && !isTidal(entry)) continue;
    const name =
      typeof entry.shortname === "string" ? entry.shortname.replace(/\s+/g, " ").trim() : "";
    stations.push({
      uuid: entry.uuid,
      name: name || entry.uuid,
      lat: entry.latitude,
      lng: entry.longitude,
      ...(bySea ? {} : { reachKm: RIVER_REACH_KM }),
    });
  }
  if (stations.length === 0) throw new Error("Pegelonline station list is empty");
  return stations;
}
