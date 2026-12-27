import {
  type BoundingBox,
  bboxAroundPoint,
  createPlace,
  getOsmQueryEngineState,
  type OverpassResponse,
  overpassQuery,
  snapBboxOutward,
} from "@openmapx/core";
import {
  type BoundingBoxLimits,
  captureCacheWriter,
  clampViewportBoundingBox,
  type IntegrationContext,
  scalarQueries,
  serializeContributors,
  snapshotContributors,
} from "@openmapx/integration-framework";
import {
  createTileProxyHandler,
  tileBoundsWebMercator,
  type WebMercatorTileCoordinates,
} from "@openmapx/integration-framework/tile-proxy";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import type { ContributingRecord } from "@openmapx/mobility-core/contributors";
import {
  loadStations as loadNoaaStations,
  type NoaaStationCatalog,
  type NoaaStationType,
} from "@openmapx/noaa-coops-data";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { type HarborCollection, harborCollection } from "./harbors";
import {
  buildHarborFacilitiesQuery,
  buildHarborsQuery,
  HARBOR_FACILITIES_RADIUS_METRES,
} from "./query.js";
import {
  dedupTideStations,
  loadAllTideStations,
  type MergedTideStation,
  stationContributors,
  type TideNetwork,
  type TideStationCapability,
} from "./stations";

const FETCH_TIMEOUT_MS = 15_000;
const SEAMARK_CACHE_TTL = 24 * 60 * 60; // 24h — OpenSeaMap tiles refresh daily
const DEPTH_CONTOUR_CACHE_TTL = 7 * 24 * 60 * 60; // 7d — contour data is very stable
const DEPTH_RELIEF_CACHE_TTL = 30 * 24 * 60 * 60; // 30d — GEBCO updates yearly
const NOAA_CACHE_TTL = 7 * 24 * 60 * 60; // 7d — NOAA updates charts weekly
const HARBORS_CACHE_TTL = 6 * 60 * 60; // 6h — harbours rarely change
const HARBOR_FACILITIES_CACHE_TTL = 24 * 60 * 60; // 24h — facilities are static
/** Beyond a large screen at the lowest zoom that shows harbours. */
const HARBORS_BBOX_LIMITS: BoundingBoxLimits = {
  maxLatitudeSpan: 6,
  maxLongitudeSpan: 8,
  maxArea: 24,
};
/** Harbours are asked for and kept in boxes of 0.1°, so a small pan finds them again. */
const HARBORS_CELLS_PER_DEGREE = 10;

const NOAA_WMS_LAYER = "0"; // Default NOAAChartDisplay MapServer layer.

const STATIONS_CACHE_TTL = 7 * 24 * 60 * 60; // 7d — matches the catalog refresh window
const MERGED_CATALOG_MEM_TTL_MS = 15 * 60 * 1000; // 15m generation-scoped in-memory freshness
/** A network that is down is asked again after a minute, not on every move of the map. */
const INCOMPLETE_CATALOG_MEM_TTL_MS = 60 * 1000;
const MAX_STATION_FEATURES = 3000;
const GRID_CELL_DEG = 4;
const GRID_LAT_CELLS = 45; // 180 / 4
const GRID_LNG_CELLS = 90; // 360 / 4
const GRID_LINEAR_SCAN_CELL_THRESHOLD = 128;

const NOAA_STATION_TYPES = new Set<NoaaStationType>([
  "tide-predictions",
  "water-level",
  "currents",
  "currents-predictions",
]);

/** Rank for marker styling — tide stations rank highest. */
const _STATION_TYPE_RANK: Record<NoaaStationType, number> = {
  "tide-predictions": 0,
  "water-level": 1,
  currents: 2,
  "currents-predictions": 3,
};

/**
 * GeoJSON properties shape for the merged multi-network station feed.
 *
 * `network` lets the click handler pick the right place scheme
 * (`coops`, `ca-iwls`, `kartverket`, `pegel`, `ioc`) and lets the
 * legend color markers by network.
 */
