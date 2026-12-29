import {
  haversineDistance,
  type LngLat,
  matchKey,
  type OfflinePackageBbox,
  prefixedStorageKey,
} from "@openmapx/core";
import { locales } from "@openmapx/i18n/locale";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { idbDelete, idbGet, idbKeys, idbSet } from "../idbStore";
import { offlineMapCredits } from "../map";
import { withOfflinePackageLock } from "../offlineAreas/packageLock";
import {
  OfflinePackageOpenError,
  type OfflinePackageResolver,
} from "../offlineAreas/packageResolver";
import { readTileNames, type TileAddress, type TileName } from "./tileNames";

/** Raise the number when the stored form or `matchKey` changes; older blocks are then built again. */
const INDEX_VERSION = `2:${locales.join()}`;
/** OpenMapTiles has every name and house number in its zoom-14 tiles, and in those below them. */
const NAME_ZOOM = 14;
/** A block holds the tiles below one tile this many levels up: 16 × 16 of them. */
const BLOCK_LEVELS = 4;
/** Blocks whose names stay in memory, and tiles kept while a house number is typed. */
const RECENT_BLOCKS = 48;
const RECENT_TILES = 24;
/** Bounded concurrency for reading tiles in a block and deleting stored name keys. */
const TILE_READ_CONCURRENCY = 16;
const DELETE_CONCURRENCY = 16;

/** A name with the folded forms it is searched by: `| brandenburger tor| brandenburg gate|`. */
export interface IndexedName extends TileName {
  key: string;
}

export interface IndexBlock {
  packageId: string;
  /** Who supplied the names. */
  contributors: Attribution[];
  /** The tile this block's names lie in. */
  area: TileAddress;
  nameZoom: number;
  center: LngLat;
  /** Settlements and districts, which also say where the other names are. */
  places: IndexedName[];
}

/**
 * Names as lines of `key TAB json`, so a search scans one string and parses only
 * its matches. A block has two such records. The settlements are kept apart,
 * since every visit needs those of all blocks, but the other names only of the
 * blocks around the map.
 */
interface StoredLines {
  version: string;
  lines: string;
}

type BlockArea = Omit<IndexBlock, "places">;

/** A downloaded area with its most detailed tiles, which have every name and every place. */
export interface SearchableArea {
  packageId: string;
  contributors: Attribution[];
  bbox: OfflinePackageBbox;
  nameZoom: number;
}

export interface PrepareProgress {
  done: number;
  total: number;
}

export interface PrepareOptions {
  onProgress?: (progress: PrepareProgress) => void;
  signal?: AbortSignal;
}

type Resolver = Pick<
  OfflinePackageResolver,
  "compatiblePackageIds" | "get" | "openReader" | "packageForCoordinate"
>;

function encodeName({ id, type, rawCategory, coordinates, names, fame }: TileName): string {
  const keys = new Set(Object.values(names).map(matchKey));
  keys.delete("");
  if (keys.size === 0) return "";
  const key = `${[...keys].map((folded) => `| ${folded}`).join("")}|`;
  return `${key}\t${JSON.stringify([id, type, rawCategory, coordinates, names, fame])}\n`;
}

/** The name on the line that starts at `start`. */
export function decodeName(lines: string, start: number): IndexedName {
  const tab = lines.indexOf("\t", start);
  const [id, type, rawCategory, coordinates, names, fame] = JSON.parse(
    lines.slice(tab + 1, lines.indexOf("\n", tab)),
  );
  return { key: lines.slice(start, tab), id, type, rawCategory, coordinates, names, fame };
}

function decodeAll(lines: string): IndexedName[] {
  const names: IndexedName[] = [];
  for (let start = 0; start < lines.length; start = lines.indexOf("\n", start) + 1)
    names.push(decodeName(lines, start));
  return names;
}

