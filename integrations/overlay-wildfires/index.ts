import type { BBox, DataSourcePartialReason } from "@openmapx/core";
import {
  createHazardsOrchestrator,
  type HostIntegrationContext,
  providerHealth,
  type RouteHandler,
  scalarQueries,
  snapshotContributors,
} from "@openmapx/integration-framework";
import type { FirePixel, NaturalHazard } from "@openmapx/mobility-core/hazards";
import {
  densityCellDeg,
  HOTSPOT_POINTS_MIN_ZOOM,
  normalizeViewport,
  perimeterSimplifyDeg,
} from "./bounds.js";
import {
  FIRMS_FETCHED_AT_HEADER,
  FIRMS_SOURCES_HEADER,
  FIRMS_STALE_HEADER,
  FIRMS_TRUNCATED_HEADER,
} from "./firms-response.js";
import type {
  EffisProperties,
  FireDensityCollection,
  FireDensityFeature,
  FireFeature,
  FireFeatureCollection,
  FirmsDayRange,
  FirmsInstrument,
  NifcProperties,
  NoaaSmokeProperties,
  NormalizedViewport,
  WildfireFeatureCollection,
  WildfireProvider,
} from "./types.js";

const WORLD: BBox = [-180, -90, 180, 90];
const DAY_MS = 86_400_000;
const ACRES_TO_HECTARES = 0.40468564224;
const DAY_RANGES: readonly FirmsDayRange[] = [1, 2, 3];
const INSTRUMENTS: readonly FirmsInstrument[] = ["viirs", "modis", "slstr"];
/** The most detections one view loads; the response says when there were more. */
const HOTSPOT_LIMIT = 20_000;
/**
 * A density read of more cells than this is refused: the view is too large for its zoom. A
 * full screen holds far fewer; the margin covers large displays.
 */
const MAX_DENSITY_CELLS = 200_000;
const HOTSPOT_TTL_S = 300;
const LAYER_TTL_S: Record<WildfireProvider, number> = {
  nifc: 300,
  effis: 1_800,
  "noaa-hms": 600,
};
const UNAVAILABLE_CODE: Record<WildfireProvider, string> = {
  nifc: "NIFC_UNAVAILABLE",
  effis: "EFFIS_UNAVAILABLE",
  "noaa-hms": "NOAA_HMS_UNAVAILABLE",
};

type RouteReply = Parameters<RouteHandler>[1];

function cacheControl(ttlSeconds: number): string {
  return `public, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`;
}

function badRequest(reply: RouteReply, message: string) {
  reply.header("Cache-Control", "no-store");
  return reply.status(400).send({ error: message });
}

type Contributor = ReturnType<typeof snapshotContributors>[number];
type ContributorSnapshotter = (contributors: readonly Contributor[]) => Contributor[];

interface SnapshotTrieNode {
  result?: readonly Contributor[];
  children?: Map<unknown, SnapshotTrieNode>;
}

/**
 * Per-response contributor snapshotter. Memoizes `snapshotContributors` within
 * one batch by receipt identity and array reference, returning a detached
 * shallow copy of frozen receipts for each feature.
 */
function createBatchContributorSnapshotter(): ContributorSnapshotter {
  const bySingle = new Map<unknown, readonly Contributor[]>();
  const byRef = new Map<readonly Contributor[], readonly Contributor[]>();
  const trieRoot: SnapshotTrieNode = {};

  return (contributors) => {
    const len = contributors.length;
    if (len === 0) return [];
    if (len === 1) {
      const single = contributors[0];
      let snapped = bySingle.get(single);
      if (snapped === undefined) {
        snapped = snapshotContributors(contributors);
        bySingle.set(single, snapped);
      }
      return snapped.slice();
    }
    let snapped = byRef.get(contributors);
    if (snapped === undefined) {
      let node = trieRoot;
      for (const entry of contributors) {
        let children = node.children;
        if (!children) {
          children = new Map();
          node.children = children;
        }
        let next = children.get(entry);
        if (!next) {
          next = {};
          children.set(entry, next);
        }
        node = next;
      }
      if (node.result === undefined) {
        node.result = snapshotContributors(contributors);
      }
      snapped = node.result;
      byRef.set(contributors, snapped);
    }
    return snapped.slice();
  };
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parse2Digits(s: string, offset: number): number {
  const a = s.charCodeAt(offset) - 48;
  const b = s.charCodeAt(offset + 1) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9) return -1;
  return a * 10 + b;
}

