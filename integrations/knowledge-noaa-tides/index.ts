import { createPlace, type Place } from "@openmapx/core";
import {
  captureCacheWriter,
  type IntegrationContext,
  resolveIntegrationContributors,
  scalarQueries,
  type TideCurvePoint,
  type TidesResponse,
  withContributors,
} from "@openmapx/integration-framework";
import {
  fetchHighLowPredictions,
  fetchLatestMet,
  fetchLatestWaterLevel,
  fetchTideCurve,
  findNearestStation,
  findStationById,
  loadStations,
  type MetReadings,
  type NoaaStation,
  type WaterLevelReading,
} from "@openmapx/noaa-coops-data";
import { registerPlaceResolver } from "@openmapx/place-ids";

/**
 * Max straight-line distance to a NOAA tide-prediction station for which we
 * surface tides on a place panel. Tides only matter in very close proximity
 * to tidal water: a user a few km inland doesn't care that the nearest
 * station happens to be in a harbor over the horizon.
 *
 * NOAA stations sit on the water (piers, lighthouses, bridge crossings), so
 * "distance to station" approximates "distance to tidal water". 2 km is the
 * sweet spot: it keeps the row tight to waterfront features (beaches,
 * marinas, harbour-side restaurants, coastal hotels, parks on the shoreline)
 * while excluding inland locations even in dense coastal cities: e.g. in
 * Manhattan, the Financial District / Battery Park / South Street Seaport
 * still match, but Times Square (~1.9 km from the East 41st station) does not.
 */
