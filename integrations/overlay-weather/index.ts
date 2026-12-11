import { USER_AGENT } from "@openmapx/core";
import {
  captureCacheWriter,
  type HostIntegrationContext,
  type RouteHandler,
  scalarQueries,
} from "@openmapx/integration-framework";
import { createTileProxyHandler } from "@openmapx/integration-framework/tile-proxy";

const FETCH_TIMEOUT_MS = 10_000;

export function canonicalizeRainViewerHost(value: unknown): string | null {
  if (typeof value !== "string") return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const hostname = url.hostname.toLowerCase();
  const isRainViewerHost = hostname === "rainviewer.com" || hostname.endsWith(".rainviewer.com");
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !isRainViewerHost
  ) {
    return null;
  }

  return url.origin;
}

export function buildRainViewerTileUrl(
  radarHost: string,
  framePath: string,
  z: string,
  x: string,
  y: string,
): string {
  const host = canonicalizeRainViewerHost(radarHost);
  if (!host) throw new Error("Invalid RainViewer host");

  const tileUrl = new URL(host);
  const path = framePath.startsWith("/") ? framePath : `/${framePath}`;
  tileUrl.pathname = `${path}/256/${z}/${x}/${y}/1/1_1.png`;
  return tileUrl.toString();
}

interface RadarFrame {
  time: number;
  path: string;
}

interface RadarMeta {
  host: string;
  past: RadarFrame[];
  nowcast: RadarFrame[];
}

/** Frames RainViewer published lately on one host, for viewers a refresh behind. */
interface RecentRadarFrames {
  host: string;
  frames: RadarFrame[];
}

const RADAR_META_KEY = "weather:radar:meta";
const RADAR_META_TTL_S = 300;
const RADAR_RECENT_FRAMES_KEY = "weather:radar:recent-frames";
/** RainViewer serves a past frame for about two hours after publishing it. */
const RADAR_FRAME_RETENTION_S = 2 * 60 * 60;
/** Two hours of ten-minute frames plus nowcasts, with room to spare. */
const MAX_RECENT_RADAR_FRAMES = 64;

function framePaths(meta: RadarMeta): string[] {
  return [...meta.past, ...meta.nowcast].map((frame) => frame.path);
}

const ALLOWED_OWM_LAYERS = [
  "temp_new",
  "clouds_new",
  "precipitation_new",
  "wind_new",
  "pressure_new",
];

