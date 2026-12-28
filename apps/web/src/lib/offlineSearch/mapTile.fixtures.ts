import { type Feature, fromGeojsonVt } from "@maplibre/vt-pbf";
import type { LngLat, OfflinePackageBbox } from "@openmapx/core";
import type { OfflinePackageResolver } from "../offlineAreas/packageResolver";
import type { OfflinePackageRecord } from "../offlineAreas/types";
import type { TileAddress } from "./tileNames";

type Tags = Record<string, string | number>;

const EXTENT = 4096;
/** Tiles repeat what lies this far outside their edge. */
const MARGIN = 256;

/** The position inside `tile`, in tile units, of a coordinate. */
function pointIn({ z, x, y }: TileAddress, [lng, lat]: LngLat): [number, number] {
  const size = 2 ** z;
  const sine = Math.sin((lat * Math.PI) / 180);
  const column = ((lng + 180) / 360) * size;
  const row = (0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * size;
  return [Math.round((column - x) * EXTENT), Math.round((row - y) * EXTENT)];
}

/** Named features by OpenMapTiles layer: a point for one position, a line for several. */
export type MapLayers = Record<string, { id?: number; tags: Tags; at: LngLat | LngLat[] }[]>;

/** An OpenMapTiles tile with the features in it and in its margin. */
export function mapTile(tile: TileAddress, layers: MapLayers): Uint8Array | undefined {
  const encoded = Object.entries(layers).flatMap(([name, features]) => {
    const inside = features.flatMap(({ id, tags, at }): Feature[] => {
      const line = typeof at[0] === "number" ? undefined : (at as LngLat[]);
      const points = (line ?? [at as LngLat]).map((point) => pointIn(tile, point));
      const near = (value: number) => value >= -MARGIN && value < EXTENT + MARGIN;
      if (!points.some(([x, y]) => near(x) && near(y))) return [];
      return line && !("housenumber" in tags)
        ? [{ id, type: 2, tags, geometry: [points] }]
        : [{ id, type: 1, tags, geometry: points }];
    });
    return inside.length ? [[name, { features: inside }] as const] : [];
  });
  if (encoded.length === 0) return undefined;
  return fromGeojsonVt(Object.fromEntries(encoded), { version: 2, extent: EXTENT });
}

export interface DownloadedArea {
  id: string;
  bbox: OfflinePackageBbox;
  layers: MapLayers;
  /** Tiles of zoom 0 to 14 unless given. */
  minZoom?: number;
  maxZoom?: number;
}

/** A resolver over downloaded areas, of which the map prefers the first, with the tiles that were read. */
export function downloadedAreas(areas: DownloadedArea[]) {
  const read: string[] = [];
  const resolver: Pick<
    OfflinePackageResolver,
    "compatiblePackageIds" | "get" | "openReader" | "packageForCoordinate"
  > = {
    compatiblePackageIds: () => areas.map(({ id }) => id),
    packageForCoordinate(_, allowed) {
      const preferred = areas.find(({ id }) => !allowed || allowed.includes(id));
      return preferred && this.get(preferred.id);
    },
    get(packageId) {
      const area = areas.find(({ id }) => id === packageId);
      const { bbox, minZoom = 0, maxZoom = 14 } = area ?? {};
      const coverage = bbox && { bbox, minZoom, maxZoom };
      const manifest = { coverage, attribution: ["Map data of the town"] };
      return coverage && ({ id: packageId, manifest } as OfflinePackageRecord);
    },
    async openReader(packageId) {
      const area = areas.find(({ id }) => id === packageId);
      if (!area) throw new Error("no such area");
      const tile = async (z: number, x: number, y: number) => {
        read.push(`${packageId}/${z}/${x}/${y}`);
        return mapTile({ z, x, y }, area.layers);
      };
      return { tile, canReadHeader: async () => true } as Awaited<
        ReturnType<OfflinePackageResolver["openReader"]>
      >;
    },
  };
  const isStored = async (packageId: string) => areas.some(({ id }) => id === packageId);
  return { resolver, read, isStored };
}
