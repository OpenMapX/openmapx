import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { atomicWriteFile } from "../../utils/atomic-write.js";
import {
  type GraphEdge,
  type GraphIdParts,
  type GraphTile,
  type GraphTileSource,
  listGraphTiles,
  openGraphTiles,
} from "./graph-tiles.js";
import { representableTrafficSpeed } from "./traffic-speed.js";

/**
 * Which regular edges each shortcut edge of the routing graph stands for.
 *
 * Valhalla contracts chains of regular edges on its highway and arterial
 * levels (0 and 1) into one shortcut edge each. Its bidirectional A* and its
 * cost matrix travel those shortcuts once they are far enough from both ends
 * of a trip and skip the regular edges underneath, and they read a shortcut's
 * live speed and closure from the shortcut's OWN record in `traffic.tar`
 * (`GraphTile::GetSpeed`, `GraphTile::IsClosed`). `valhalla_ways_to_edges`
 * lists regular edges only, so a writer that follows it leaves every shortcut
 * record empty: those searches then choose a route as if the roads under a
 * shortcut carried no jam and no closure. With this index the live writer
 * fills the shortcut records from the edges they replace.
 *
 * Recovery follows `shortcut_recovery_t::recover_shortcut` of Valhalla 3.9.3
 * (`src/baldr/shortcut_recovery.h`, MIT licence), the routine the engine
 * itself uses to unpack a shortcut into a path. Like there, a small share of
 * shortcuts cannot be recovered; their records stay empty.
 */

/** `Use::kConstruction` in Valhalla's `graphconstants.h`. */
const USE_CONSTRUCTION = 43;
/** No shortcut comes near this many edges; a walk that does is going in circles. */
const MAX_SHORTCUT_PARTS = 10_000;
/** Shortcuts recovered between two turns given to other work. */
const SHORTCUTS_PER_TURN = 2_000;
/** Shortcuts exist on the highway and arterial levels only. */
const SHORTCUT_LEVELS: readonly number[] = [0, 1];

/** Whether edges of hierarchy `level` can be replaced by a shortcut at all. */
export function mayLieUnderShortcut(level: number): boolean {
  return SHORTCUT_LEVELS.includes(level);
}

/** One regular edge under a shortcut. */
export interface ShortcutPart extends GraphIdParts {
  /** Length in metres. */
  length: number;
  /** The edge's own graph speed in km/h. */
  speed: number;
}

/** A shortcut and the regular edges it replaces, in driving order. */
export interface ShortcutEdges extends GraphIdParts {
  parts: ShortcutPart[];
  /**
   * Set when the chain could not be established. `parts` then holds every edge
   * the shortcut might replace, in no order. Such a shortcut gets no record;
   * the entry exists so that a closure on one of those edges is never taken
   * for one a search on the shortcut respects.
   */
  unrecovered?: true;
}

function sameNode(a: GraphIdParts, b: GraphIdParts): boolean {
  return a.index === b.index && a.tile === b.tile && a.level === b.level;
}

/** Whether a regular edge carries on the road a shortcut was built along. */
function continuesShortcut(edge: GraphEdge, shortcut: GraphEdge): boolean {
  return (
    !edge.isShortcut &&
    edge.forwardAccess === shortcut.forwardAccess &&
    edge.reverseAccess === shortcut.reverseAccess &&
    edge.sign === shortcut.sign &&
    edge.use === shortcut.use &&
    edge.classification === shortcut.classification &&
    edge.roundabout === shortcut.roundabout &&
    edge.link === shortcut.link &&
    edge.toll === shortcut.toll &&
    edge.destOnly === shortcut.destOnly &&
    edge.destOnlyHgv === shortcut.destOnlyHgv &&
    edge.surface === shortcut.surface &&
    edge.use !== USE_CONSTRUCTION
  );
}

/**
 * The regular edges shortcut `id` replaces, in driving order; `null` when the
 * edge is no shortcut or its chain cannot be established with certainty.
 */