interface StationFeatureProperties {
  _mapAttributions?: string;
  network: TideNetwork;
  id: string;
  name: string;
  /** Two-letter country code, when known. */
  country?: string;
  /** Primary capability the marker advertises. */
  primaryType: TideStationCapability;
  hasTide: boolean;
  hasWaterLevel: boolean;
  hasCurrents: boolean;
  /** Render priority — tide > water-level > currents. */
  rank: number;
}

type StationFeature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: StationFeatureProperties;
};

interface StationFeatureCollection {
  type: "FeatureCollection";
  features: StationFeature[];
  /** Set when a network did not answer, so its stations are missing. */
  partial?: true;
}

const CAPABILITY_RANK: Record<TideStationCapability, number> = {
  "tide-predictions": 0,
  "water-level": 1,
  currents: 2,
};

const CAPABILITY_BIT: Record<TideStationCapability, number> = {
  "tide-predictions": 1 << 0,
  "water-level": 1 << 1,
  currents: 1 << 2,
};

const NETWORK_BIT: Record<TideNetwork, number> = {
  noaa: 1 << 0,
  "ca-iwls": 1 << 1,
  kartverket: 1 << 2,
  pegel: 1 << 3,
  ioc: 1 << 4,
};

type ContributorList = NonNullable<ContributingRecord["contributors"]>;

function plainEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!plainEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if (protoA !== protoB || (protoA !== Object.prototype && protoA !== null)) return false;
  const keysA = Object.getOwnPropertyNames(a);
  const keysB = Object.getOwnPropertyNames(b);
  if (keysA.length !== keysB.length) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !plainEqual(objA[key], objB[key])) return false;
  }
  return true;
}

interface ContributorMemoEntry {
  raw: ContributorList;
  canonical: ReturnType<typeof snapshotContributors>;
  serialized?: string;
}

interface ContributorMemoizer {
  snapshot(raw: ContributorList): ReturnType<typeof snapshotContributors>;
  serialize(raw: ContributorList): string;
}

const MAX_MEMOIZED_CONTRIBUTORS = 16;

function createContributorMemoizer(): ContributorMemoizer {
  let last: ContributorMemoEntry | undefined;
  const entries: ContributorMemoEntry[] = [];
  const emptySerialized = serializeContributors([]);

  const findOrCreate = (raw: ContributorList): ContributorMemoEntry => {
    if (last !== undefined && (raw === last.raw || plainEqual(raw, last.raw))) {
      return last;
    }
    for (const entry of entries) {
      if (raw === entry.raw || plainEqual(raw, entry.raw)) {
        last = entry;
        return entry;
      }
    }
    const entry: ContributorMemoEntry = {
      raw,
      canonical: snapshotContributors(raw),
    };
    last = entry;
    if (entries.length < MAX_MEMOIZED_CONTRIBUTORS) {
      entries.push(entry);
    }
    return entry;
  };

  return {
    snapshot(raw) {
      if (Array.isArray(raw) && raw.length === 0) return [];
      return findOrCreate(raw).canonical.slice();
    },
    serialize(raw) {
      if (Array.isArray(raw) && raw.length === 0) return emptySerialized;
      const entry = findOrCreate(raw);
      if (entry.serialized === undefined) {
        entry.serialized = serializeContributors(entry.canonical);
      }
      return entry.serialized;
    },
  };
}

interface StationSpatialIndex {
  readonly count: number;
  readonly lats: Float64Array;
  readonly lngs: Float64Array;
  readonly typeMasks: Uint8Array;
  readonly networkBits: Uint8Array;
  /** Pre-built GeoJSON feature per station, or `null` when the station has no capability. */
  readonly features: ReadonlyArray<StationFeature | null>;
  /** 2D 4°×4° grid cells storing station indices in strictly ascending `NETWORK_RANK` order. */
  readonly cells: ReadonlyArray<number[] | undefined>;
}

function latToCell(lat: number): number {
  const c = Math.floor((lat + 90) / GRID_CELL_DEG);
  return c < 0 ? 0 : c >= GRID_LAT_CELLS ? GRID_LAT_CELLS - 1 : c;
}

function lngToCell(lng: number): number {
  const c = Math.floor((lng + 180) / GRID_CELL_DEG);
  return c < 0 ? 0 : c >= GRID_LNG_CELLS ? GRID_LNG_CELLS - 1 : c;
}

