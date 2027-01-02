import type { TideResponseStation, TidesPayload } from "@openmapx/core";
import { haversineKm } from "@openmapx/core/utils/geo-server";
import type { PlaceResolverContext } from "@openmapx/place-ids";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { captureCacheWriter } from "./cache-writer";
import type { IntegrationContext, RouteHandler } from "./context";
import { scalarQuery } from "./query";

export type {
  MetObservation,
  TideCurvePoint,
  TideEvent,
  TideResponseStation,
  TidesPayload as TidesResponse,
  WaterLevelObservation,
} from "@openmapx/core";

/**
 * Shared route and place-resolver shell for coastal water-level integrations.
 * Providers supply their station catalog, place construction, data pipeline,
 * cache policy, and error message while the framework owns coordinate lookup,
 * negative caching, and the canonical response contract.
 */

/**
 * A tide payload as a provider builds and caches it for one station. It holds
 * no caller distance, so one cached station response can serve every caller;
 * the route adds each caller's distance to a detached copy.
 */
export type TideStationResponse = Omit<TidesPayload, "station"> & {
  station: Omit<TideResponseStation, "distanceKm">;
};

/**
 * The time a prediction cached for the current UTC day has to cover: today and
 * tomorrow in every time zone for the high and low events, and the twelve hours
 * around any moment of the day for the curve. An open app keeps an answer for
 * another six hours.
 */
export function tidePredictionWindow(series: "events" | "curve"): { from: Date; to: Date } {
  const midnight = new Date().setUTCHours(0, 0, 0, 0);
  const [before, after] = series === "events" ? [24, 78] : [12, 42];
  return {
    from: new Date(midnight - before * 3_600_000),
    to: new Date(midnight + after * 3_600_000),
  };
}

/** A station record carrying at least coordinates: provider types extend this. */
export interface TideStationBase {
  lat: number;
  lng: number;
  /** How far away (km) the station is still used, if not `maxStationDistanceKm`. */
  reachKm?: number;
}

export interface TidesIntegrationConfig<S extends TideStationBase> {
  /** Place-id scheme this integration owns (e.g. "ioc", "pegel"). */
  readonly scheme: string;
  /** Exact dataset used by this adapter, distinct from its place-id scheme. */
  readonly sourceId: string;

  /**
   * Load (and cache) the station catalog. Fully provider-specific. Reject when
   * it cannot be loaded, so an outage is not remembered as "no station here".
   */
  loadStations(ctx: IntegrationContext): Promise<S[]>;

  /**
   * Resolve a place-resolver id (the part before the first `:`) to a station.
   * Mirrors each provider's `stations.find(...)` predicate (some match by
   * `code`, Canada matches `id || code`).
   */
  findStationById(stations: S[], id: string): S | undefined;

  /**
   * Resolve a `?station=` route param to a station. Defaults to
   * `findStationById` when omitted; provided separately only because the
   * route-param predicate and resolver predicate are independent today
   * (they happen to coincide per provider, but keeping them distinct avoids
   * silently coupling two call sites).
   */
  findStationByParam?(stations: S[], param: string): S | undefined;

  /** Build the place object for the resolver. Returns the host place type. */
  createPlace(station: S, resolveCtx: PlaceResolverContext): unknown;

  /**
   * Build the station's tide payload from provider-specific source data. The
   * result may be cached by station and shared between callers, so it carries
   * no caller distance.
   *
   * Return null when the station publishes nothing and reject when its data
   * could not be loaded. Call `onIncomplete` when only part of it could: the
   * response is then served but not cached.
   */
  buildTidesResponse(
    ctx: IntegrationContext,
    station: S,
    onIncomplete: () => void,
  ): Promise<TideStationResponse | null>;

  /** Search radius for `findNearest` (km), unless a station names its own. */
  readonly maxStationDistanceKm: number;

  /**
   * TTL (seconds) for the `nearest:` cache entries and the `{ notFound: true }`
   * sentinel. This is each provider's `TIDES_TTL`.
   */
  readonly nearestCacheTtl: number;

  /**
   * Key segment for `nearest:` cache entries. Change it when entries cached by
   * earlier code would carry wrong values. Defaults to `window-v1`.
   */
  readonly nearestCacheGeneration?: string;

  /** `Cache-Control: public, max-age=<this>` value for successful responses. */
  readonly cacheControlMaxAge: number;

  /** 502 body `{ error }` when the supplier fails or a requested station has no data. */
  readonly unavailableMessage: string;

  /**
   * Optional hook run on a warm `nearest:` cache hit, BEFORE the response is
   * sent. Receives a detached response copy that the provider may update
   * without changing the retained cache generation. Canada refreshes its
   * independently cached live `currentLevel` here.
   */
  onWarmNearestHit?(ctx: IntegrationContext, cached: TidesPayload): Promise<void> | void;
}

