import { createReadStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { atomicWriteFile } from "../../utils/atomic-write.js";
import { readGraphGeneration } from "./graph-generation.js";
import { assertWayFileReady, graphDirectory, requestTrafficMaintenance } from "./maintenance.js";
import {
  buildShortcutIndex,
  defaultShortcutIndexPath,
  loadShortcutIndex,
  type ShortcutEdges,
  saveShortcutIndex,
  waysToEdgesDigest,
} from "./shortcut-edges.js";

/** Hard-coded output filename of `valhalla_ways_to_edges`: no output flag exists. */
const WAY_EDGES_FILENAME = "way_edges.txt";

export interface WayEdge {
  forward: boolean;
  level: number;
  tile: number;
  index: number;
}

/**
 * Decodes a Valhalla `GraphId` 64-bit bitfield (source: `graphid.h`):
 * level = bits 0-2 (3 bits), tileid = bits 3-24 (22 bits), index = bits 25-45
 * (21 bits). Pure: no I/O.
 */
export function decodeGraphId(raw: bigint): { level: number; tile: number; index: number } {
  const level = Number(raw & 0x7n);
  const tile = Number((raw >> 3n) & 0x3fffffn);
  const index = Number((raw >> 25n) & 0x1fffffn);
  return { level, tile, index };
}

interface TrafficLogger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface RefreshWaysToEdgesDeps {
  /** Where to write the filtered JSON map. Defaults under `DATA_DIR`. */
  outputPath?: string;
  /** Where to write the shortcut index. Defaults under `DATA_DIR`. */
  shortcutIndexPath?: string;
  /** Test seam: invoked instead of reading the graph tiles beside `way_edges.txt`. */
  buildShortcutIndex?: (coveredEdges: Iterable<WayEdge>) => ReturnType<typeof buildShortcutIndex>;
  /** Test seam: invoked instead of reading the generation record beside `traffic.tar`. */
  readGraphGeneration?: () => Promise<string>;
  logger?: TrafficLogger;
}

export interface RefreshWaysToEdgesResult {
  wayCount: number;
  edgeCount: number;
  /**
   * Shortcut edges above the covered edges, or `null` when the graph tiles
   * could not be read: the map is still written, and the live writer then
   * leaves shortcut records empty until a later refresh succeeds.
   */
  shortcutCount?: number | null;
}

/**
 * `valhalla_ways_to_edges` writes `<tile_dir>/way_edges.txt` inside the Valhalla
 * container. That tile directory sits beside `traffic.tar` in Valhalla's
 * `osm-pbf` directory, which data-manager sees under `/data`, so the file is
 * readable here directly. Streaming it line-by-line matters: on a planet graph
 * it covers every routable way and is far too large to hold as a string.
 */
export function defaultWayEdgesPath(): string {
  return join(graphDirectory(), "valhalla_tiles", WAY_EDGES_FILENAME);
}

async function* defaultReadWayEdgesLines(path: string): AsyncGenerator<string> {
  const rl = createInterface({ input: createReadStream(path, "utf8") });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
  }
}

/** Path of the JSON way→edge map `refreshWaysToEdges` writes and `loadWaysToEdges` reads. */
export function defaultOutputPath(): string {
  return join(process.env.DATA_DIR ?? "/data", "traffic", "ways_to_edges.json");
}

/**
 * Parses one `way_edges.txt` line (`<osm_way_id>,<forward:0|1>,<graphid>[,
 * <forward>,<graphid>…]`) returning the way id and its decoded edges, or
 * `null` when the way id isn't in `coveredWayIds` (the line is skipped
 * without being fully parsed) or the line is blank/malformed.
 */
function parseWayEdgesLine(
  line: string,
  coveredWayIds: Set<number>,
): { wayId: number; edges: WayEdge[] } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(",");
  const wayId = Number(parts[0]);
  if (!Number.isFinite(wayId) || !coveredWayIds.has(wayId)) return null;

  const edges: WayEdge[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const graphId = parts[i + 1];
    if (graphId === undefined) break;
    edges.push({ forward: parts[i] === "1", ...decodeGraphId(BigInt(graphId)) });
  }
  return { wayId, edges };
}

/**
 * Runs `valhalla_ways_to_edges` in the Valhalla container, then stream-parses
 * the resulting `way_edges.txt` (written to `<mjolnir.tile_dir>/way_edges.txt`:
 * a hard-coded name, there is no output flag), keeping only lines whose way
 * id is in `coveredWayIds`.
 *
 * Scale seam: the stream-filter step never materializes the unfiltered
 * planet-scale file (every routable way) in memory, only covered lines are
 * parsed and kept. The resulting filtered JSON map is fine to hold fully in
 * memory up to roughly 10^5-10^6 covered ways; past that, swap the on-disk
 * storage for a tile-partitioned or binary keyed store behind the same
 * `loadWaysToEdges` signature.
 */
export async function refreshWaysToEdges(
  coveredWayIds: Set<number>,
  deps: RefreshWaysToEdgesDeps = {},
): Promise<RefreshWaysToEdgesResult> {
  await requestTrafficMaintenance({ plan: "refreshWaysToEdges" });
  return filterWaysToEdges(coveredWayIds, deps);
}