function parse4Digits(s: string, offset: number): number {
  const hi = parse2Digits(s, offset);
  const lo = parse2Digits(s, offset + 2);
  if (hi < 0 || lo < 0) return -1;
  return hi * 100 + lo;
}

function is3Digits(s: string, offset: number): boolean {
  const a = s.charCodeAt(offset) - 48;
  const b = s.charCodeAt(offset + 1) - 48;
  const c = s.charCodeAt(offset + 2) - 48;
  return a >= 0 && a <= 9 && b >= 0 && b <= 9 && c >= 0 && c <= 9;
}

function isValidUtcDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const maxDay =
    month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

/** True when `value` is a strictly valid `YYYY-MM-DDTHH:MM:SS(.sss)?Z` UTC timestamp. */
function isStandardUtcIso(value: string): boolean {
  const len = value.length;
  if (len !== 24 && len !== 20) return false;
  if (
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58
  ) {
    return false;
  }
  if (len === 20) {
    if (value.charCodeAt(19) !== 90) return false;
  } else if (value.charCodeAt(19) !== 46 || value.charCodeAt(23) !== 90 || !is3Digits(value, 20)) {
    return false;
  }
  const year = parse4Digits(value, 0);
  const month = parse2Digits(value, 5);
  const day = parse2Digits(value, 8);
  const hour = parse2Digits(value, 11);
  const minute = parse2Digits(value, 14);
  const second = parse2Digits(value, 17);
  return (
    year >= 0 &&
    isValidUtcDate(year, month, day) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

/** A UTC instant in the canonical form the web validators accept; undefined when unreadable. */
function canonicalInstant(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (isStandardUtcIso(value)) {
    return value.length === 24 ? value : `${value.slice(0, 19)}.000Z`;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function bboxOf(view: NormalizedViewport): BBox {
  return [view.west, view.south, view.east, view.north];
}

function viewKey(view: NormalizedViewport): string {
  return `${view.west}:${view.south}:${view.east}:${view.north}`;
}

/** Cells a box touches, counting a box across the antimeridian as its two halves. */
function cellCount(view: NormalizedViewport, cellDeg: number): number {
  const span = (lo: number, hi: number) => Math.floor(hi / cellDeg) - Math.floor(lo / cellDeg) + 1;
  const columns =
    view.west <= view.east
      ? span(view.west, view.east)
      : span(view.west, 180) + span(-180, view.east);
  return columns * span(view.south, view.north);
}

/**
 * The confidence in the instrument's own terms: VIIRS's and SLSTR's class, MODIS's percentage.
 * SLSTR's class is its verdict; its percentage does not follow it.
 */
function confidenceLabel(pixel: FirePixel): string | null {
  if (pixel.instrument !== "modis") return pixel.confidence?.level ?? null;
  const percent = pixel.confidence?.percent;
  return percent !== undefined && Number.isInteger(percent) && percent >= 0 && percent <= 100
    ? String(percent)
    : null;
}

/** A hotspot feature before its age is known: the age is taken when it is served. */
type AgelessFireFeature = Omit<FireFeature, "properties"> & {
  properties: Omit<FireFeature["properties"], "ageMs">;
};

/** The detection as a hotspot feature; null when its time is unreadable. */
function pixelToFeature(
  pixel: FirePixel,
  snapshot: ContributorSnapshotter,
): AgelessFireFeature | null {
  let acqDate: string;
  let acqTime: string;
  const rawObserved = pixel.observedAt;
  if (isStandardUtcIso(rawObserved)) {
    acqDate = rawObserved.slice(0, 10);
    acqTime = `${rawObserved.slice(11, 13)}${rawObserved.slice(14, 16)}`;
  } else {
    const observed = canonicalInstant(rawObserved);
    if (observed === undefined) return null;
    acqDate = observed.slice(0, 10);
    acqTime = `${observed.slice(11, 13)}${observed.slice(14, 16)}`;
  }
  const [longitude, latitude] = pixel.point;
  const properties: AgelessFireFeature["properties"] = {
    latitude,
    longitude,
    brightness: pixel.brightnessK ?? null,
    frp: pixel.frpMW,
    confidence: confidenceLabel(pixel),
    satellite: pixel.satellite ?? null,
    acqDate,
    acqTime,
    dayNight: pixel.dayNight === "day" ? "D" : pixel.dayNight === "night" ? "N" : null,
    instrument: pixel.instrument,
    sources: pixel.sources.slice(),
  };
  if (pixel.contributors !== undefined) {
    properties.contributors = snapshot(pixel.contributors);
  }
  return {
    type: "Feature",
    id: pixel.id,
    geometry: { type: "Point", coordinates: [longitude, latitude] },
    properties,
  };
}

interface HotspotRead {
  features: AgelessFireFeature[];
  sources: string[];
  fetchedAt: string;
  partial?: DataSourcePartialReason;
}

/** The acquisition instant of a hotspot, in epoch milliseconds. */
function acquiredAtMs(acqDate: string, acqTime: string): number {
  if (
    acqDate.length === 10 &&
    acqTime.length === 4 &&
    acqDate.charCodeAt(4) === 45 &&
    acqDate.charCodeAt(7) === 45
  ) {
    const year = parse4Digits(acqDate, 0);
    const month = parse2Digits(acqDate, 5);
    const day = parse2Digits(acqDate, 8);
    const hour = parse2Digits(acqTime, 0);
    const minute = parse2Digits(acqTime, 2);
    if (
      year >= 100 &&
      isValidUtcDate(year, month, day) &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59
    ) {
      return Date.UTC(year, month - 1, day, hour, minute, 0);
    }
  }
  return Date.parse(`${acqDate}T${acqTime.slice(0, 2)}:${acqTime.slice(2)}:00Z`);
}

const hotspotReadTimes = new WeakMap<
  HotspotRead,
  { featuresRef: AgelessFireFeature[]; length: number; acquiredAtMs: Float64Array }
>();

function getHotspotAcquiredAtMs(read: HotspotRead): Float64Array {
  const features = read.features;
  const len = features.length;
  const cached = hotspotReadTimes.get(read);
  if (cached && cached.featuresRef === features && cached.length === len) {
    return cached.acquiredAtMs;
  }
  const times = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const feature = features[i];
    if (feature) {
      times[i] = acquiredAtMs(feature.properties.acqDate, feature.properties.acqTime);
    }
  }
  hotspotReadTimes.set(read, { featuresRef: features, length: len, acquiredAtMs: times });
  return times;
}

function withAge(read: HotspotRead): FireFeatureCollection {
  const now = Date.now();
  const sourceFeatures = read.features;
  const len = sourceFeatures.length;
  const times = getHotspotAcquiredAtMs(read);
  const features = new Array<FireFeature>(len);
  for (let i = 0; i < len; i++) {
    const feature = sourceFeatures[i];
    const acquired = times[i];
    if (!feature || acquired === undefined) continue;
    features[i] = {
      type: feature.type,
      id: feature.id,
      geometry: feature.geometry,
      properties: { ...feature.properties, ageMs: now - acquired },
    };
  }
  return {
    type: "FeatureCollection",
    features,
  };
}

function nifcFeature(
  hazard: NaturalHazard,
  snapshot: ContributorSnapshotter,
): GeoJSON.Feature | null {
  if (hazard.geometry.type !== "Polygon" && hazard.geometry.type !== "MultiPolygon") return null;
  const id = `nifc:${hazard.id}`;
  const properties: NifcProperties = {
    id,
    kind: "reported-perimeter",
    provider: hazard.sources[0] ?? "",
    name: hazard.name ?? hazard.headline ?? "",
  };
  if (hazard.areaHa !== undefined) properties.areaAcres = hazard.areaHa / ACRES_TO_HECTARES;
  const observedAt = canonicalInstant(hazard.perimeterAt);
  if (observedAt) properties.observedAt = observedAt;
  const updatedAt = canonicalInstant(hazard.updatedAt);
  if (updatedAt) properties.updatedAt = updatedAt;
  const discoveredAt = canonicalInstant(hazard.discoveredAt);
  if (discoveredAt) properties.discoveredAt = discoveredAt;
  if (hazard.containmentPct !== undefined) properties.containmentPercent = hazard.containmentPct;
  if (hazard.region) properties.region = hazard.region;
  if (hazard.ignitionCause) properties.cause = hazard.ignitionCause;
  return {
    type: "Feature",
    id,
    geometry: hazard.geometry,
    properties: {
      ...properties,
      sources: hazard.sources.slice(),
      ...(hazard.contributors === undefined ? {} : { contributors: snapshot(hazard.contributors) }),
    },
  };
}

function effisFeature(
  hazard: NaturalHazard,
  snapshot: ContributorSnapshotter,
): GeoJSON.Feature | null {
  if (hazard.geometry.type !== "Polygon" && hazard.geometry.type !== "MultiPolygon") return null;
  const id = `effis:${hazard.id}`;
  const properties: EffisProperties = {
    id,
    kind: "satellite-burned-area",
    provider: hazard.sources[0] ?? "",
  };
  const detectedAt = canonicalInstant(hazard.start);
  if (detectedAt) properties.detectedAt = detectedAt;
  const updatedAt = canonicalInstant(hazard.updatedAt);
  if (updatedAt) properties.updatedAt = updatedAt;
  if (hazard.country) properties.countryCode = hazard.country;
  if (hazard.region) properties.region = hazard.region;
  if (hazard.locality) properties.locality = hazard.locality;
  if (hazard.areaHa !== undefined) properties.areaHectares = hazard.areaHa;
  return {
    type: "Feature",
    id,
    geometry: hazard.geometry,
    properties: {
      ...properties,
      sources: hazard.sources.slice(),
      ...(hazard.contributors === undefined ? {} : { contributors: snapshot(hazard.contributors) }),
    },
  };
}

function smokeFeature(
  hazard: NaturalHazard,
  snapshot: ContributorSnapshotter,
): GeoJSON.Feature | null {
  if (hazard.geometry.type !== "Polygon" && hazard.geometry.type !== "MultiPolygon") return null;
  if (!hazard.density) return null;
  const id = `noaa-hms:${hazard.id}`;
  const properties: NoaaSmokeProperties = {
    id,
    kind: "observed-smoke",
    provider: hazard.sources[0] ?? "",
    density: hazard.density,
  };
  if (hazard.detection?.satellite) properties.satellite = hazard.detection.satellite;
  const startedAt = canonicalInstant(hazard.detection?.start ?? hazard.start);
  if (startedAt) properties.startedAt = startedAt;
  const endedAt = canonicalInstant(hazard.detection?.end);
  if (endedAt) properties.endedAt = endedAt;
  return {
    type: "Feature",
    id,
    geometry: hazard.geometry,
    properties: {
      ...properties,
      sources: hazard.sources.slice(),
      ...(hazard.contributors === undefined ? {} : { contributors: snapshot(hazard.contributors) }),
    },
  };
}

interface LayerRoute {
  layer: WildfireProvider;
  /** Whether the route reads the requested view; otherwise it reads the world. */
  viewport: boolean;
  subtypes?: string[];
  types: NaturalHazard["type"][];
  toFeature(hazard: NaturalHazard, snapshot: ContributorSnapshotter): GeoJSON.Feature | null;
}

const NIFC_ROUTE: LayerRoute = {
  layer: "nifc",
  viewport: true,
  types: ["wildfire"],
  subtypes: ["wildfire_perimeter"],
  toFeature: nifcFeature,
};

const EFFIS_ROUTE: LayerRoute = {
  layer: "effis",
  viewport: true,
  types: ["wildfire"],
  subtypes: ["burned_area"],
  toFeature: effisFeature,
};

const SMOKE_ROUTE: LayerRoute = {
  layer: "noaa-hms",
  viewport: false,
  types: ["smoke"],
  toFeature: smokeFeature,
};

/**
 * Whether the instrument rates the detection low confidence: VIIRS's and SLSTR's `low`, MODIS
 * below 30%. A class decides over a percentage the detection also carries.
 */
function isLowConfidence(pixel: FirePixel): boolean {
  const { level, percent } = pixel.confidence ?? {};
  if (level !== undefined) return level === "low";
  return percent !== undefined && percent < 30;
}

function parseFireQuery(
  query: Record<string, string>,
): { dayRange: FirmsDayRange; instrument: FirmsInstrument; lowConfidence: boolean } | string {
  const dayRange = Number(query.dayRange ?? "1") as FirmsDayRange;
  const instrument = (query.instrument ?? "viirs") as FirmsInstrument;
  const lowConfidence = query.lowConfidence ?? "0";
  if (!DAY_RANGES.includes(dayRange)) return "Invalid dayRange (1-3)";
  if (!INSTRUMENTS.includes(instrument)) return "Invalid instrument";
  if (lowConfidence !== "0" && lowConfidence !== "1") return "Invalid lowConfidence (0 or 1)";
  return { dayRange, instrument, lowConfidence: lowConfidence === "1" };
}

/** The part of a fire read's cache key that says whether low-confidence detections are in it. */
function confidenceKey(lowConfidence: boolean): string {
  return lowConfidence ? "all" : "confident";
}

export function setup(ctx: HostIntegrationContext): void {
  const hazards = createHazardsOrchestrator(ctx);
  ctx.registerHealthCheck(async () => providerHealth(ctx, "hazards"));

  /** The fire query and the bounded view of a request, or the reason it is refused. */
  function fireRequest(rawQuery: Parameters<typeof scalarQueries>[0]) {
    const query = scalarQueries(rawQuery);
    const fire = parseFireQuery(query);
    if (typeof fire === "string") return fire;
    let view: NormalizedViewport;
    try {
      view = normalizeViewport(query);
    } catch {
      return "Invalid viewport";
    }
    // A rolling window: "one day" is the last 24 hours, whatever the time of day.
    const since = () => new Date(Date.now() - fire.dayRange * DAY_MS).toISOString();
    return { ...fire, view, since };
  }

  ctx.registerRoute("GET", "/wildfires", async (req, reply) => {
    const request = fireRequest(req.query);
    if (typeof request === "string") return badRequest(reply, request);
    const { dayRange, instrument, lowConfidence, view, since } = request;
    if (view.zoom < HOTSPOT_POINTS_MIN_ZOOM) {
      return badRequest(
        reply,
        `Hotspots load from zoom ${HOTSPOT_POINTS_MIN_ZOOM}; use /wildfires/density below it`,
      );
    }

    // The view is quantized, so nearby views share an entry. Namespaced by the response
    // shape: an entry cached in an older shape must not be served against the new one.
    const key = `wildfires:hotspots-v3:${instrument}:${dayRange}:${confidenceKey(lowConfidence)}:${viewKey(view)}`;
    try {
      const read = await ctx.cache.withCache<HotspotRead>(key, HOTSPOT_TTL_S, async () => {
        const { pixels, partial } = await hazards.firePixels(bboxOf(view), {
          since: since(),
          instrument,
          limit: HOTSPOT_LIMIT,
          excludeLowConfidence: !lowConfidence,
        });
        // Nothing back from a failed read is not "no fires": caching it would hide them.
        if (partial === "unavailable" && pixels.length === 0) {
          throw new Error("every hazards provider failed");
        }
        // The credits name the sources of the detections served, not of those left out.
        // Some providers leave out low-confidence detections themselves; another hazards
        // provider whose upstream cannot may still return them, so they are dropped here.
        const snapshot = createBatchContributorSnapshotter();
        const features: AgelessFireFeature[] = [];
        const sourceIds = new Set<string>();
        let lastSourcesRef: readonly string[] | undefined;
        for (const pixel of pixels) {
          if (pixel.instrument !== instrument || (!lowConfidence && isLowConfidence(pixel))) {
            continue;
          }
          const feature = pixelToFeature(pixel, snapshot);
          if (!feature) continue;
          features.push(feature);
          if (pixel.sources !== lastSourcesRef) {
            lastSourcesRef = pixel.sources;
            for (const id of pixel.sources) sourceIds.add(id);
          }
        }
        return {
          features,
          sources: [...sourceIds].sort(),
          fetchedAt: new Date().toISOString(),
          ...(partial ? { partial } : {}),
        };
      });
      reply.header("Cache-Control", cacheControl(HOTSPOT_TTL_S));
      reply.header(FIRMS_FETCHED_AT_HEADER, read.fetchedAt);
      reply.header(FIRMS_STALE_HEADER, String(read.partial === "unavailable"));
      reply.header(FIRMS_TRUNCATED_HEADER, String(read.partial === "area"));
      reply.header(FIRMS_SOURCES_HEADER, read.sources.join(","));
      return reply.send(withAge(read));
    } catch (error) {
      ctx.log.error("Failed to read fire detections", error);
      reply.header("Cache-Control", "no-store");
      return reply.status(503).send({ error: "Wildfire data temporarily unavailable" });
    }
  });

  ctx.registerRoute("GET", "/wildfires/density", async (req, reply) => {
    const request = fireRequest(req.query);
    if (typeof request === "string") return badRequest(reply, request);
    const { dayRange, instrument, lowConfidence, view, since } = request;
    const cellDeg = densityCellDeg(Math.floor(view.zoom));
    if (cellCount(view, cellDeg) > MAX_DENSITY_CELLS) {
      return badRequest(reply, "Viewport too large for its zoom");
    }

    const key = `wildfires:density-v2:${instrument}:${dayRange}:${confidenceKey(lowConfidence)}:${cellDeg}:${viewKey(view)}`;
    try {
      const read = await ctx.cache.withCache(key, HOTSPOT_TTL_S, async () => {
        const { cells, sources, partial } = await hazards.fireDensity(bboxOf(view), {
          since: since(),
          instrument,
          cellDeg,
          excludeLowConfidence: !lowConfidence,
        });
        if (partial === "unavailable" && cells.length === 0) {
          throw new Error("every hazards provider failed");
        }
        const snapshot = createBatchContributorSnapshotter();
        const features = new Array<FireDensityFeature>(cells.length);
        let i = 0;
        for (const cell of cells) {
          const contributors = cell.contributors ? snapshot(cell.contributors) : [];
          const properties: FireDensityFeature["properties"] =
            cell.lineageComplete === undefined
              ? {
                  count: cell.count,
                  frpSum: cell.frpSumMW,
                  frpMax: cell.frpMaxMW,
                  sources: cell.sources ? cell.sources.slice() : [],
                  contributors,
                }
              : {
                  count: cell.count,
                  lineageComplete: cell.lineageComplete,
                  frpSum: cell.frpSumMW,
                  frpMax: cell.frpMaxMW,
                  sources: cell.sources ? cell.sources.slice() : [],
                  contributors,
                };
          features[i++] = {
            type: "Feature",
            geometry: { type: "Point", coordinates: cell.point },
            properties,
          };
        }
        const collection: FireDensityCollection = {
          type: "FeatureCollection",
          features,
          sources: [...sources].sort(),
        };
        return { collection, fetchedAt: new Date().toISOString(), ...(partial ? { partial } : {}) };
      });
      reply.header("Cache-Control", cacheControl(HOTSPOT_TTL_S));
      reply.header(FIRMS_FETCHED_AT_HEADER, read.fetchedAt);
      reply.header(FIRMS_STALE_HEADER, String(read.partial === "unavailable"));
      reply.header(FIRMS_TRUNCATED_HEADER, String(read.partial === "area"));
      return reply.send(read.collection);
    } catch (error) {
      ctx.log.error("Failed to read fire density", error);
      reply.header("Cache-Control", "no-store");
      return reply.status(503).send({ error: "Wildfire data temporarily unavailable" });
    }
  });

  ctx.registerRoute("GET", "/perimeters/nifc", layerHandler(NIFC_ROUTE));
  ctx.registerRoute("GET", "/burned-areas/effis", layerHandler(EFFIS_ROUTE));
  ctx.registerRoute("GET", "/smoke/noaa", layerHandler(SMOKE_ROUTE));

  function layerHandler(route: LayerRoute): RouteHandler {
    return async (req, reply) => {
      let bbox = WORLD;
      let simplifyDeg: number | undefined;
      let key = `wildfires:${route.layer}-v3:world`;
      if (route.viewport) {
        let view: NormalizedViewport;
        try {
          view = normalizeViewport(scalarQueries(req.query));
        } catch {
          return badRequest(reply, "Invalid viewport");
        }
        bbox = bboxOf(view);
        // Keyed on the tolerance, one of four values, rather than on the client's zoom.
        simplifyDeg = perimeterSimplifyDeg(view.zoom);
        key = `wildfires:${route.layer}-v4:${simplifyDeg}:${viewKey(view)}`;
      }

      const ttl = LAYER_TTL_S[route.layer];
      try {
        const collection = await ctx.cache.withCache<WildfireFeatureCollection>(
          key,
          ttl,
          async () => {
            const { hazards: found, partial } = await hazards.naturalHazards(bbox, {
              types: route.types,
              ...(route.subtypes ? { subtypes: route.subtypes } : {}),
              ...(simplifyDeg === undefined ? {} : { simplifyDeg }),
            });
            if (partial === "unavailable" && found.length === 0) {
              throw new Error("every hazards provider failed");
            }
            const snapshot = createBatchContributorSnapshotter();
            const features: GeoJSON.Feature[] = [];
            const sourceIds = new Set<string>();
            for (const hazard of found) {
              const feature = route.toFeature(hazard, snapshot);
              if (!feature) continue;
              features.push(feature);
              for (const id of hazard.sources) sourceIds.add(id);
            }
            return {
              type: "FeatureCollection",
              features,
              source: route.layer,
              truncated: partial === "area",
              stale: partial === "unavailable",
              fetchedAt: new Date().toISOString(),
              sources: [...sourceIds].sort(),
            };
          },
        );
        reply.header("Cache-Control", cacheControl(ttl));
        return reply.send(collection);
      } catch (error) {
        ctx.log.warn("Wildfire layer unavailable", { layer: route.layer, error });
        reply.header("Cache-Control", "no-store");
        return reply
          .status(503)
          .send({ error: "Wildfire layer unavailable", code: UNAVAILABLE_CODE[route.layer] });
      }
    };
  }
}
