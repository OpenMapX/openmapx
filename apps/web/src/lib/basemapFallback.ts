import { type CoveragePolygon, relateCoverage } from "@openmapx/core/coverage";
import type { Map as MapLibreMap, VectorTileSource } from "maplibre-gl";
import type { NativeBasemapCandidate } from "@/integration-api/overlay/nativeBasemap";
import type { BasemapEnv } from "@/integration-api/runtime/env";
import { clientLog } from "@/lib/clientLog";
import { MAPTILER_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION } from "./baseMapAttributions";
import { hostedVectorTileJson } from "./map";
import type { MapLibreRuntime } from "./maplibreRuntime";

interface TileCoordinate {
  z: number;
  x: number;
  y: number;
}

// Managed OpenMapTiles archives and both hosted sources serve z0–14.
// MapLibre can render descendants sliced from the last available ancestor.
const MAX_ZOOM = 14;
const MAX_DECISIONS = 1024;

function envelope(polygon: CoveragePolygon) {
  let west = 180,
    east = -180,
    south = 90,
    north = -90;
  for (const ring of polygon.outer) {
    for (const [lon, lat] of ring) {
      west = Math.min(west, lon);
      east = Math.max(east, lon);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
    }
  }
  return { west, east, south, north, polygon };
}

/** One bounded decision cache per immutable coverage snapshot. Acquisition
 * and attribution both use the canonical XYZ of the bytes on the wire. */
export function hostedTileSelector(coverage: readonly CoveragePolygon[]) {
  const regions = coverage.map(envelope);
  const decisions = new Map<string, boolean>();
  return ({ z, x, y }: TileCoordinate) => {
    const scale = 2 ** Math.max(0, z - MAX_ZOOM);
    z = Math.min(z, MAX_ZOOM);
    x = Math.floor(x / scale);
    y = Math.floor(y / scale);
    const key = `${z}/${x}/${y}`;
    const cached = decisions.get(key);
    if (cached !== undefined) return cached;
    const size = 2 ** z;
    const longitude = (column: number) => (column / size) * 360 - 180;
    const latitude = (row: number) =>
      (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / size))) * 180) / Math.PI;
    const west = longitude(x),
      east = longitude(x + 1),
      south = latitude(y + 1),
      north = latitude(y);
    const hosted =
      regions.length > 0 &&
      !regions.some(
        (region) =>
          west >= region.west &&
          east <= region.east &&
          south >= region.south &&
          north <= region.north &&
          relateCoverage([region.polygon], [west, south, east, north]) === "covered",
      );
    if (decisions.size >= MAX_DECISIONS) {
      const oldest = decisions.keys().next().value;
      if (oldest !== undefined) decisions.delete(oldest);
    }
    decisions.set(key, hosted);
    return hosted;
  };
}

/** Fetch each producer's TileJSON only when first needed, sharing concurrent
 * lookups. A cancelled tile must not abort discovery for its neighbours. */