export function recoverShortcut(tiles: GraphTileSource, id: GraphIdParts): ShortcutPart[] | null {
  const tile = tiles.tile(id.level, id.tile);
  if (!tile || id.index < 0 || id.index >= tile.edgeCount) return null;
  const shortcut = tile.edge(id.index);
  if (!shortcut.isShortcut) return null;

  // The chain starts with the edge this shortcut supersedes at its own node.
  const beginIndex = tile.beginNodeOf(id.index);
  const leaving = tile.nodeEdges(beginIndex);
  let current: GraphEdge | null = null;
  const parts: ShortcutPart[] = [];
  for (let i = leaving.first; i < leaving.first + leaving.count; i++) {
    const edge = tile.edge(i);
    if (shortcut.shortcutMask & edge.supersededMask) {
      current = edge;
      parts.push({
        level: tile.level,
        tile: tile.tile,
        index: i,
        length: edge.length,
        speed: edge.speed,
      });
      break;
    }
  }
  if (!current) return null;

  let beginNode: GraphIdParts = { level: tile.level, tile: tile.tile, index: beginIndex };
  let accumulated = current.length;
  // Lengths are whole metres, so a chain may differ from its shortcut by the
  // rounding of each edge.
  let roundoff = 1;
  while (!sameNode(current.endNode, shortcut.endNode)) {
    if (parts.length >= MAX_SHORTCUT_PARTS) return null;
    const node = current.endNode;
    const nodeTile: GraphTile | undefined = tiles.tile(node.level, node.tile);
    if (!nodeTile || node.index >= nodeTile.nodeCount) return null;
    const range = nodeTile.nodeEdges(node.index);
    let next: GraphEdge | null = null;
    for (let i = range.first; i < range.first + range.count; i++) {
      const edge = nodeTile.edge(i);
      // Never back the way the chain came.
      if (sameNode(beginNode, edge.endNode) || !continuesShortcut(edge, shortcut)) continue;
      next = edge;
      parts.push({
        level: nodeTile.level,
        tile: nodeTile.tile,
        index: i,
        length: edge.length,
        speed: edge.speed,
      });
      accumulated += edge.length;
      break;
    }
    roundoff = Math.round(parts.length * 0.5) + 1;
    if (!next || accumulated > shortcut.length + roundoff) return null;
    beginNode = node;
    current = next;
  }
  // Reaching the end node over a shorter chain means a different road was walked.
  if (accumulated < shortcut.length - roundoff) return null;
  return parts;
}

/**
 * Every regular edge shortcut `id` might replace, for a shortcut whose chain
 * {@link recoverShortcut} could not establish: all edges on walks from its
 * begin node that stay on the same kind of road and are no longer than the
 * shortcut. The real chain is one of those walks.
 *
 * Throws when a walk leads into a tile that is not on disk: the set would
 * then be cut short without saying so, and an edge beyond the gap would pass
 * for one under no shortcut.
 */
function possibleShortcutParts(tiles: GraphTileSource, id: GraphIdParts): ShortcutPart[] {
  const tile = tiles.tile(id.level, id.tile);
  if (!tile) return [];
  const shortcut = tile.edge(id.index);
  const found = new Map<string, ShortcutPart & { reached: number }>();
  const pending: Array<{
    node: GraphIdParts;
    from: GraphIdParts | null;
    length: number;
    edges: number;
  }> = [
    {
      node: { level: tile.level, tile: tile.tile, index: tile.beginNodeOf(id.index) },
      from: null,
      length: 0,
      edges: 0,
    },
  ];
  for (let at = pending.pop(); at; at = pending.pop()) {
    const nodeTile = tiles.tile(at.node.level, at.node.tile);
    if (!nodeTile || at.node.index >= nodeTile.nodeCount)
      throw new Error(
        `Graph tile ${at.node.level}:${at.node.tile} under an unrecovered shortcut is missing or incomplete`,
      );
    const range = nodeTile.nodeEdges(at.node.index);
    for (let i = range.first; i < range.first + range.count; i++) {
      const edge = nodeTile.edge(i);
      if ((at.from && sameNode(at.from, edge.endNode)) || !continuesShortcut(edge, shortcut))
        continue;
      const length = at.length + edge.length;
      if (length > shortcut.length + Math.round((at.edges + 1) * 0.5) + 1) continue;
      const key = `${nodeTile.level}:${nodeTile.tile}:${i}`;
      const seen = found.get(key);
      // A shorter way to the same edge leaves more of the shortcut to walk.
      if (seen && seen.reached <= length) continue;
      if (!seen && found.size >= MAX_SHORTCUT_PARTS)
        throw new Error("An unrecovered shortcut has too many possible edges");
      found.set(key, {
        level: nodeTile.level,
        tile: nodeTile.tile,
        index: i,
        length: edge.length,
        speed: edge.speed,
        reached: length,
      });
      if (!sameNode(edge.endNode, shortcut.endNode))
        pending.push({ node: edge.endNode, from: at.node, length, edges: at.edges + 1 });
    }
  }
  return [...found.values()].map(({ reached: _reached, ...part }) => part);
}