function buildStationSpatialIndex(
  merged: MergedTideStation[],
  memo: ContributorMemoizer,
): StationSpatialIndex {
  const count = merged.length;
  const lats = new Float64Array(count);
  const lngs = new Float64Array(count);
  const typeMasks = new Uint8Array(count);
  const networkBits = new Uint8Array(count);
  const features: Array<StationFeature | null> = new Array(count);
  const cells: Array<number[] | undefined> = new Array(GRID_LAT_CELLS * GRID_LNG_CELLS);

  for (let i = 0; i < count; i++) {
    const s = merged[i];
    if (s === undefined) continue;
    lats[i] = s.lat;
    lngs[i] = s.lng;
    networkBits[i] = NETWORK_BIT[s.network];

    let mask = 0;
    let firstType: TideStationCapability | undefined;
    let primaryType: TideStationCapability | undefined;
    for (const t of s.types) {
      mask |= CAPABILITY_BIT[t];
      if (firstType === undefined) {
        firstType = t;
        primaryType = t;
      } else if (primaryType !== undefined && CAPABILITY_RANK[t] < CAPABILITY_RANK[primaryType]) {
        primaryType = t;
      }
    }
    typeMasks[i] = mask;

    if (primaryType === undefined) {
      features[i] = null;
    } else {
      features[i] = {
        type: "Feature",
        geometry: { type: "Point", coordinates: [s.lng, s.lat] },
        properties: {
          _mapAttributions: memo.serialize(s.contributors ?? []),
          network: s.network,
          id: s.id,
          name: s.name,
          country: s.country,
          // `state` kept undefined for non-NOAA networks; the NOAA-specific
          // attribution surface checks for its presence.
          primaryType,
          hasTide: (mask & CAPABILITY_BIT["tide-predictions"]) !== 0,
          hasWaterLevel: (mask & CAPABILITY_BIT["water-level"]) !== 0,
          hasCurrents: (mask & CAPABILITY_BIT.currents) !== 0,
          rank: CAPABILITY_RANK[primaryType],
        },
      };
    }

    const cellIdx = latToCell(s.lat) * GRID_LNG_CELLS + lngToCell(s.lng);
    const bucket = cells[cellIdx];
    if (bucket !== undefined) bucket.push(i);
    else cells[cellIdx] = [i];
  }

  return { count, lats, lngs, typeMasks, networkBits, features, cells };
}

function queryStationSpatialIndex(
  index: StationSpatialIndex,
  bbox: { west: number; south: number; east: number; north: number },
  typeMask: number,
  networkMask: number,
): StationFeatureCollection {
  const { west, south, east, north } = bbox;
  if (west > east || index.count === 0) {
    return { type: "FeatureCollection", features: [] };
  }

  const { lats, lngs, typeMasks, networkBits, features, cells } = index;
  const minRow = latToCell(south);
  const maxRow = latToCell(north);
  const minCol = lngToCell(west);
  const maxCol = lngToCell(east);
  const cellCount = (maxRow - minRow + 1) * (maxCol - minCol + 1);

  if (cellCount > GRID_LINEAR_SCAN_CELL_THRESHOLD) {
    const out: StationFeature[] = [];
    let matched = 0;
    for (let i = 0; i < index.count; i++) {
      const lng = lngs[i];
      if (lng === undefined || lng < west || lng > east) continue;
      const lat = lats[i];
      if (lat === undefined || lat < south || lat > north) continue;
      if (typeMask !== 0 && ((typeMasks[i] ?? 0) & typeMask) === 0) continue;
      if (networkMask !== 0 && ((networkBits[i] ?? 0) & networkMask) === 0) continue;
      const feature = features[i];
      if (feature !== null && feature !== undefined) out.push(feature);
      matched += 1;
      if (matched === MAX_STATION_FEATURES) break;
    }
    return { type: "FeatureCollection", features: out };
  }

  const matchedIndices: number[] = [];
  let contributingCells = 0;
  for (let row = minRow; row <= maxRow; row++) {
    const rowOffset = row * GRID_LNG_CELLS;
    for (let col = minCol; col <= maxCol; col++) {
      const bucket = cells[rowOffset + col];
      if (bucket === undefined) continue;
      const before = matchedIndices.length;
      for (const idx of bucket) {
        const lng = lngs[idx];
        if (lng === undefined || lng < west || lng > east) continue;
        const lat = lats[idx];
        if (lat === undefined || lat < south || lat > north) continue;
        if (typeMask !== 0 && ((typeMasks[idx] ?? 0) & typeMask) === 0) continue;
        if (networkMask !== 0 && ((networkBits[idx] ?? 0) & networkMask) === 0) continue;
        matchedIndices.push(idx);
      }
      if (matchedIndices.length > before) contributingCells += 1;
    }
  }

  if (matchedIndices.length === 0) {
    return { type: "FeatureCollection", features: [] };
  }

  let ordered: ArrayLike<number> = matchedIndices;
  if (contributingCells > 1 && matchedIndices.length > 1) {
    const typed = Int32Array.from(matchedIndices);
    typed.sort();
    ordered = typed;
  }

  const limit = Math.min(ordered.length, MAX_STATION_FEATURES);
  const out: StationFeature[] = [];
  for (let i = 0; i < limit; i++) {
    const idx = ordered[i];
    if (idx === undefined) continue;
    const feature = features[idx];
    if (feature !== null && feature !== undefined) out.push(feature);
  }
  return { type: "FeatureCollection", features: out };
}