function tileTemplate(url: string, lifetime?: AbortSignal) {
  let pending: Promise<string> | undefined;
  async function load() {
    const response = await fetch(url, {
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "strict-origin",
      signal: lifetime
        ? AbortSignal.any([lifetime, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Basemap TileJSON failed: ${response.status}`);
    const { tiles } = await response.json();
    const template = tiles?.[0];
    if (
      typeof template !== "string" ||
      !template.includes("{z}/{x}/{y}") ||
      new URL(template, document.baseURI).origin !== new URL(url, document.baseURI).origin
    ) {
      throw new Error("Invalid basemap tile template");
    }
    return template;
  }
  return () =>
    (pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    }));
}

/** A permission read belongs only to callers already waiting in one frame.
 * New requests form a new group even while a previous check is in flight. */
function hostedTemplate(
  env: BasemapEnv,
  fallback: NonNullable<BasemapEnv["basemapFallback"]>,
  lifetime: AbortSignal,
) {
  type Waiting = {
    signal: AbortSignal;
    resolve: (value: string | undefined) => void;
    reject: (reason: unknown) => void;
  };
  let queue: Waiting[] = [];
  let frame: number | undefined;
  let loaded: Promise<string> | undefined;
  const load = tileTemplate(hostedVectorTileJson(env, fallback.provider), lifetime);
  async function allowed(batch: Waiting[]) {
    const active = () => !lifetime.aborted && batch.some((item) => !item.signal.aborted);
    if (!active()) return false;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
    const started = performance.now();
    const response = await fetch(`${env.apiUrl}/api/map-config/revision`, {
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (!response.ok) return false;
    const proof = await response.json();
    return (
      active() &&
      !signal.aborted &&
      proof?.revision === fallback.revision &&
      Number.isSafeInteger(proof.checkedAt) &&
      proof.checkedAt > 0 &&
      Number.isSafeInteger(proof.expiresAt) &&
      // Both timestamps use the API's clock. Deduct the entire round trip.
      proof.expiresAt - proof.checkedAt > performance.now() - started
    );
  }
  async function dispatch() {
    frame = undefined;
    const batch = queue;
    queue = [];
    try {
      if (!loaded) {
        if (!(await allowed(batch).catch(() => false))) {
          for (const item of batch) item.resolve(undefined);
          return;
        }
        loaded ??= load().catch((error) => {
          loaded = undefined;
          throw error;
        });
      }
      const template = await loaded;
      // TileJSON and each later frame can outlive an activation or revocation.
      const current = await allowed(batch).catch(() => false);
      for (const item of batch) item.resolve(current ? template : undefined);
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  }
  lifetime.addEventListener(
    "abort",
    () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      for (const item of queue) item.reject(lifetime.reason);
      queue = [];
    },
    { once: true },
  );
  return (signal: AbortSignal) =>
    new Promise<string | undefined>((resolve, reject) => {
      lifetime.throwIfAborted();
      queue.push({ signal, resolve, reject });
      frame ??= requestAnimationFrame(() => void dispatch());
    });
}

let sequence = 0;

/** One scheme per live viewport. Preview maps and pending style swaps must
 * never change the producer or coverage of tiles on an installed map. */
export function createBasemapFallback(env: BasemapEnv) {
  const fallback = env.basemapFallback;
  if (!fallback || !env.tilesUrl) return;
  const scheme = `openmapx-basemap-${++sequence}`;
  const template = `${scheme}://tiles/{z}/{x}/{y}`;
  const local = tileTemplate(env.tilesUrl);
  let style = new AbortController();
  let hosted = hostedTemplate(env, fallback, style.signal);
  const reset = () => {
    style.abort();
    style = new AbortController();
    hosted = hostedTemplate(env, fallback, style.signal);
  };
  const credit =
    fallback.provider === "openfreemap" ? OPENFREEMAP_ATTRIBUTION : MAPTILER_ATTRIBUTION;
  const isHosted = hostedTileSelector(fallback.coverage);
  return {
    register(maplibre: Pick<MapLibreRuntime, "addProtocol" | "removeProtocol">) {
      if (style.signal.aborted) reset();
      maplibre.addProtocol(scheme, async ({ url }, controller) => {
        const signal = AbortSignal.any([controller.signal, style.signal]);
        const match = /:\/\/tiles\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
        if (!match) throw new Error("Invalid basemap tile");
        const z = Number(match[1]);
        const x = Number(match[2]);
        const y = Number(match[3]);
        if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z)
          throw new Error("Invalid basemap coordinate");
        signal.throwIfAborted();
        const external = isHosted({ z, x, y });
        // MapLibre ascends the pyramid on an errored tile. A local miss must
        // finish as loaded and empty, since the parent may cross the boundary.
        try {
          const source = await (external ? hosted(signal) : local());
          signal.throwIfAborted();
          if (!source) return { data: new ArrayBuffer(0) };
          const tileUrl = source.replace("{z}/{x}/{y}", `${z}/${x}/${y}`);
          signal.throwIfAborted();
          const response = await fetch(tileUrl, {
            cache: "no-store",
            redirect: "error",
            referrerPolicy: "strict-origin",
            signal,
          });
          signal.throwIfAborted();
          if (!external && response.status === 404) return { data: new ArrayBuffer(0) };
          if (!response.ok) throw new Error(`Basemap tile failed: ${response.status}`);
          return {
            data: await response.arrayBuffer(),
            cacheControl: response.headers.get("cache-control") ?? undefined,
            expires: response.headers.get("expires") ?? undefined,
          };
        } catch (error) {
          signal.throwIfAborted();
          if (external) throw error;
          clientLog.warn("Local basemap tile unavailable", error);
          return { data: new ArrayBuffer(0) };
        }
      });
      return () => {
        style.abort();
        maplibre.removeProtocol(scheme);
      };
    },
    apply(candidate: NativeBasemapCandidate) {
      reset();
      const source = candidate.style.sources.openmaptiles;
      if (candidate.offline || source?.type !== "vector" || source.url !== env.tilesUrl) return;
      // Do not inherit the regional TileJSON bounds. Managed OpenMapTiles
      // and both hosted v3 sources overzoom the canonical z14 tiles.
      candidate.style.sources.openmaptiles = {
        type: "vector",
        tiles: [template],
        maxzoom: MAX_ZOOM,
        attribution: "",
      };
    },
    contributors(map: MapLibreMap | null) {
      const manager = map?.style?.tileManagers?.openmaptiles;
      const source = map?.getSource<VectorTileSource>("openmaptiles");
      if (
        !manager?.used ||
        !source ||
        manager.getSource() !== source ||
        source.type !== "vector" ||
        source.tiles?.[0] !== template
      )
        return [];
      for (const coordinate of manager.getVisibleCoordinates()) {
        const tile = manager.getTile(coordinate);
        if (!tile?.hasData() || !tile.latestFeatureIndex?.rawTileData?.byteLength) continue;
        if (isHosted(coordinate.canonical)) return [credit];
      }
      return [];
    },
  };
}