export function tileAt([lng, lat]: LngLat, z: number): TileAddress {
  const size = 2 ** z;
  const clamp = (value: number) => Math.min(size - 1, Math.max(0, Math.floor(value)));
  const sine = Math.sin((lat * Math.PI) / 180);
  return {
    z,
    x: clamp(((lng + 180) / 360) * size),
    y: clamp((0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * size),
  };
}

function centerOf({ z, x, y }: TileAddress): LngLat {
  const size = 2 ** z;
  const mercator = Math.PI * (1 - (2 * (y + 0.5)) / size);
  return [((x + 0.5) / size) * 360 - 180, (Math.atan(Math.sinh(mercator)) * 180) / Math.PI];
}

export function tilesOf(
  { west, south, east, north }: OfflinePackageBbox,
  z: number,
): TileAddress[] {
  const first = tileAt([west, north], z);
  const last = tileAt([east, south], z);
  const tiles: TileAddress[] = [];
  for (let y = first.y; y <= last.y; y++)
    for (let x = first.x; x <= last.x; x++) tiles.push({ z, x, y });
  return tiles;
}

const packagePrefix = (packageId: string) =>
  prefixedStorageKey("offlineSearchIndex", `${packageId}/`);
const blockKey = ({ packageId, area: { z, x, y } }: BlockArea) =>
  `${packagePrefix(packageId)}${z}/${x}/${y}`;
const placesKey = (block: BlockArea) => `${blockKey(block)}/places`;

async function storedLines(key: string): Promise<string | undefined> {
  const stored = await idbGet<StoredLines>(key);
  return stored?.version === INDEX_VERSION ? stored.lines : undefined;
}
const storeLines = (key: string, lines: string) =>
  idbSet(key, { version: INDEX_VERSION, lines } satisfies StoredLines);

/** Keeps the `limit` most recently used values of a map. */
function remember<T>(recent: Map<string, T>, key: string, value: T, limit: number): T {
  recent.delete(key);
  recent.set(key, value);
  const [oldest] = recent.keys();
  if (recent.size > limit && oldest !== undefined) recent.delete(oldest);
  return value;
}

async function deleteKeys(keys: readonly string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
    await Promise.all(keys.slice(i, i + DELETE_CONCURRENCY).map((key) => idbDelete(key)));
  }
}

/** Deletes an area's names. Call it under the lock of the removal, before the area itself goes. */
export async function deleteStoredNames(packageId: string): Promise<void> {
  await deleteKeys(await idbKeys(packagePrefix(packageId)));
}

/** Deletes the names of areas that went without a removal, for example because the browser evicted them. */
export async function deleteOrphanedNames(packageIds: readonly string[]): Promise<void> {
  const kept = packageIds.map(packagePrefix);
  const orphaned = (await idbKeys(prefixedStorageKey("offlineSearchIndex", ""))).filter(
    (key) => !kept.some((prefix) => key.startsWith(prefix)),
  );
  await deleteKeys(orphaned);
}

/**
 * The names in the downloaded areas, read from their map tiles and kept in
 * IndexedDB. A stored block only saves reading the tiles again: a missing,
 * outdated or evicted one is built from the archive when it is needed.
 */
export class OfflineNameIndex {
  private readonly ready = new Map<string, IndexBlock>();
  /** Blocks being read, with the signals of everyone who waits for them. */
  private readonly loading = new Map<
    string,
    { block: Promise<IndexBlock>; waiting: (AbortSignal | undefined)[] }
  >();
  private readonly recentNames = new Map<string, string>();
  private readonly recentTiles = new Map<string, Uint8Array | undefined>();

  /** `isStored` looks an area up on the device: another tab can remove one the resolver still has. */
  constructor(
    private readonly resolver: Resolver,
    private readonly isStored: (packageId: string) => Promise<boolean>,
  ) {}

  /** The downloaded areas that can be searched. */
  async packageIds(): Promise<string[]> {
    const ids = this.resolver.compatiblePackageIds();
    const stored = await Promise.all(ids.map((id) => this.isStored(id).catch(() => true)));
    return ids.filter((_, at) => stored[at]);
  }

  async areas(): Promise<SearchableArea[]> {
    return (await this.packageIds()).flatMap((packageId) => {
      const manifest = this.resolver.get(packageId)?.manifest;
      if (!manifest) return [];
      const { bbox, minZoom, maxZoom } = manifest.coverage;
      return {
        packageId,
        contributors: snapshotContributors(offlineMapCredits([{ manifest }])),
        bbox,
        nameZoom: Math.min(Math.max(minZoom, NAME_ZOOM), maxZoom),
      };
    });
  }

