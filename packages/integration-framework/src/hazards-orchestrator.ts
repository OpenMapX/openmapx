import type { BBox, DataSourcePartialReason } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  type CollectionOrchestrator,
  coversBbox,
  createCollectionOrchestrator,
} from "./collection-orchestrator";
import type { HostIntegrationContext } from "./context";
import type {
  FireDensityCell,
  FirePixel,
  HazardAlert,
  HazardsProvider,
  NaturalHazard,
} from "./contracts/hazards-provider.js";
import { resolveContributors } from "./contributors";

type AlertQuery = Parameters<HazardsProvider["getAlerts"]>[1];
type NaturalHazardQuery = Parameters<HazardsProvider["getNaturalHazards"]>[1];
type FirePixelQuery = Parameters<HazardsProvider["getFirePixels"]>[1];
type FireDensityQuery = Parameters<HazardsProvider["getFireDensity"]>[1];

interface WithPartial {
  partial?: DataSourcePartialReason;
}

/** A density cell paired with the sources used for policy gating and diagnostics. */
interface SourcedCell {
  cell: FireDensityCell;
  policySources: readonly string[];
  collectionSources: readonly string[];
}

interface ContributorTrieNode {
  result?: readonly Attribution[];
  children?: Map<unknown, ContributorTrieNode>;
}

/**
 * Per-call contributor resolver that memoizes `resolveContributors` within one
 * provider batch. Every returned array is a detached shallow copy of frozen
 * receipts so callers cannot cross-mutate items or observe stale metadata
 * across calls.
 */
function createBatchContributorResolver(ctx: HostIntegrationContext) {
  const resolveId = (id: string) => ctx.attributionIndex?.getById(id);
  const bySingleContributor = new Map<unknown, readonly Attribution[]>();
  const byContributorsRef = new Map<unknown, readonly Attribution[]>();
  const contributorsTrie: ContributorTrieNode = {};
  const bySingleSourceId = new Map<string, readonly Attribution[]>();
  const bySourcesRef = new Map<readonly string[], readonly Attribution[]>();
  const bySourcesKey = new Map<string, readonly Attribution[]>();

  return (
    contributors: readonly Attribution[] | undefined,
    sources: readonly string[] | undefined,
  ): Attribution[] => {
    if (contributors !== undefined) {
      if (Array.isArray(contributors)) {
        const len = contributors.length;
        if (len === 0) return [];
        if (len === 1) {
          const single = contributors[0];
          let resolved = bySingleContributor.get(single);
          if (resolved === undefined) {
            resolved = resolveContributors({ contributors }, resolveId);
            bySingleContributor.set(single, resolved);
          }
          return resolved.slice();
        }
        let resolved = byContributorsRef.get(contributors);
        if (resolved === undefined) {
          let node = contributorsTrie;
          for (const entry of contributors) {
            let children = node.children;
            if (!children) {
              children = new Map();
              node.children = children;
            }
            let next = children.get(entry);
            if (!next) {
              next = {};
              children.set(entry, next);
            }
            node = next;
          }
          if (node.result === undefined) {
            node.result = resolveContributors({ contributors }, resolveId);
          }
          resolved = node.result;
          byContributorsRef.set(contributors, resolved);
        }
        return resolved.slice();
      }
      let resolved = byContributorsRef.get(contributors);
      if (resolved === undefined) {
        resolved = resolveContributors({ contributors }, resolveId);
        byContributorsRef.set(contributors, resolved);
      }
      return resolved.slice();
    }

    if (!sources || sources.length === 0) return [];
    if (sources.length === 1) {
      const id = sources[0];
      if (id === undefined) return [];
      let resolved = bySingleSourceId.get(id);
      if (resolved === undefined) {
        resolved = resolveContributors({ sourceIds: sources }, resolveId);
        bySingleSourceId.set(id, resolved);
      }
      return resolved.slice();
    }

    let resolved = bySourcesRef.get(sources);
    if (resolved === undefined) {
      const key = JSON.stringify(sources);
      resolved = bySourcesKey.get(key);
      if (resolved === undefined) {
        resolved = resolveContributors({ sourceIds: sources }, resolveId);
        bySourcesKey.set(key, resolved);
      }
      bySourcesRef.set(sources, resolved);
    }
    return resolved.slice();
  };
}