export interface ShortcutIndexStats {
  /** Shortcut edges found on the highway and arterial levels. */
  shortcuts: number;
  /** Of those, the ones whose chain could not be established. */
  unrecovered: number;
  /** Shortcuts above at least one covered edge: the ones kept, unrecovered ones included. */
  kept: number;
}

/**
 * Recovers every shortcut of the graph under `tileDir` and keeps those above
 * at least one of `coveredEdges`. The rest can never receive a live value, so
 * leaving them out keeps the index proportional to the feed's coverage
 * instead of the graph's size. A shortcut that cannot be recovered is kept as
 * an `unrecovered` entry when a covered edge may lie under it.
 *
 * Throws when the tiles do not hold the covered edges: they are then not the
 * graph the edges were listed from, and an index built from them would name
 * the wrong records or none.
 */
export async function buildShortcutIndex(
  tileDir: string,
  coveredEdges: Iterable<GraphIdParts>,
  tiles: GraphTileSource = openGraphTiles(tileDir),
): Promise<{ shortcuts: ShortcutEdges[]; stats: ShortcutIndexStats }> {
  const covered = new Set<string>();
  /** Highest covered edge index per tile that can hold shortcuts. */
  const highest = new Map<string, number>();
  for (const edge of coveredEdges) {
    if (!mayLieUnderShortcut(edge.level)) continue;
    covered.add(`${edge.level}:${edge.tile}:${edge.index}`);
    const tileKey = `${edge.level}:${edge.tile}`;
    highest.set(tileKey, Math.max(highest.get(tileKey) ?? 0, edge.index));
  }

  const shortcuts: ShortcutEdges[] = [];
  const stats: ShortcutIndexStats = { shortcuts: 0, unrecovered: 0, kept: 0 };
  for (const level of SHORTCUT_LEVELS) {
    for (const tileId of listGraphTiles(tileDir, level)) {
      // A tile takes long enough that other work must get a turn between two.
      await yieldToEventLoop();
      const tile = tiles.tile(level, tileId);
      if (!tile) continue;
      const tileKey = `${level}:${tileId}`;
      if ((highest.get(tileKey) ?? -1) >= tile.edgeCount)
        throw new Error(`Graph tile ${tileKey} is not the one the way→edge map was listed from`);
      highest.delete(tileKey);
      for (let index = 0; index < tile.edgeCount; index++) {
        if (!tile.isShortcut(index)) continue;
        if (++stats.shortcuts % SHORTCUTS_PER_TURN === 0) await yieldToEventLoop();
        const id = { level, tile: tileId, index };
        const chain = recoverShortcut(tiles, id);
        if (!chain) stats.unrecovered++;
        const parts = chain ?? possibleShortcutParts(tiles, id);
        if (!parts.some((part) => covered.has(`${part.level}:${part.tile}:${part.index}`)))
          continue;
        stats.kept++;
        shortcuts.push(chain ? { ...id, parts } : { ...id, parts, unrecovered: true });
      }
    }
  }
  if (highest.size > 0)
    throw new Error(
      `Graph tiles of ${highest.size} tile(s) in the way→edge map are missing under ${tileDir}`,
    );
  return { shortcuts, stats };
}

/** The live state of one regular edge, as the shortcut above it sees it. */
export type PartLiveState =
  { closed: true } | { closed: false; kph: number | null; covered?: number } | undefined;

/**
 * The live value of a shortcut from its parts' values this cycle; `null` when
 * no part carries one, so the shortcut's record stays empty.
 *
 * - Closed when any part is closed: the chain has no way round a closed edge.
 * - Otherwise the speed that makes the shortcut take as long as its parts do:
 *   total length over the sum of each part's travel time. Blend the speed
 *   its record holds (in 2 km/h steps) with the graph speed for any
 *   unmeasured distance before adding the part's travel time.
 *
 * This matches the parts exactly only where Valhalla takes a live speed in
 * full. It fades live speeds out over the first hour of a trip and blends in
 * predicted or flow speeds per edge, which a single record cannot reproduce.
 */