function parseStationTypes(raw: string | undefined): NoaaStationType[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim() as NoaaStationType)
    .filter((s) => NOAA_STATION_TYPES.has(s));
  return list.length > 0 ? list : undefined;
}

interface HarborFacility {
  osmId: string;
  seamarkType: string;
  name?: string;
  lat: number;
  lng: number;
  tags: Record<string, string>;
}

/** WMS 1.1.1 names the projection `srs`; 1.3.0 names it `crs`. */
function wmsTileUrl(
  base: string,
  tile: WebMercatorTileCoordinates,
  params: { version: "1.1.1" | "1.3.0"; layers: string; format: string; transparent: boolean },
): string {
  const [minX, minY, maxX, maxY] = tileBoundsWebMercator(tile);
  const url = new URL(base);
  url.searchParams.set("service", "WMS");
  url.searchParams.set("version", params.version);
  url.searchParams.set("request", "GetMap");
  url.searchParams.set("layers", params.layers);
  url.searchParams.set("styles", "");
  url.searchParams.set(params.version === "1.1.1" ? "srs" : "crs", "EPSG:3857");
  url.searchParams.set("bbox", `${minX},${minY},${maxX},${maxY}`);
  url.searchParams.set("width", "256");
  url.searchParams.set("height", "256");
  url.searchParams.set("format", params.format);
  if (params.transparent) url.searchParams.set("transparent", "TRUE");
  return url.toString();
}

/** Asks the local OSM query engine. An answer it had to cut short is a failure. */
async function queryLocalOsm(
  query: string,
  area: BoundingBox,
  signal?: AbortSignal,
): Promise<OverpassResponse> {
  const answer = await overpassQuery(query, { localOnly: true, area, signal });
  // Overpass reports a timeout or memory limit with a 200 and a `remark`.
  if (answer.remark) throw new Error(answer.remark);
  return answer;
}

/** Seamark facilities around a position. Only a complete answer is worth keeping for a day. */
async function fetchHarborFacilities(
  lat: number,
  lng: number,
  signal?: AbortSignal,
): Promise<{ facilities: HarborFacility[]; complete: boolean }> {
  const { engines, selectionVerified } = getOsmQueryEngineState();
  if (engines.length === 0) return { facilities: [], complete: selectionVerified };
  let data: OverpassResponse;
  try {
    const area = bboxAroundPoint([lng, lat], HARBOR_FACILITIES_RADIUS_METRES);
    data = await queryLocalOsm(buildHarborFacilitiesQuery(lat, lng), area, signal);
  } catch {
    return { facilities: [], complete: false };
  }
  const facilities: HarborFacility[] = [];
  for (const el of data.elements) {
    if (el.type !== "node") continue;
    const tags = el.tags ?? {};
    const seamarkType = tags["seamark:type"] ?? "";
    facilities.push({
      osmId: `node/${el.id}`,
      seamarkType,
      name: tags.name ?? tags["seamark:name"],
      lat: el.lat,
      lng: el.lon,
      tags,
    });
  }
  // The engine's data may end within the area.
  return { facilities, complete: !data.partial };
}