/** Filter the raw map already published by the watchdog for this graph. */
export async function filterWaysToEdges(
  coveredWayIds: Set<number>,
  deps: RefreshWaysToEdgesDeps = {},
): Promise<RefreshWaysToEdgesResult> {
  const wayEdgesPath = defaultWayEdgesPath();
  const graphGeneration = deps.readGraphGeneration ?? (() => readGraphGeneration(graphDirectory()));
  const generation = await graphGeneration();
  await assertWayFileReady(graphDirectory());
  const before = await stat(wayEdgesPath, { bigint: true });

  const result: Record<number, WayEdge[]> = {};
  let edgeCount = 0;
  for await (const line of defaultReadWayEdgesLines(wayEdgesPath)) {
    const parsed = parseWayEdgesLine(line, coveredWayIds);
    if (!parsed) continue;
    result[parsed.wayId] = parsed.edges;
    edgeCount += parsed.edges.length;
  }

  const after = await stat(wayEdgesPath, { bigint: true });
  await assertWayFileReady(graphDirectory());
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.ctimeNs !== after.ctimeNs ||
    before.size !== after.size
  )
    throw new Error("Valhalla way file changed during indexing");
  const outputPath = deps.outputPath ?? defaultOutputPath();
  // Negative lookups belong to this filtered map and graph only. Do not
  // create a fake edge or suppress a retry for an ID we never looked up.
  const absentWayIds = [...coveredWayIds].filter((id) => !Object.hasOwn(result, id));
  const json = JSON.stringify({ graphGeneration: generation, ways: result, absentWayIds });

  // The shortcut index goes first and names the map and the graph it belongs
  // to, so a reader never pairs a new map with the previous map's shortcuts:
  // until the map below replaces the old one, the old map simply has no
  // matching index.
  let shortcutCount: number | null = null;
  const shortcutIndexPath = deps.shortcutIndexPath ?? defaultShortcutIndexPath();
  try {
    const coveredEdges = Object.values(result).flat();
    const index = await (
      deps.buildShortcutIndex ??
      ((edges: Iterable<WayEdge>) => buildShortcutIndex(dirname(wayEdgesPath), edges))
    )(coveredEdges);
    if ((await graphGeneration()) !== generation)
      throw new Error("The graph changed while its tiles were read");
    await saveShortcutIndex(shortcutIndexPath, index, {
      waysToEdgesDigest: waysToEdgesDigest(json),
      graphGeneration: generation,
    });
    shortcutCount = index.shortcuts.length;
    deps.logger?.info("ways-to-edges: shortcut index refreshed", { ...index.stats });
  } catch (err) {
    // The map still serves every search that travels regular edges, so it is
    // written regardless. The previous index goes: it must not outlive a
    // refresh that could not confirm it.
    await rm(shortcutIndexPath, { force: true }).catch(() => undefined);
    deps.logger?.warn?.(
      "ways-to-edges: shortcut index failed; shortcuts stay without live traffic",
      {
        err: (err as Error).message,
      },
    );
  }

  if ((await graphGeneration()) !== generation)
    throw new Error("The graph changed while its tiles were read");
  // The map is rebuildable; readers need atomic visibility without blocking on fsync.
  await atomicWriteFile(outputPath, json, {
    durability: "visibility",
    createParentDirectory: true,
  });

  const wayCount = Object.keys(result).length;
  deps.logger?.info("ways-to-edges: refreshed", {
    wayCount,
    absentWays: absentWayIds.length,
    edgeCount,
    shortcutCount,
    outputPath,
  });
  return { wayCount, edgeCount, shortcutCount };
}

function parseWaysToEdges(raw: string, generation: string) {
  const parsed = JSON.parse(raw) as {
    graphGeneration: string;
    ways: Record<string, WayEdge[]>;
    absentWayIds?: number[];
  };
  if (parsed.graphGeneration !== generation) throw Error("Way map belongs to a different graph");
  return {
    waysToEdges: new Map(
      Object.entries(parsed.ways).map(([wayId, edges]) => [Number(wayId), edges]),
    ),
    absentWayIds: new Set(parsed.absentWayIds),
  };
}

/** Reads the JSON map written by `refreshWaysToEdges` back into a `Map`. */
export async function loadWaysToEdges(
  deps: { path?: string } = {},
): Promise<Map<number, WayEdge[]>> {
  return parseWaysToEdges(
    await readFile(deps.path ?? defaultOutputPath(), "utf8"),
    await readGraphGeneration(graphDirectory()),
  ).waysToEdges;
}

/**
 * The map together with the shortcut index built for exactly that map from
 * the graph that is current. `shortcuts` is `null` when no index matches both:
 * none was written yet, the last refresh could not read the graph tiles, the
 * file is unreadable, or the index is stale. A stale map fails the whole read.
 */
export async function loadWaysToEdgesWithShortcuts(
  deps: { path?: string; shortcutIndexPath?: string; graphDirectory?: string } = {},
): Promise<{
  waysToEdges: Map<number, WayEdge[]>;
  absentWayIds: Set<number>;
  shortcuts: ShortcutEdges[] | null;
}> {
  const raw = await readFile(deps.path ?? defaultOutputPath(), "utf8");
  const generation = await readGraphGeneration(deps.graphDirectory ?? graphDirectory());
  const map = parseWaysToEdges(raw, generation);
  let shortcuts: ShortcutEdges[] | null = null;
  try {
    shortcuts = await loadShortcutIndex(deps.shortcutIndexPath ?? defaultShortcutIndexPath(), {
      waysToEdgesDigest: waysToEdgesDigest(raw),
      graphGeneration: generation,
    });
  } catch {
    // An unreadable index is no index; the map must still load.
  }
  return { ...map, shortcuts };
}
