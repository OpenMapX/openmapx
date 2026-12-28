import { USER_AGENT } from "@openmapx/core";
import type { HttpClient, IntegrationContext } from "@openmapx/integration-framework";
import {
  createTileProxyHandler,
  createUpstreamImageHandler,
} from "@openmapx/integration-framework/tile-proxy";
import { assertNoXmlEntityDeclarations } from "@openmapx/mobility-formats";
import { XMLParser } from "fast-xml-parser";
import { type Capabilities, GIBS_LAYERS, type GibsLayerId } from "./store";

const FETCH_TIMEOUT_MS = 15_000;

// Derive lookup maps from the single source of truth in store.ts
const GIBS_LAYER_BY_ID = new Map<GibsLayerId, (typeof GIBS_LAYERS)[number]>(
  GIBS_LAYERS.map((l) => [l.id, l]),
);
const GIBS_ID_TO_KEY = new Map(GIBS_LAYERS.map((l) => [l.identifier, l.id]));

const CAPABILITIES_URL =
  "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/wmts.cgi?SERVICE=WMTS&request=GetCapabilities";

/** The document is about 6 MB; the ceiling leaves room for growth. */
const MAX_CAPABILITIES_BYTES = 24 * 1024 * 1024;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const time = DATE_RE.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

async function fetchAndParseCapabilities(http: HttpClient): Promise<Capabilities> {
  const res = await http.getText(CAPABILITIES_URL, {
    maxBytes: MAX_CAPABILITIES_BYTES,
    contentTypes: ["text/xml", "application/xml"],
    discardErrorBody: true,
    headers: { "User-Agent": USER_AGENT },
    timeoutMs: 30_000,
  });
  if (res.status !== 200) throw new Error(`GetCapabilities fetch failed: ${res.status}`);

  const xml = res.body;
  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    attributeNamePrefix: "@_",
  });
  // Keep fast-xml-parser's default value coercion while applying the shared entity guard.
  assertNoXmlEntityDeclarations(xml);
  const parsed = parser.parse(xml);

  const layers = parsed?.Capabilities?.Contents?.Layer;
  if (!Array.isArray(layers)) throw new Error("Unexpected GetCapabilities structure");

  const result: Capabilities = {};

  for (const layer of layers) {
    const identifier = layer.Identifier;
    const internalKey = GIBS_ID_TO_KEY.get(identifier);
    if (!internalKey) continue;

    const dimension = layer.Dimension;
    if (!dimension) continue;

    const defaultDate = String(dimension.Default);
    const values = Array.isArray(dimension.Value) ? dimension.Value : [dimension.Value];
    const firstValue = String(values[0] ?? "");
    const startDate = firstValue.split("/")[0] ?? "";

    if (!isCalendarDate(defaultDate) || !isCalendarDate(startDate) || startDate > defaultDate)
      continue;

    // Extract horizontal legend filename from Style > LegendURL
    // Use PNG instead of SVG — the SVGs contain embedded scripts that browsers
    // block when loaded via <img>, rendering them blank.
    let legend: string | undefined;
    const style = layer.Style;
    if (style) {
      const legendUrls = Array.isArray(style.LegendURL)
        ? style.LegendURL
        : style.LegendURL
          ? [style.LegendURL]
          : [];
      const horizontal = legendUrls.find((l: Record<string, string>) =>
        l["@_role"]?.includes("horizontal"),
      );
      const href: string | undefined = horizontal?.["@_href"];
      if (href) {
        legend = href
          .split("/")
          .pop()
          ?.replace(/\.svg$/, ".png");
      }
    }

    result[internalKey] = { defaultDate, startDate, legend };
  }

  if (Object.keys(result).length === 0) throw new Error("GetCapabilities lists no usable layer");
  return result;
}

const CAPABILITIES_FRESH_TTL_MS = 15 * 60_000;
const CAPABILITIES_STALE_IF_ERROR_MS = 24 * 60 * 60_000;

export function setup(ctx: IntegrationContext): void {
  // Scope caching and coalescing to this live integration generation. Acquiring
  // metadata is a user-triggered display operation, never a setup or health probe.
  let active = true;
  let cachedEntry: { value: Capabilities; storedAt: number } | undefined;
  let pending: Promise<Capabilities> | undefined;
  ctx.onShutdown?.(async () => {
    active = false;
    cachedEntry = undefined;
    pending = undefined;
  });

  ctx.registerRoute("GET", "/capabilities", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const allowed = async () => (await ctx.getDisallowedSourceIds?.())?.has("nasa-gibs") === false;
    const denied = () =>
      reply.status(503).send({ error: "Satellite data unavailable", code: "SOURCE_UNAVAILABLE" });
    let isAllowed = false;
    try {
      isAllowed = await allowed();
    } catch {
      reply.status(502).send({ error: "GetCapabilities unavailable" });
      return;
    }
    if (!isAllowed) return denied();

    if (cachedEntry && Date.now() - cachedEntry.storedAt < CAPABILITIES_FRESH_TTL_MS) {
      reply.send(cachedEntry.value);
      return;
    }

    try {
      pending ??= fetchAndParseCapabilities(ctx.http)
        .then((value) => {
          if (active) cachedEntry = { value, storedAt: Date.now() };
          return value;
        })
        .finally(() => {
          pending = undefined;
        });
      const capabilities = await pending;
      if (!(await allowed())) return denied();
      reply.send(capabilities);
    } catch {
      if (cachedEntry && Date.now() - cachedEntry.storedAt < CAPABILITIES_STALE_IF_ERROR_MS) {
        try {
          if (!(await allowed())) return denied();
        } catch {
          reply.status(502).send({ error: "GetCapabilities unavailable" });
          return;
        }
        reply.send(cachedEntry.value);
        return;
      }
      reply.status(502).send({ error: "GetCapabilities unavailable" });
    }
  });

  ctx.registerRoute(
    "GET",
    "/legends/:filename",
    createUpstreamImageHandler(ctx, {
      kind: "raster",
      label: "NASA GIBS legend",
      url: ({ params }) =>
        /^[\w-]+\.png$/.test(params.filename ?? "")
          ? `https://gibs.earthdata.nasa.gov/legends/${params.filename}`
          : null,
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: FETCH_TIMEOUT_MS,
      fallbackContentType: "image/png",
      cacheControl: "no-store",
    }),
  );

  ctx.registerRoute(
    "GET",
    "/tiles/:layerId/:date/:z/:y/:x",
    createTileProxyHandler(ctx, {
      kind: "raster",
      label: "NASA GIBS tile",
      url: ({ z, x, y }, { params }) => {
        const layer = GIBS_LAYER_BY_ID.get(params.layerId as GibsLayerId);
        if (!layer || !DATE_RE.test(params.date ?? "") || z > layer.maxZoom) return null;
        return (
          `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer.identifier}` +
          `/default/${params.date}/${layer.tileMatrixSet}/${z}/${y}/${x}.${layer.format}`
        );
      },
      timeoutMs: FETCH_TIMEOUT_MS,
      fallbackContentType: ({ params }) =>
        GIBS_LAYER_BY_ID.get(params.layerId as GibsLayerId)?.format === "jpg"
          ? "image/jpeg"
          : "image/png",
      cacheControl: "no-store",
    }),
    { rateLimitTier: "tile" },
  );
}