/** Detach a station response and give it this caller's distance to the station. */
function forCaller(response: TideStationResponse, distanceKm: number): TidesPayload {
  const detached = structuredClone(response);
  return {
    ...detached,
    station: { ...detached.station, distanceKm: Number(distanceKm.toFixed(2)) },
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function findNearest<S extends TideStationBase>(
  stations: S[],
  lat: number,
  lng: number,
  maxKm: number,
): { station: S; distanceKm: number } | null {
  let best: { station: S; distanceKm: number } | null = null;
  for (const s of stations) {
    const d = haversineKm(lat, lng, s.lat, s.lng);
    if (d <= (s.reachKm ?? maxKm) && (!best || d < best.distanceKm))
      best = { station: s, distanceKm: d };
  }
  return best;
}

/**
 * Wire a tide integration's place resolver, provider and `/tides` route onto the
 * given context. Call once from the integration's `setup(ctx)`.
 */
export function createTidesIntegration<S extends TideStationBase>(
  ctx: IntegrationContext,
  config: TidesIntegrationConfig<S>,
): void {
  const findByParam =
    config.findStationByParam ??
    ((stations: S[], param: string) => config.findStationById(stations, param));

  registerPlaceResolver(config.scheme, async (value, resolveCtx) => {
    const id = (value.split(":")[0] ?? "").trim();
    if (!id) return null;
    const stations = await config.loadStations(ctx);
    const station = config.findStationById(stations, id);
    if (!station) return null;
    return config.createPlace(station, resolveCtx);
  });

  const cacheControl = (complete: boolean) =>
    complete ? `public, max-age=${config.cacheControlMaxAge}` : "no-store";

  /** The nearest station's tides; `complete` is false when part of them is missing. */
  async function nearestTides(
    lat: number,
    lng: number,
  ): Promise<{ response: TidesPayload; complete: boolean } | null> {
    // Include the UTC date: events are bucketed today/tomorrow on the
    // client, so a cached response that spans midnight UTC would land
    // yesterday's events under today's label until the TTL expires.
    const dayKey = new Date().toISOString().slice(0, 10);
    const generation = config.nearestCacheGeneration ?? "window-v1";
    const cacheKey = `nearest:${generation}:${round4(lat)},${round4(lng)}:${dayKey}`;
    const cached = await ctx.cache.get<TidesPayload | { notFound: true }>(cacheKey);
    if (cached) {
      if ("notFound" in cached) return null;
      // Cache clients may return retained references; a live field refresh
      // must never mutate the stored prediction generation.
      const response = structuredClone(cached);
      await config.onWarmNearestHit?.(ctx, response);
      return { response, complete: true };
    }

    const writer = await captureCacheWriter(ctx.cache);
    const stations = await config.loadStations(ctx);
    const nearest = findNearest(stations, lat, lng, config.maxStationDistanceKm);
    let complete = true;
    const result =
      nearest &&
      (await config.buildTidesResponse(ctx, nearest.station, () => {
        complete = false;
      }));
    if (!result) {
      await writer.set(cacheKey, { notFound: true } as const, config.nearestCacheTtl);
      return null;
    }
    const response = forCaller(result, nearest.distanceKm);
    if (complete) await writer.set(cacheKey, response, config.nearestCacheTtl);
    return { response: structuredClone(response), complete };
  }

  ctx.registerTidesProvider({
    id: config.scheme,
    getTides: async (lat, lng) => (await nearestTides(lat, lng))?.response ?? null,
  });

  const respond: RouteHandler = async (req, reply) => {
    const stationParam = scalarQuery(req.query, "station");
    if (!stationParam) {
      const lat = Number.parseFloat(scalarQuery(req.query, "lat") ?? "");
      const lng = Number.parseFloat(scalarQuery(req.query, "lng") ?? "");
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        reply.status(400).send({ error: "Invalid coordinates" });
        return;
      }
      const nearest = await nearestTides(lat, lng);
      if (!nearest) {
        reply.status(204).send(null);
        return;
      }
      reply.header("Cache-Control", cacheControl(nearest.complete));
      reply.send(nearest.response);
      return;
    }

    const station = findByParam(await config.loadStations(ctx), stationParam);
    if (!station) {
      reply.status(404).send({ error: "Unknown station" });
      return;
    }
    let complete = true;
    const result = await config.buildTidesResponse(ctx, station, () => {
      complete = false;
    });
    if (!result) {
      reply.status(502).send({ error: config.unavailableMessage });
      return;
    }
    reply.header("Cache-Control", cacheControl(complete));
    reply.send(forCaller(result, 0));
  };

  ctx.registerRoute("GET", "/tides", async (req, reply) => {
    try {
      await respond(req, reply);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.log.warn(`${config.unavailableMessage}: ${reason}`);
      reply.status(502).send({ error: config.unavailableMessage });
    }
  });
}