export function shortcutLiveValue(
  shortcut: ShortcutEdges,
  stateOf: (part: ShortcutPart) => PartLiveState,
): { closed: true } | { closed: false; kph: number } | null {
  let measured = false;
  let length = 0;
  let hours = 0;
  let unknownTime = false;
  for (const part of shortcut.parts) {
    const state = stateOf(part);
    if (state?.closed) return { closed: true };
    const live = state ? representableTrafficSpeed(state.kph) : null;
    if (part.length === 0) continue;
    if (live !== null) measured = true;
    // GraphTile::GetSpeed blends the measured fraction with the fallback
    // speed before costing a regular edge. Do not spread a short queue
    // across the entire part when deriving the shortcut above it.
    let kph = live ?? part.speed;
    if (live !== null && state?.covered !== undefined && state.covered < 255) {
      if (!(part.speed > 0)) {
        unknownTime = true;
        continue;
      }
      kph = Math.floor((live * state.covered + (255 - state.covered) * part.speed) / 255);
    }
    if (!(kph > 0)) {
      unknownTime = true;
      continue;
    }
    length += part.length;
    hours += part.length / kph;
  }
  if (!measured || unknownTime || !(hours > 0)) return null;
  const kph = length / hours;
  // A record holds no speed under 2 km/h; such a value would read as no data.
  return kph >= 2 ? { closed: false, kph } : null;
}

/** Path of the shortcut index `saveShortcutIndex` writes and `loadShortcutIndex` reads. */
export function defaultShortcutIndexPath(): string {
  return join(process.env.DATA_DIR ?? "/data", "traffic", "shortcut_edges.json");
}

/** What a shortcut index was built from; it is an index for nothing else. */
export interface ShortcutIndexBinding {
  /** {@link waysToEdgesDigest} of the way→edge map it was filtered by. */
  waysToEdgesDigest: string;
  /** Generation of the graph tiles it was recovered from. */
  graphGeneration: string;
}

/** The digest that ties a shortcut index to the way→edge map it was filtered by. */
export function waysToEdgesDigest(waysToEdgesJson: string): string {
  return createHash("sha256").update(waysToEdgesJson).digest("hex");
}

/** Numbers per part in the stored form: level, tile, index, length, speed. */
const PART_FIELDS = 5;

interface StoredShortcutIndex extends ShortcutIndexBinding {
  schemaVersion: 1;
  stats: ShortcutIndexStats;
  /**
   * `[level, tile, index, [level, tile, index, length, speed, …]]` per
   * shortcut, with a trailing `1` on an unrecovered one.
   */
  shortcuts: Array<[number, number, number, number[]] | [number, number, number, number[], 1]>;
}

export async function saveShortcutIndex(
  path: string,
  index: { shortcuts: ShortcutEdges[]; stats: ShortcutIndexStats },
  binding: ShortcutIndexBinding,
): Promise<void> {
  const stored: StoredShortcutIndex = {
    schemaVersion: 1,
    ...binding,
    stats: index.stats,
    shortcuts: index.shortcuts.map((s) => {
      const parts = s.parts.flatMap((p) => [p.level, p.tile, p.index, p.length, p.speed]);
      return s.unrecovered
        ? [s.level, s.tile, s.index, parts, 1]
        : [s.level, s.tile, s.index, parts];
    }),
  };
  // Rebuildable, like the way→edge map it accompanies.
  await atomicWriteFile(path, JSON.stringify(stored), {
    durability: "visibility",
    createParentDirectory: true,
  });
}

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Reads the index back. `null` when there is none, or when it was built for
 * another way→edge map or from another graph than `expected` names: a
 * shortcut's id and the edges beneath it hold for one graph only. A file that
 * is present but malformed throws.
 */
export async function loadShortcutIndex(
  path: string,
  expected: ShortcutIndexBinding,
): Promise<ShortcutEdges[] | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const stored = JSON.parse(raw) as Partial<StoredShortcutIndex> | null;
  if (stored?.schemaVersion !== 1 || !Array.isArray(stored.shortcuts))
    throw new Error("Invalid shortcut index");
  if (
    stored.waysToEdgesDigest !== expected.waysToEdgesDigest ||
    stored.graphGeneration !== expected.graphGeneration
  )
    return null;
  return stored.shortcuts.map((entry) => {
    const [level, tile, index, flat, unrecovered] = entry as unknown[];
    if (
      (unrecovered !== undefined && unrecovered !== 1) ||
      !natural(level) ||
      !natural(tile) ||
      !natural(index) ||
      !Array.isArray(flat) ||
      flat.length === 0 ||
      flat.length % PART_FIELDS !== 0 ||
      !flat.every(natural)
    )
      throw new Error("Invalid shortcut index entry");
    const parts: ShortcutPart[] = [];
    for (let i = 0; i < flat.length; i += PART_FIELDS) {
      parts.push({
        level: flat[i] as number,
        tile: flat[i + 1] as number,
        index: flat[i + 2] as number,
        length: flat[i + 3] as number,
        speed: flat[i + 4] as number,
      });
    }
    return unrecovered
      ? { level, tile, index, parts, unrecovered: true }
      : { level, tile, index, parts };
  });
}