function captureBatch<
  T extends {
    sources: readonly string[];
    contributors?: readonly Attribution[];
  },
>(ctx: HostIntegrationContext, items: readonly T[]): (T & { contributors: Attribution[] })[] {
  const len = items.length;
  if (len === 0) return [];
  const resolveItem = createBatchContributorResolver(ctx);
  const out = new Array<T & { contributors: Attribution[] }>(len);
  let i = 0;
  for (const item of items) {
    const sources = item.sources.slice();
    out[i++] = {
      ...item,
      sources,
      contributors: resolveItem(item.contributors, sources),
    };
  }
  return out;
}

/**
 * Per-batch policy-source resolver for density cells. Avoids allocating a Set
 * or merged array when a cell has 0, 1, or identical native and canonical
 * source lists, and caches merged results by array reference.
 */
function createBatchPolicySourcesResolver(collectionSources: readonly string[]) {
  const pairCache = new Map<string, Map<string, readonly string[]>>();
  const refCache = new Map<readonly string[], Map<readonly string[], readonly string[]>>();

  return (
    nativeSources: readonly string[] | undefined,
    cellSources: readonly string[] | undefined,
  ): readonly string[] => {
    const hasCellSources = cellSources !== undefined && cellSources.length > 0;
    if (nativeSources === undefined) {
      return hasCellSources ? cellSources : collectionSources;
    }
    if (!hasCellSources || nativeSources === cellSources) {
      return nativeSources;
    }
    if (nativeSources.length === 1 && cellSources.length === 1) {
      const a = nativeSources[0];
      const b = cellSources[0];
      if (a !== undefined && b !== undefined) {
        if (a === b) return nativeSources;
        let bySecond = pairCache.get(a);
        if (!bySecond) {
          bySecond = new Map();
          pairCache.set(a, bySecond);
        }
        let merged = bySecond.get(b);
        if (merged === undefined) {
          merged = [a, b];
          bySecond.set(b, merged);
        }
        return merged;
      }
    }
    let byCellRef = refCache.get(nativeSources);
    if (!byCellRef) {
      byCellRef = new Map();
      refCache.set(nativeSources, byCellRef);
    }
    let merged = byCellRef.get(cellSources);
    if (merged === undefined) {
      const seen = new Set<string>(nativeSources);
      for (const id of cellSources) seen.add(id);
      merged = [...seen];
      byCellRef.set(cellSources, merged);
    }
    return merged;
  };
}

export interface HazardsOrchestrator {
  /** The current alerts of every provider, geometry simplified when `simplifyDeg` is set. */
  alerts(bbox: BBox, query?: AlertQuery): Promise<{ alerts: HazardAlert[] } & WithPartial>;
  naturalHazards(
    bbox: BBox,
    query: NaturalHazardQuery,
  ): Promise<{ hazards: NaturalHazard[] } & WithPartial>;
  firePixels(bbox: BBox, query: FirePixelQuery): Promise<{ pixels: FirePixel[] } & WithPartial>;
  fireDensity(
    bbox: BBox,
    query: FireDensityQuery,
  ): Promise<{ cells: FireDensityCell[]; sources: string[] } & WithPartial>;
}

/** A bbox across the antimeridian as the two boxes either side of it. */
function splitAntimeridian(bbox: BBox): BBox[] {
  const [west, south, east, north] = bbox;
  if (west <= east) return [bbox];
  return [
    [west, south, 180, north],
    [-180, south, east, north],
  ];
}

function mergePartialPair(
  a: DataSourcePartialReason | undefined,
  b: DataSourcePartialReason | undefined,
): DataSourcePartialReason | undefined {
  if (a === "area" || b === "area") return "area";
  if (a === "unavailable" || b === "unavailable") return "unavailable";
  return undefined;
}