  async tileReader(packageId: string) {
    return this.resolver.openReader(packageId);
  }

  /** The blocks that can be searched now. */
  async readyBlocks(): Promise<IndexBlock[]> {
    const packageIds = await this.packageIds();
    for (const [key, { packageId }] of this.ready)
      if (!packageIds.includes(packageId)) {
        this.ready.delete(key);
        this.recentNames.delete(key);
      }
    return [...this.ready.values()];
  }

  /**
   * Makes every downloaded area searchable, starting with `near`. Returns
   * whether all of them could be read.
   */
  async prepare(
    near: LngLat | null,
    { onProgress, signal }: PrepareOptions = {},
  ): Promise<boolean> {
    const wanted = (await this.areas()).flatMap(({ packageId, contributors, bbox, nameZoom }) =>
      tilesOf(bbox, Math.max(0, nameZoom - BLOCK_LEVELS)).map((area) => ({
        packageId,
        contributors,
        area,
        nameZoom,
        center: centerOf(area),
      })),
    );
    if (near)
      wanted.sort((a, b) => haversineDistance(a.center, near) - haversineDistance(b.center, near));

    const unreadable = new Map<string, "archive" | "block">();
    let done = 0;
    for (const block of wanted) {
      if (signal?.aborted) return false;
      done++;
      if (this.ready.has(blockKey(block))) continue;
      if (unreadable.get(block.packageId) !== "archive") {
        try {
          await this.load(block, signal);
        } catch (error) {
          if (signal?.aborted) return false;
          // A damaged tile leaves its block for the next visit. Other blocks
          // in the same download can still be indexed and searched.
          unreadable.set(
            block.packageId,
            error instanceof OfflinePackageOpenError ? "archive" : "block",
          );
        }
      }
      onProgress?.({ done, total: wanted.length });
    }
    if (unreadable.size === 0) return true;
    // An area removed meanwhile is not a damaged one.
    return !(await this.packageIds()).some((id) => unreadable.has(id));
  }

  /** The searchable lines of a block; see {@link StoredLines}. */
  async names(block: IndexBlock, signal?: AbortSignal): Promise<string> {
    const key = blockKey(block);
    const names =
      this.recentNames.get(key) ??
      (await storedLines(key)) ??
      (await this.build(block, () => signal?.throwIfAborted())).names;
    return remember(this.recentNames, key, names, RECENT_BLOCKS);
  }

  /** Which of the areas the map shows at a position. */
  areaShownAt(position: LngLat, packageIds: readonly string[]): string | undefined {
    return this.resolver.packageForCoordinate(position, packageIds)?.id;
  }

  /** Orders names that overlapping areas have at one position, the area that the map shows there first. */
  byPreference<T extends { block: IndexBlock }>(names: readonly T[], position: LngLat): T[] {
    const left = [...names];
    const ordered: T[] = [];
    while (left.length) {
      const ids = left.map(({ block }) => block.packageId);
      const shown = this.areaShownAt(position, ids);
      ordered.push(...left.splice(Math.max(0, ids.indexOf(shown ?? "")), 1));
    }
    return ordered;
  }

  /** The map tile that holds a name of the block. */
  async tile(block: IndexBlock, coordinates: LngLat) {
    const address = tileAt(coordinates, block.nameZoom);
    const { z, x, y } = address;
    const key = `${block.packageId}/${z}/${x}/${y}`;
    const reader = await this.resolver.openReader(block.packageId);
    const bytes = this.recentTiles.get(key) ?? (await reader.tile(z, x, y));
    return { address, bytes: remember(this.recentTiles, key, bytes, RECENT_TILES) };
  }

  /** Reads a block once for everyone who asks for it, until all of them have left. */
  private load(block: BlockArea, signal: AbortSignal | undefined): Promise<IndexBlock> {
    const key = blockKey(block);
    const running = this.loading.get(key);
    if (running) {
      running.waiting.push(signal);
      return running.block;
    }
    const waiting = [signal];
    const finish = () => {
      if (this.loading.get(key)?.waiting === waiting) this.loading.delete(key);
    };
    const loaded = this.places(block, () => {
      if (!waiting.every((each) => each?.aborted)) return;
      finish();
      throw new DOMException("Nobody waits for these names", "AbortError");
    })
      .then((places) => {
        const next = { ...block, places: decodeAll(places) };
        this.ready.set(key, next);
        return next;
      })
      .finally(finish);
    this.loading.set(key, { block: loaded, waiting });
    return loaded;
  }

