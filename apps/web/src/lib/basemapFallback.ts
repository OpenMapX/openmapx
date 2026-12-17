import { type CoveragePolygon, relateCoverage } from "@openmapx/core/coverage";
import type { Map as MapLibreMap, VectorTileSource } from "maplibre-gl";
import type { NativeBasemapCandidate } from "@/integration-api/overlay/nativeBasemap";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { MAPTILER_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION } from "./baseMapAttributions";
import { hostedVectorTileJson } from "./map";
import type { MapLibreRuntime } from "./maplibreRuntime";

interface TileCoordinate {
  z: number;
  x: number;
  y: number;
}

/** Canonical XYZ tiles never cross the seam, even on a wrapped map. */
export function usesHostedTile(
  coverage: readonly CoveragePolygon[],
  { z, x, y }: TileCoordinate,
): boolean {
  const size = 2 ** z;
  const longitude = (column: number) => (column / size) * 360 - 180;
  const latitude = (row: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / size))) * 180) / Math.PI;
  const relation = relateCoverage(coverage, [
    longitude(x),
    latitude(y + 1),
    longitude(x + 1),
    latitude(y),
  ]);
  // Overview tiles can contain the entire extract. At street scales retain
  // local detail up to its edge, without compositing two vector payloads.
  return relation === "not-covered" || (relation === "partial" && z <= 7);
}

/** Fetch each producer's TileJSON only when first needed, sharing concurrent
 * lookups. A cancelled tile must not abort discovery for its neighbours. */
function tileTemplate(url: string) {
  let pending: Promise<string> | undefined;
  async function load() {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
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

let sequence = 0;

/** One scheme per live viewport. Preview maps and pending style swaps must
 * never change the producer or coverage of tiles on an installed map. */
export function createBasemapFallback(env: ClientEnv) {
  const fallback = env.basemapFallback;
  if (!fallback || !env.tilesUrl) return;
  const scheme = `openmapx-basemap-${++sequence}`;
  const template = `${scheme}://tiles/{z}/{x}/{y}`;
  const local = tileTemplate(env.tilesUrl);
  const hosted = tileTemplate(hostedVectorTileJson(env, fallback.provider));
  const credit =
    fallback.provider === "openfreemap" ? OPENFREEMAP_ATTRIBUTION : MAPTILER_ATTRIBUTION;
  const decisions = new WeakMap<TileCoordinate, boolean>();
  return {
    register(maplibre: Pick<MapLibreRuntime, "addProtocol" | "removeProtocol">) {
      maplibre.addProtocol(scheme, async ({ url }, { signal }) => {
        const match = /:\/\/tiles\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
        if (!match) throw new Error("Invalid basemap tile");
        const z = Number(match[1]);
        const x = Number(match[2]);
        const y = Number(match[3]);
        if (z > 14 || x >= 2 ** z || y >= 2 ** z) throw new Error("Invalid basemap coordinate");
        const resolve = usesHostedTile(fallback.coverage, { z, x, y }) ? hosted : local;
        signal.throwIfAborted();
        const tileUrl = (await resolve()).replace("{z}/{x}/{y}", `${z}/${x}/${y}`);
        const response = await fetch(tileUrl, { signal });
        if (!response.ok) throw new Error(`Basemap tile failed: ${response.status}`);
        return {
          data: await response.arrayBuffer(),
          cacheControl: response.headers.get("cache-control") ?? undefined,
          expires: response.headers.get("expires") ?? undefined,
        };
      });
      return () => maplibre.removeProtocol(scheme);
    },
    apply(candidate: NativeBasemapCandidate) {
      const source = candidate.style.sources.openmaptiles;
      if (candidate.offline || source?.type !== "vector" || source.url !== env.tilesUrl) return;
      // Do not inherit the regional TileJSON bounds. Managed OpenMapTiles
      // and both hosted v3 sources overzoom the canonical z14 tiles.
      candidate.style.sources.openmaptiles = {
        type: "vector",
        tiles: [template],
        maxzoom: 14,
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
        const id = coordinate.canonical;
        let outside = decisions.get(id);
        if (outside === undefined) {
          outside = usesHostedTile(fallback.coverage, id);
          decisions.set(id, outside);
        }
        if (outside) return [credit];
      }
      return [];
    },
  };
}