/**
 * A read of one box, or "unavailable" when no hazards provider covers it: a
 * map with no source of hazards must not read as one with no hazards.
 */
function coveredRead<TItem, TQuery>(
  orchestrator: CollectionOrchestrator<HazardsProvider, TItem, TQuery>,
  query: TQuery | undefined,
): (half: BBox) => Promise<{ items: TItem[]; partial?: DataSourcePartialReason }> {
  return async (half) =>
    orchestrator.providers().some((p) => coversBbox(p.coverage, half))
      ? orchestrator.read(half, query)
      : { items: [], partial: "unavailable" };
}

/** Deduplicates a freshly owned item array in place, keeping the first occurrence of each id. */
function dedupeByIdInPlace<T extends { id: string }>(items: T[]): T[] {
  const len = items.length;
  if (len <= 1) return items;
  const seen = new Set<string>();
  let write = 0;
  for (let i = 0; i < len; i++) {
    const item = items[i];
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (write !== i) items[write] = item;
    write++;
  }
  if (write !== len) items.length = write;
  return items;
}

/** Runs a read over each half of the bbox and merges the answers; the first copy of an id wins. */
async function readHalves<T extends { id: string }>(
  bbox: BBox,
  read: (half: BBox) => Promise<{ items: T[]; partial?: DataSourcePartialReason }>,
): Promise<{ items: T[]; partial?: DataSourcePartialReason }> {
  const halves = splitAntimeridian(bbox);
  if (halves.length === 1) {
    const answer = await read(bbox);
    const items = dedupeByIdInPlace(answer.items);
    return answer.partial ? { items, partial: answer.partial } : { items };
  }
  const [westHalf, eastHalf] = halves;
  if (!westHalf || !eastHalf) return { items: [] };
  const [left, right] = await Promise.all([read(westHalf), read(eastHalf)]);
  const seen = new Set<string>();
  const items: T[] = [];
  for (const item of left.items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  for (const item of right.items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  const partial = mergePartialPair(left.partial, right.partial);
  return partial ? { items, partial } : { items };
}

/**
 * Merges every hazards provider behind four whole-area reads. A view that
 * crosses the antimeridian is read as two boxes, because providers take
 * `west <= east`. Stateless: the providers are read from the context at each
 * call.
 */
export function createHazardsOrchestrator(ctx: HostIntegrationContext): HazardsOrchestrator {
  const alerts = createCollectionOrchestrator<
    HazardsProvider,
    HazardAlert,
    NonNullable<AlertQuery>
  >(ctx, {
    domain: "hazards",
    logPrefix: "hazards",
    name: "getAlerts",
    run: async (provider, bbox, query) => {
      const { alerts: raw, partial } = await provider.getAlerts(bbox, query);
      const items = captureBatch(ctx, raw);
      return partial ? { items, partial } : { items };
    },
    sourcesOf: (alert) => alert.sources,
  });
  const naturalHazards = createCollectionOrchestrator<
    HazardsProvider,
    NaturalHazard,
    NaturalHazardQuery
  >(ctx, {
    domain: "hazards",
    logPrefix: "hazards",
    name: "getNaturalHazards",
    run: async (provider, bbox, query) => {
      const { hazards: raw, partial } = await provider.getNaturalHazards(
        bbox,
        query as NaturalHazardQuery,
      );
      const items = captureBatch(ctx, raw);
      return partial ? { items, partial } : { items };
    },
    sourcesOf: (hazard) => hazard.sources,
  });
  const firePixels = createCollectionOrchestrator<HazardsProvider, FirePixel, FirePixelQuery>(ctx, {
    domain: "hazards",
    logPrefix: "hazards",
    name: "getFirePixels",
    run: async (provider, bbox, query) => {
      const { pixels: raw, partial } = await provider.getFirePixels(bbox, query as FirePixelQuery);
      const items = captureBatch(ctx, raw);
      return partial ? { items, partial } : { items };
    },
    sourcesOf: (pixel) => pixel.sources,
  });
  const fireDensity = createCollectionOrchestrator<HazardsProvider, SourcedCell, FireDensityQuery>(
    ctx,
    {
      domain: "hazards",
      logPrefix: "hazards",
      name: "getFireDensity",
      run: async (provider, bbox, query) => {
        const { cells, sources, partial } = await provider.getFireDensity(
          bbox,
          query as FireDensityQuery,
        );
        const len = cells.length;
        if (len === 0) return partial ? { items: [], partial } : { items: [] };
        const resolveItem = createBatchContributorResolver(ctx);
        // Filtering waits for every provider. Keep the IDs captured with the
        // receipts even if a provider reuses its arrays while another is pending.
        const snapshots = new WeakMap<readonly string[], readonly string[]>();
        const snapshot = (ids: readonly string[]): readonly string[] => {
          let copy = snapshots.get(ids);
          if (!copy) {
            copy = Object.freeze([...ids]);
            snapshots.set(ids, copy);
          }
          return copy;
        };
        const collectionSources = snapshot(sources);
        const resolvePolicySources = createBatchPolicySourcesResolver(collectionSources);
        const items = new Array<SourcedCell>(len);
        let i = 0;
        for (const rawCell of cells) {
          // Read inherited and non-enumerable source IDs before copying the other fields.
          const {
            sources: cellSources,
            nativeSources,
            policySources: _ps,
            collectionSources: _cs,
            ...fields
          }: FireDensityCell & {
            policySources?: unknown;
            collectionSources?: unknown;
          } = rawCell;
          const cell: FireDensityCell = fields;
          cell.sources = cellSources ? snapshot(cellSources) : [];
          if (nativeSources) cell.nativeSources = snapshot(nativeSources);
          cell.contributors = resolveItem(cell.contributors, cell.sources);
          items[i++] = {
            cell,
            // Collection IDs remain a conservative rights gate/diagnostic, never display evidence.
            policySources: resolvePolicySources(cell.nativeSources, cell.sources),
            collectionSources,
          };
        }
        return partial ? { items, partial } : { items };
      },
      sourcesOf: (entry) => entry.policySources,
    },
  );

  return {
    async alerts(bbox, query) {
      const { items, partial } = await readHalves(bbox, coveredRead(alerts, query));
      return partial ? { alerts: items, partial } : { alerts: items };
    },

    async naturalHazards(bbox, query) {
      const { items, partial } = await readHalves(bbox, coveredRead(naturalHazards, query));
      return partial ? { hazards: items, partial } : { hazards: items };
    },

    async firePixels(bbox, query) {
      const { items, partial } = await readHalves(bbox, coveredRead(firePixels, query));
      return partial ? { pixels: items, partial } : { pixels: items };
    },

    async fireDensity(bbox, query) {
      const read = coveredRead(fireDensity, query);
      const halves = splitAntimeridian(bbox);
      const answers =
        halves.length === 1 ? [await read(bbox)] : await Promise.all(halves.map(read));
      let totalCells = 0;
      for (const answer of answers) totalCells += answer.items.length;
      const cells = new Array<FireDensityCell>(totalCells);
      const sources = new Set<string>();
      const seenSourceRefs = new Set<readonly string[]>();
      let offset = 0;
      for (const answer of answers) {
        for (const entry of answer.items) {
          cells[offset++] = entry.cell;
          const cellSources = entry.cell.nativeSources ?? entry.collectionSources;
          if (!seenSourceRefs.has(cellSources)) {
            seenSourceRefs.add(cellSources);
            for (const id of cellSources) sources.add(id);
          }
        }
      }
      const partial =
        answers.length === 1
          ? answers[0]?.partial
          : mergePartialPair(answers[0]?.partial, answers[1]?.partial);
      return partial ? { cells, sources: [...sources], partial } : { cells, sources: [...sources] };
    },
  };
}