export function setup(ctx: IntegrationContext): void {
  const seamarkBase =
    (ctx.config.seamarkTileBase as string | undefined)?.replace(/\/$/, "") ??
    "https://tiles.openseamap.org/seamark";
  const depthWmsUrl =
    (ctx.config.depthWmsUrl as string | undefined) ??
    "https://depth.openseamap.org/geoserver/openseamap/wms";
  const gebcoWmsUrl =
    (ctx.config.gebcoWmsUrl as string | undefined) ?? "https://wms.gebco.net/mapserv";
  const noaaWmsUrl =
    (ctx.config.noaaWmsUrl as string | undefined) ??
    "https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer/exts/MaritimeChartService/WMSServer";
  const kartverketWmsUrl =
    (ctx.config.kartverketWmsUrl as string | undefined) ??
    "https://wms.geonorge.no/skwms1/wms.sjokartraster2";
  const kartverketLayer = (ctx.config.kartverketLayer as string | undefined) ?? "all";

  const tileProxy = (
    label: string,
    url: (tile: WebMercatorTileCoordinates) => string,
    cache: { key: (tile: WebMercatorTileCoordinates) => string; ttlSeconds: number },
    cacheControl: string,
    fallbackContentType = "image/png",
  ) =>
    createTileProxyHandler(ctx, {
      kind: "raster",
      label,
      url,
      ySuffix: ".png",
      timeoutMs: FETCH_TIMEOUT_MS,
      fallbackContentType,
      cacheControl,
      cache,
    });

  ctx.registerRoute(
    "GET",
    "/seamark/:z/:x/:y",
    tileProxy(
      "Seamark tile",
      ({ z, x, y }) => `${seamarkBase}/${z}/${x}/${y}.png`,
      { key: ({ z, x, y }) => `seamark:${z}:${x}:${y}`, ttlSeconds: SEAMARK_CACHE_TTL },
      "public, max-age=86400, s-maxage=86400",
    ),
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute(
    "GET",
    "/depth/contour/:z/:x/:y",
    tileProxy(
      "Depth contour tile",
      (tile) =>
        wmsTileUrl(depthWmsUrl, tile, {
          version: "1.1.1",
          layers: "openseamap:contour,openseamap:contour2",
          format: "image/png",
          transparent: true,
        }),
      { key: ({ z, x, y }) => `depth:contour:${z}:${x}:${y}`, ttlSeconds: DEPTH_CONTOUR_CACHE_TTL },
      "public, max-age=604800, s-maxage=604800",
    ),
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute(
    "GET",
    "/depth/relief/:z/:x/:y",
    tileProxy(
      "GEBCO relief tile",
      (tile) =>
        wmsTileUrl(gebcoWmsUrl, tile, {
          version: "1.3.0",
          layers: "GEBCO_LATEST",
          format: "image/jpeg",
          transparent: false,
        }),
      { key: ({ z, x, y }) => `depth:relief:${z}:${x}:${y}`, ttlSeconds: DEPTH_RELIEF_CACHE_TTL },
      "public, max-age=2592000, s-maxage=2592000",
      "image/jpeg",
    ),
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute(
    "GET",
    "/noaa/:z/:x/:y",
    tileProxy(
      "NOAA chart tile",
      (tile) =>
        wmsTileUrl(noaaWmsUrl, tile, {
          version: "1.3.0",
          layers: NOAA_WMS_LAYER,
          format: "image/png",
          transparent: true,
        }),
      { key: ({ z, x, y }) => `noaa:${z}:${x}:${y}`, ttlSeconds: NOAA_CACHE_TTL },
      "public, max-age=604800, s-maxage=604800",
    ),
    { rateLimitTier: "tile" },
  );

  // Kartverket Sjøkart 2 (Norway): free and commercial use under NLOD 2.0.
  // Coverage: Norway and Svalbard.
  ctx.registerRoute(
    "GET",
    "/charts/no/:z/:x/:y",
    tileProxy(
      "Kartverket chart tile",
      (tile) =>
        wmsTileUrl(kartverketWmsUrl, tile, {
          version: "1.3.0",
          layers: kartverketLayer,
          format: "image/png",
          transparent: true,
        }),
      { key: ({ z, x, y }) => `charts:no:${z}:${x}:${y}`, ttlSeconds: NOAA_CACHE_TTL },
      "public, max-age=604800, s-maxage=604800",
    ),
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute("GET", "/harbors", async (req, reply) => {
    const { west, south, east, north } = scalarQueries(req.query);
    const viewport = clampViewportBoundingBox({ west, south, east, north }, HARBORS_BBOX_LIMITS);
    if (!viewport) {
      reply.status(400).send({ error: "Invalid bbox" });
      return;
    }
    const [w, s, e, n] = viewport;
    const area = snapBboxOutward(
      { south: s, west: w, north: n, east: e },
      HARBORS_CELLS_PER_DEGREE,
    );
    const cacheKey = `harbors:osm-v1:${area.south},${area.west},${area.north},${area.east}`;
    const cached = await ctx.cache.get<HarborCollection>(cacheKey);
    if (cached) {
      reply.header("Cache-Control", "public, max-age=1800");
      reply.send(cached);
      return;
    }

    const writer = await captureCacheWriter(ctx.cache);
    let collection: HarborCollection;
    try {
      collection = harborCollection(await queryLocalOsm(buildHarborsQuery(area), area, req.signal));
    } catch {
      reply.status(502).send({ error: "Harbour query failed" });
      return;
    }
    if (!collection.partial) await writer.set(cacheKey, collection, HARBORS_CACHE_TTL);
    reply.header("Cache-Control", collection.partial ? "no-store" : "public, max-age=1800");
    reply.send(collection);
  });

  ctx.registerRoute("GET", "/harbor-facilities", async (req, reply) => {
    const lat = Number.parseFloat(scalarQueries(req.query).lat ?? "");
    const lng = Number.parseFloat(scalarQueries(req.query).lng ?? "");
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      reply.status(400).send({ error: "Missing or invalid lat/lng" });
      return;
    }

    const queryLat = Math.round(lat * 10_000) / 10_000;
    const queryLng = Math.round(lng * 10_000) / 10_000;
    const cacheKey = `harbor:facilities-v1:${queryLat},${queryLng}`;
    let facilities = await ctx.cache.get<HarborFacility[]>(cacheKey);
    let complete = true;
    if (!facilities) {
      const writer = await captureCacheWriter(ctx.cache);
      ({ facilities, complete } = await fetchHarborFacilities(queryLat, queryLng, req.signal));
      // A failed or partial lookup would hide the facilities for the whole TTL.
      if (complete) await writer.set(cacheKey, facilities, HARBOR_FACILITIES_CACHE_TTL);
    }

    reply.header("Cache-Control", complete ? "public, max-age=3600" : "no-store");
    reply.send({
      facilities,
      contributors: snapshotContributors(facilities.length ? [OPENSTREETMAP_ATTRIBUTION] : []),
    });
  });

  // Generation-scoped in-memory merged station catalog with singleflight
  // coalescing. A merge missing a network is kept only briefly, so recovery is
  // observed soon.
  interface MergedCatalog {
    index: StationSpatialIndex;
    complete: boolean;
  }
  let localCatalogCacheAvailable = !ctx.cache.onInvalidate;
  let catalogEpoch = 0;
  let cachedMergedCatalog: (MergedCatalog & { expiresAt: number }) | null = null;
  let inFlightMergedCatalog: { epoch: number; promise: Promise<MergedCatalog> } | null = null;

  const freshMergedCatalog = (): MergedCatalog | null =>
    localCatalogCacheAvailable &&
    cachedMergedCatalog !== null &&
    Date.now() < cachedMergedCatalog.expiresAt
      ? cachedMergedCatalog
      : null;

  const clearMergedCatalog = () => {
    catalogEpoch += 1;
    cachedMergedCatalog = null;
    inFlightMergedCatalog = null;
  };

  const unsubscribeCatalogInvalidation = ctx.cache.onInvalidate?.(({ available }) => {
    localCatalogCacheAvailable = available;
    clearMergedCatalog();
  });

  ctx.onShutdown(async () => {
    localCatalogCacheAvailable = false;
    clearMergedCatalog();
    unsubscribeCatalogInvalidation?.();
  });

  const loadMergedCatalog = async (): Promise<MergedCatalog> => {
    const fresh = freshMergedCatalog();
    if (fresh) return fresh;

    if (inFlightMergedCatalog !== null && inFlightMergedCatalog.epoch === catalogEpoch) {
      return inFlightMergedCatalog.promise;
    }

    const loadEpoch = catalogEpoch;
    const promise = (async () => {
      // Load NOAA via the existing typed loader; load non-NOAA networks via the
      // merger module. Each catalog is Redis-cached for 7d behind its own key.
      const [noaa, extra] = await Promise.all([
        loadNoaaStations(
          ctx.http,
          ctx.cache,
          ctx.log,
          undefined,
          stationContributors("noaa"),
        ).catch(
          (): NoaaStationCatalog => ({
            stations: [],
            unavailable: ["tide-predictions", "water-level", "currents-predictions"],
          }),
        ),
        loadAllTideStations(ctx.http, ctx.cache, ctx.log).catch(
          (): { stations: MergedTideStation[]; unavailable: TideNetwork[] } => ({
            stations: [],
            unavailable: ["ioc", "ca-iwls", "kartverket", "pegel"],
          }),
        ),
      ]);
      const complete = noaa.unavailable.length === 0 && extra.unavailable.length === 0;
      const memo = createContributorMemoizer();

      // Normalise NOAA into the shared shape, then dedup across all networks.
      const noaaMerged: MergedTideStation[] = noaa.stations.map((s) => {
        const types: TideStationCapability[] = [];
        if (s.types.includes("tide-predictions")) types.push("tide-predictions");
        if (s.types.includes("water-level")) types.push("water-level");
        if (s.types.includes("currents") || s.types.includes("currents-predictions")) {
          types.push("currents");
        }
        return {
          contributors: memo.snapshot(s.contributors ?? []),
          network: "noaa",
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng,
          types: types.length ? types : ["water-level"],
          country: "US",
        };
      });

      const merged = dedupTideStations([...noaaMerged, ...extra.stations]);
      const index = buildStationSpatialIndex(merged, memo);

      if (localCatalogCacheAvailable && loadEpoch === catalogEpoch) {
        cachedMergedCatalog = {
          index,
          complete,
          expiresAt:
            Date.now() + (complete ? MERGED_CATALOG_MEM_TTL_MS : INCOMPLETE_CATALOG_MEM_TTL_MS),
        };
      }
      return { index, complete };
    })().finally(() => {
      if (inFlightMergedCatalog?.promise === promise) {
        inFlightMergedCatalog = null;
      }
    });

    inFlightMergedCatalog = { epoch: loadEpoch, promise };
    return promise;
  };

  // Tide / water-level / currents stations (viewport GeoJSON)
  //
  // Merges five networks server-side: NOAA CO-OPS (US), DFO IWLS (Canada),
  // Kartverket Sehavnivå (Norway), WSV Pegelonline (Germany coastal),
  // IOC Sea Level Monitoring (global).
  // Stations within 500 m are deduped, keeping the higher-ranked network so
  // we don't double-render Halifax (NOAA + IWLS overlap) or Helgoland
  // (Pegel + IOC overlap). Each marker carries its `network` so the click
  // handler can route to the matching place-resolver scheme.
  //
  // Query params:
  //   `west`, `south`, `east`, `north` — bbox (required)
  //   `types` — `tide-predictions,water-level,currents` filter (optional)
  //   `networks` — `noaa,ca-iwls,...` filter (optional; defaults to all)
  ctx.registerRoute("GET", "/stations", async (req, reply) => {
    const west = Number.parseFloat(scalarQueries(req.query).west ?? "");
    const south = Number.parseFloat(scalarQueries(req.query).south ?? "");
    const east = Number.parseFloat(scalarQueries(req.query).east ?? "");
    const north = Number.parseFloat(scalarQueries(req.query).north ?? "");
    if (
      !Number.isFinite(west) ||
      !Number.isFinite(south) ||
      !Number.isFinite(east) ||
      !Number.isFinite(north)
    ) {
      reply.status(400).send({ error: "west/south/east/north must be valid numbers" });
      return;
    }
    if (south < -90 || north > 90 || south > north) {
      reply.status(400).send({ error: "Invalid south/north range" });
      return;
    }

    const typeFilter = parseStationTypes(scalarQueries(req.query).types);
    const networkFilter = parseNetworks(scalarQueries(req.query).networks);
    const typeMask = computeTypeFilterMask(typeFilter);
    const networkMask = computeNetworkFilterMask(networkFilter);

    const answer = ({ index, complete }: MergedCatalog): StationFeatureCollection => {
      const collection = queryStationSpatialIndex(
        index,
        { west, south, east, north },
        typeMask,
        networkMask,
      );
      reply.header("Cache-Control", complete ? "public, max-age=3600" : "no-store");
      reply.send(complete ? collection : { ...collection, partial: true });
      return collection;
    };

    const fresh = freshMergedCatalog();
    if (fresh?.complete) {
      answer(fresh);
      return;
    }

    const k4 = (n: number) => Math.round(n * 10000) / 10000;
    const cacheKey = [
      "stations:bbox-merged-contributors-v3",
      k4(west),
      k4(south),
      k4(east),
      k4(north),
      typeFilter?.join("|") ?? "*",
      networkFilter?.join("|") ?? "*",
    ].join(":");

    const cached = await ctx.cache.get<StationFeatureCollection>(cacheKey);
    if (cached) {
      reply.header("Cache-Control", "public, max-age=3600");
      reply.send(cached);
      return;
    }

    const writer = await captureCacheWriter(ctx.cache);
    const catalog = await loadMergedCatalog();
    const collection = answer(catalog);
    // An answer missing a network would hide its stations for the whole TTL.
    if (catalog.complete) await writer.set(cacheKey, collection, STATIONS_CACHE_TTL);
  });

  // (Helpers for the route handler above)
  function noaaTypeToCapability(t: NoaaStationType): TideStationCapability | null {
    if (t === "tide-predictions") return "tide-predictions";
    if (t === "water-level") return "water-level";
    if (t === "currents" || t === "currents-predictions") return "currents";
    return null;
  }

  function computeTypeFilterMask(types: NoaaStationType[] | undefined): number {
    if (!types) return 0;
    let mask = 0;
    for (const t of types) {
      const cap = noaaTypeToCapability(t);
      if (cap !== null) mask |= CAPABILITY_BIT[cap];
    }
    return mask;
  }

  function computeNetworkFilterMask(networks: TideNetwork[] | undefined): number {
    if (!networks) return 0;
    let mask = 0;
    for (const n of networks) {
      mask |= NETWORK_BIT[n];
    }
    return mask;
  }

  function parseNetworks(raw: string | undefined): TideNetwork[] | undefined {
    if (!raw) return undefined;
    const allowed: TideNetwork[] = ["noaa", "ca-iwls", "kartverket", "pegel", "ioc"];
    const out = raw
      .split(",")
      .map((s) => s.trim() as TideNetwork)
      .filter((s) => allowed.includes(s));
    return out.length ? out : undefined;
  }

  // Harbours were once OpenSeaMap's own records, and saved places and shared
  // links still name them. Only the position that came with the id is known.
  registerPlaceResolver("openseamap-harbour", async (value, resolveCtx) => {
    const id = value.replace(/:.*/s, "").trim();
    if (!id) return null;
    const lat = resolveCtx.lat;
    const lng = resolveCtx.lng;
    if (lat === undefined || lng === undefined) return null;
    return createPlace({
      primaryScheme: "openseamap-harbour",
      ids: { "openseamap-harbour": id },
      name: `Harbour ${id}`,
      address: "",
      coordinates: [lng, lat],
      category: "Harbour",
      rawCategory: "nautical/harbour",
    });
  });
}