  private async places(block: BlockArea, checkWanted: () => void): Promise<string> {
    const stored = await storedLines(placesKey(block));
    if (stored !== undefined) return stored;
    const { places, names } = await this.build(block, checkWanted);
    // The closest blocks come first and are searched first, so later ones do not replace them.
    if (this.recentNames.size < RECENT_BLOCKS) this.recentNames.set(blockKey(block), names);
    return places;
  }

  /** Reads the names of a block from the map tiles and stores them. */
  private async build(block: BlockArea, checkWanted: () => void) {
    const { packageId, area, nameZoom } = block;
    const coverage = this.resolver.get(packageId)?.manifest.coverage;
    if (!coverage) throw new OfflinePackageOpenError("offline package is gone");
    const reader = await this.resolver.openReader(packageId);
    const levels = nameZoom - area.z;
    const first = tileAt([coverage.bbox.west, coverage.bbox.north], nameZoom);
    const last = tileAt([coverage.bbox.east, coverage.bbox.south], nameZoom);
    const from = (start: number, limit: number) => Math.max(start << levels, limit);
    const to = (start: number, limit: number) => Math.min(((start + 1) << levels) - 1, limit);

    const coords: Array<{ x: number; y: number }> = [];
    for (let y = from(area.y, first.y); y <= to(area.y, last.y); y++) {
      for (let x = from(area.x, first.x); x <= to(area.x, last.x); x++) {
        coords.push({ x, y });
      }
    }

    const placesParts: string[] = [];
    const namesParts: string[] = [];
    for (let i = 0; i < coords.length; i += TILE_READ_CONCURRENCY) {
      checkWanted();
      const batchEnd = Math.min(i + TILE_READ_CONCURRENCY, coords.length);
      const batchPromises: Array<Promise<Uint8Array | undefined>> = [];
      let launchError: unknown;
      let hasLaunchError = false;
      for (let j = i; j < batchEnd; j++) {
        try {
          checkWanted();
          const coord = coords[j];
          if (!coord) continue;
          batchPromises.push(reader.tile(nameZoom, coord.x, coord.y));
        } catch (error) {
          launchError = error;
          hasLaunchError = true;
          break;
        }
      }
      const settled = await Promise.allSettled(batchPromises);
      if (hasLaunchError) {
        throw launchError;
      }
      let rejection: { has: true; reason: unknown } | { has: false } = { has: false };
      for (const outcome of settled) {
        if (outcome.status === "rejected") {
          rejection = { has: true, reason: outcome.reason };
          break;
        }
      }
      if (rejection.has) {
        checkWanted();
        if (!(await reader.canReadHeader()))
          throw new OfflinePackageOpenError("offline archive is unavailable", {
            cause: rejection.reason,
          });
        throw rejection.reason;
      }
      for (let j = 0; j < settled.length; j++) {
        checkWanted();
        const outcome = settled[j];
        if (!outcome || outcome.status !== "fulfilled") continue;
        const bytes = outcome.value;
        const coord = coords[i + j];
        if (!bytes || !coord) continue;
        for (const name of readTileNames(bytes, { z: nameZoom, x: coord.x, y: coord.y })) {
          const encoded = encodeName(name);
          if (!encoded) continue;
          if (name.type === "region") placesParts.push(encoded);
          else namesParts.push(encoded);
        }
      }
    }
    const built = { places: placesParts.join(""), names: namesParts.join("") };
    // Under the lock of downloads and removals, in every tab, so names never outlive their area.
    // While it is busy they are not stored, only used, and read again at the next visit.
    await withOfflinePackageLock(packageId, "store-names", async () => {
      if (!(await this.isStored(packageId))) return;
      await storeLines(blockKey(block), built.names);
      await storeLines(placesKey(block), built.places);
    }).catch(() => {});
    return built;
  }
}