export function setup(ctx: HostIntegrationContext): void {
  const owmApiKey = ctx.config.owmApiKey as string | undefined;

  // RainViewer is non-commercial-only (commercialUse: "no"). Honour the operator's
  // data-use policy by gating its proxied radar metadata + tiles at the source
  // level; OpenWeatherMap (commercialUse: "yes") under this same integration is
  // unaffected.
  const radarGated = async (): Promise<boolean> =>
    ((await ctx.getDisallowedSourceIds?.()) ?? new Set<string>()).has("rainviewer");

  // Send 451 and return true when RainViewer is policy-gated, so each radar route
  // guards with a single `if (await denyIfRadarGated(reply)) return;` (one message).
  const denyIfRadarGated = async (reply: Parameters<RouteHandler>[1]): Promise<boolean> => {
    if (!(await radarGated())) return false;
    reply.status(451).send({ error: "RainViewer radar disabled by data-use policy" });
    return true;
  };

  /**
   * Fetches the radar metadata from RainViewer and remembers its frames.
   * Rejects when RainViewer cannot be reached or names an untrusted host, so
   * nothing is cached for it.
   */
  const fetchRadarMeta = async (): Promise<RadarMeta> => {
    const writer = await captureCacheWriter(ctx.cache);
    const data = await ctx.http.get<{
      host: string;
      radar: { past: RadarFrame[]; nowcast: RadarFrame[] };
    }>("https://api.rainviewer.com/public/weather-maps.json", {
      headers: { "User-Agent": USER_AGENT },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    const host = canonicalizeRainViewerHost(data.host);
    if (!host) throw new Error("RainViewer named an untrusted host");
    const meta: RadarMeta = {
      host,
      past: data.radar.past ?? [],
      nowcast: data.radar.nowcast ?? [],
    };
    // A viewer keeps animating the frames it was given until its own next
    // refresh, after RainViewer has already moved on: frames published in the
    // last two hours stay servable from the same host, each by its own time.
    const previous = await ctx.cache.get<RecentRadarFrames>(RADAR_RECENT_FRAMES_KEY);
    const oldest = Date.now() / 1000 - RADAR_FRAME_RETENTION_S;
    const frames = [
      ...(previous?.host === host && Array.isArray(previous.frames) ? previous.frames : []),
      ...meta.past,
      ...meta.nowcast,
    ]
      .filter((frame) => typeof frame.path === "string" && frame.time >= oldest)
      .filter((frame, index, all) => all.findIndex((f) => f.path === frame.path) === index)
      .slice(-MAX_RECENT_RADAR_FRAMES);
    await writer.set(RADAR_RECENT_FRAMES_KEY, { host, frames }, RADAR_FRAME_RETENTION_S);
    return meta;
  };

  /**
   * The current radar metadata, cached for five minutes. Both radar routes read
   * it, so a tile asked for after the cached copy expired refreshes it instead
   * of failing; concurrent misses share one refresh. Null when it cannot be had.
   */
  const loadRadarMeta = async (): Promise<RadarMeta | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const meta = await ctx.cache.withCache(RADAR_META_KEY, RADAR_META_TTL_S, fetchRadarMeta);
        const host = canonicalizeRainViewerHost(meta.host);
        if (host) return { ...meta, host };
        // A copy cached before hosts were checked; drop it and fetch afresh.
        await ctx.cache.del(RADAR_META_KEY);
      } catch {
        return null;
      }
    }
    return null;
  };

  ctx.registerRoute("GET", "/radar/meta", async (_req, reply) => {
    if (await denyIfRadarGated(reply)) return;
    const meta = await loadRadarMeta();
    if (!meta) {
      reply.status(502).send({ error: "RainViewer unavailable" });
      return;
    }
    reply.send(meta);
  });

  // The frame path is allowlisted against the cached metadata before the
  // handler for that host and frame is built.
  const radarTile = (radarHost: string, framePath: string) =>
    createTileProxyHandler(ctx, {
      kind: "raster",
      label: "RainViewer tile",
      url: ({ z, x, y }) =>
        buildRainViewerTileUrl(radarHost, framePath, String(z), String(x), String(y)),
      timeoutMs: FETCH_TIMEOUT_MS,
      fallbackContentType: "image/png",
      cacheControl: "public, max-age=300, s-maxage=300",
    });

  ctx.registerRoute(
    "GET",
    "/radar/tile/:z/:x/:y",
    async (req, reply) => {
      if (await denyIfRadarGated(reply)) return;
      const framePath = scalarQueries(req.query).path;
      if (!framePath) {
        reply.status(400).send({ error: "Missing path query parameter" });
        return;
      }

      const meta = await loadRadarMeta();
      if (!meta) {
        reply.status(503).send({ error: "Radar metadata not available" });
        return;
      }

      const recent = await ctx.cache.get<RecentRadarFrames>(RADAR_RECENT_FRAMES_KEY);
      const oldest = Date.now() / 1000 - RADAR_FRAME_RETENTION_S;
      const allowed =
        framePaths(meta).includes(framePath) ||
        (recent?.host === meta.host &&
          Array.isArray(recent.frames) &&
          recent.frames.some((frame) => frame.path === framePath && frame.time >= oldest));
      if (!allowed) {
        reply.status(400).send({ error: "Invalid radar frame path" });
        return;
      }

      await radarTile(meta.host, framePath)(req, reply);
    },
    { rateLimitTier: "tile" },
  );

  const owmTile = createTileProxyHandler(ctx, {
    kind: "raster",
    label: "OpenWeatherMap tile",
    url: ({ z, x, y }, req) => {
      const layer = req.params.layer;
      if (!owmApiKey || !layer || !ALLOWED_OWM_LAYERS.includes(layer)) return null;
      const url = new URL(`https://tile.openweathermap.org/map/${layer}/${z}/${x}/${y}.png`);
      url.searchParams.set("appid", owmApiKey);
      return url.toString();
    },
    timeoutMs: FETCH_TIMEOUT_MS,
    fallbackContentType: "image/png",
    cacheControl: "public, max-age=600, s-maxage=600",
  });

  ctx.registerRoute(
    "GET",
    "/tiles/:layer/:z/:x/:y.png",
    async (req, reply) => {
      if (!owmApiKey) {
        reply.status(503).send({ error: "OWM not configured" });
        return;
      }
      if (!ALLOWED_OWM_LAYERS.includes(req.params.layer ?? "")) {
        reply.status(400).send({ error: "Invalid layer" });
        return;
      }
      await owmTile(req, reply);
    },
    { rateLimitTier: "tile" },
  );

  ctx.registerRoute("GET", "/config", async (_req, reply) => {
    reply.send({
      radar: !(await radarGated()),
      temperature: !!owmApiKey,
      clouds: !!owmApiKey,
      wind: !!owmApiKey,
      pressure: !!owmApiKey,
      precipitation: !!owmApiKey,
    });
  });
}