const MAX_STATION_DISTANCE_KM = 2;
const PREDICTIONS_CACHE_TTL = 6 * 60 * 60; // 6 hours: predictions are deterministic
const OBSERVATION_CACHE_TTL = 5 * 60; // 5 minutes: matches NOAA's 6-min sampling

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function todayKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(
    now.getUTCDate(),
  ).padStart(2, "0")}`;
}

type UpstreamClients = Pick<IntegrationContext, "http" | "log" | "cache">;

/**
 * Read the 5-min water-level + met caches and refresh from upstream on miss.
 * Shared between the cold `buildTidesResponse` path and the warm coordinate-
 * cache hit path, without this, the 6-hour predictions cache would pin a
 * stale `currentLevel` / `met` for the full TTL whenever the live caches
 * expired between requests.
 */
async function refreshLiveReadings(
  { http, log, cache }: UpstreamClients,
  stationId: string,
): Promise<{ currentLevel: WaterLevelReading | undefined; met: MetReadings | undefined }> {
  const livePromise = (async (): Promise<WaterLevelReading | undefined> => {
    const cached = await cache.get<WaterLevelReading | { notFound: true }>(`water:${stationId}`);
    if (cached) return "notFound" in cached ? undefined : cached;
    const writer = await captureCacheWriter(cache);
    const fetched = await fetchLatestWaterLevel(http, stationId, log);
    void writer.set(
      `water:${stationId}`,
      fetched ?? { notFound: true as const },
      OBSERVATION_CACHE_TTL,
    );
    return fetched ?? undefined;
  })();

  const metPromise = (async (): Promise<MetReadings | undefined> => {
    const cached = await cache.get<MetReadings | { notFound: true }>(`met:${stationId}`);
    if (cached) return "notFound" in cached ? undefined : cached;
    const writer = await captureCacheWriter(cache);
    const fetched = await fetchLatestMet(http, stationId, log);
    void writer.set(
      `met:${stationId}`,
      fetched ?? { notFound: true as const },
      OBSERVATION_CACHE_TTL,
    );
    return fetched ?? undefined;
  })();

  const [currentLevel, met] = await Promise.all([livePromise, metPromise]);
  return { currentLevel, met };
}

/**
 * `@openmapx/noaa-coops-data` requests `datum=MLLW`, which
 * https://api.tidesandcurrents.noaa.gov/api/prod/ documents as "heights
 * relative to Mean Lower Low Water (MLLW) for the station".
 *
 * `complete` is false when the curve is missing because its request failed.
 */
async function buildTidesResponse(
  clients: UpstreamClients,
  station: NoaaStation,
  distanceKm: number,
): Promise<{ response: TidesResponse; complete: boolean } | null> {
  const { http, log, cache } = clients;
  const events = await fetchHighLowPredictions(http, station.id, log);
  if (!events) return null;

  // Curve + live observations run in parallel; the latter is cached
  // separately because it has a shorter TTL.
  const curveCached = await cache.get<TideCurvePoint[]>(`curve:utc-v1:${station.id}:${todayKey()}`);
  const curvePromise: Promise<TideCurvePoint[] | null> = curveCached
    ? Promise.resolve(curveCached)
    : captureCacheWriter(cache).then(async (writer) => {
        const c = await fetchTideCurve(http, station.id, log);
        if (!c) return null;
        const compact = c.map((e) => ({ time: e.time, valueFt: e.valueFt }));
        if (compact.length) {
          void writer.set(
            `curve:utc-v1:${station.id}:${todayKey()}`,
            compact,
            PREDICTIONS_CACHE_TTL,
          );
        }
        return compact;
      });

  const [curve, live] = await Promise.all([curvePromise, refreshLiveReadings(clients, station.id)]);

  return {
    complete: curve !== null,
    response: {
      station: {
        id: station.id,
        name: station.name,
        lat: station.lat,
        lng: station.lng,
        distanceKm: Number(distanceKm.toFixed(2)),
        timezoneCorrHours: station.timezoneCorrHours,
      },
      events,
      curve: curve ?? [],
      datum: "MLLW",
      units: "english",
      heightSource: "prediction",
      currentLevel: live.currentLevel,
      met: live.met,
    },
  };
}

export function setup(ctx: IntegrationContext): void {
  // Resolver for `coops:`: when the overlay clicks a NOAA station marker,
  // we navigate to `coops:<stationId>`. The resolver returns a Place at the
  // station's coords; the PlaceTides widget (driven by lat/lng) then matches
  // that exact station via the nearest-station lookup.
  registerPlaceResolver("coops", async (value) => {
    const id = value.replace(/:.*/s, "").trim();
    if (!id) return null;
    const { stations, unavailable } = await loadStations(ctx.http, ctx.cache, ctx.log);
    const station = findStationById(stations, id);
    if (!station) {
      if (unavailable.length > 0) throw new Error("NOAA station list unavailable");
      return null;
    }
    const place: Place = createPlace({
      primaryScheme: "coops",
      ids: { coops: station.id },
      name: station.name,
      address: station.state ?? "",
      countryCode: "us",
      coordinates: [station.lng, station.lat],
      category: "Tide Station",
      rawCategory: "marine/tide_station",
    });
    return place;
  });

  /** The nearest prediction station's tides; `complete` is false when part of them is missing. */
  async function nearestTides(
    lat: number,
    lng: number,
  ): Promise<{ response: TidesResponse; complete: boolean } | null> {
    const captured = resolveIntegrationContributors(ctx, ["noaa-co-ops"]);
    const cacheKey = `tides:utc-v1:${round4(lat)},${round4(lng)}:${todayKey()}`;
    const cached = await ctx.cache.get<TidesResponse | { notFound: true }>(cacheKey);
    if (cached) {
      if ("notFound" in cached) return null;
      // `buildTidesResponse` is the canonical refresh point for the 5-min
      // `water:` and `met:` caches, but this coordinate fast path skips it.
      // Overlay the latest live readings before sending so warm hits don't
      // pin stale observations for the full PREDICTIONS_CACHE_TTL.
      const live = await refreshLiveReadings(ctx, cached.station.id);
      cached.currentLevel = live.currentLevel;
      cached.met = live.met;
      return { response: cached, complete: true };
    }

    const writer = await captureCacheWriter(ctx.cache);
    const { stations, unavailable } = await loadStations(ctx.http, ctx.cache, ctx.log);
    if (unavailable.includes("tide-predictions"))
      throw new Error("Tide station catalog unavailable");
    const nearest = findNearestStation(
      stations,
      lat,
      lng,
      MAX_STATION_DISTANCE_KM,
      "tide-predictions",
    );
    if (!nearest) {
      await writer.set(cacheKey, { notFound: true }, PREDICTIONS_CACHE_TTL);
      return null;
    }
    const result = await buildTidesResponse(ctx, nearest.station, nearest.distanceKm);
    if (!result) throw new Error("Tide predictions unavailable");
    const response = withContributors(result.response, captured);
    // The next user at the same place hits a fast Redis path.
    if (result.complete) await writer.set(cacheKey, response, PREDICTIONS_CACHE_TTL);
    return { response, complete: result.complete };
  }

  ctx.registerTidesProvider({
    id: "coops",
    getTides: async (lat, lng) => (await nearestTides(lat, lng))?.response ?? null,
  });

  ctx.registerRoute("GET", "/tides", async (req, reply) => {
    const {
      lat,
      lng,
      station: stationParam,
    } = scalarQueries(req.query) as {
      lat?: string;
      lng?: string;
      station?: string;
    };
    const send = (result: { response: TidesResponse; complete: boolean }) => {
      reply.header("Cache-Control", result.complete ? "public, max-age=3600" : "no-store");
      reply.send(result.response);
    };

    // The overlay names a station; a place asks for the nearest one.
    if (stationParam) {
      const { stations, unavailable } = await loadStations(ctx.http, ctx.cache, ctx.log);
      const station = findStationById(stations, stationParam);
      if (!station) {
        if (unavailable.length > 0)
          reply.status(502).send({ error: "Tide station catalog unavailable" });
        else reply.status(404).send({ error: "Unknown station" });
        return;
      }
      const captured = resolveIntegrationContributors(ctx, ["noaa-co-ops"]);
      const result = await buildTidesResponse(ctx, station, 0);
      if (result) send({ ...result, response: withContributors(result.response, captured) });
      else reply.status(502).send({ error: "Tide predictions unavailable" });
      return;
    }

    const latNum = Number.parseFloat(lat ?? "");
    const lngNum = Number.parseFloat(lng ?? "");
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
      reply.status(400).send({ error: "Invalid coordinates" });
      return;
    }
    try {
      const nearest = await nearestTides(latNum, lngNum);
      if (nearest) send(nearest);
      else reply.status(204).send(null);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.log.warn(`NOAA tides unavailable: ${reason}`);
      reply.status(502).send({
        error: /^Tide /.test(reason) ? reason : "Tide predictions unavailable",
      });
    }
  });
}
