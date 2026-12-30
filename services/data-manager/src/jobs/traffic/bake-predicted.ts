import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { envString } from "@openmapx/core/server-env";
import pMap from "p-map";
import { fetchCoveredWayIds } from "./covered-ways.js";
import { boundedJson, readTrafficGraphGeneration } from "./graph-generation.js";
import { tileSuffix } from "./graph-tiles.js";
import { graphDirectory, requestTrafficMaintenance } from "./maintenance.js";
import { encodeHourlyPredictedSpeeds, HOURS_PER_WEEK } from "./predicted-encode.js";
import { PredictedTrafficInputError } from "./predicted-input-error.js";
import { combineProfiles, profileEdges } from "./profile-edges.js";
import { type PredictedProfile, readProfiles } from "./road-conditions-documents.js";
import type { traceSpanEdges } from "./span-edges.js";
import {
  filterWaysToEdges,
  loadWaysToEdges as loadWaysToEdgesDefault,
  type RefreshWaysToEdgesResult,
  refreshWaysToEdges as refreshWaysToEdgesDefault,
  type WayEdge,
} from "./ways-to-edges.js";

/**
 * Bakes OpenConditions' predicted-speed profiles into Valhalla's loose graph
 * tiles via `valhalla_add_predicted_traffic`, then rebuilds everything that
 * tool invalidates downstream (the `traffic.tar` live extract and the
 * way-to-edge map) before restarting Valhalla to pick it all up.
 *
 * Two DISTINCT tileid representations are in play, source-verified against
 * real staging tiles:
 * - A CSV row's `edge_id` column is the GraphId in RAW `level/tileid/index`
 *   string form, e.g. `0/3198/5`.
 * - The per-tile CSV FILE PATH the tool reads is keyed by Valhalla's
 *   `FileSuffix`: the SAME tileid, zero-padded and `/`-split (`tileSuffix`
 *   in `graph-tiles.ts`), e.g. tile 3198 level 0 lives at `<csvdir>/0/003/198.csv`. The
 *   tool derives which tile a row belongs to FROM the file path it was read
 *   from, not from the row content: rows written to the wrong file are
 *   silently skipped by the tool, so this grouping must be exact.
 */

export { tileSuffix };

/** One OpenConditions predicted-speed profile segment (`segments/profiles.json`). */
export type ProfileSegment = PredictedProfile;

/**
 * The feed's schema accepts an `hourly` array of any length, so a short one
 * would otherwise be encoded with invented hours that look like real data.
 * Such profiles are dropped here and only counted.
 */
function splitMalformedProfiles(fetched: readonly ProfileSegment[]): {
  wellFormed: ProfileSegment[];
  malformed: number;
} {
  const wellFormed = fetched.filter(
    (profile) => Array.isArray(profile.hourly) && profile.hourly.length === HOURS_PER_WEEK,
  );
  return { wellFormed, malformed: fetched.length - wellFormed.length };
}

interface TrafficLogger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface BakePredictedDeps {
  /** Base URL of the road-conditions feed (`GET {url}/segments/profiles.json`). */
  roadConditionsFeedUrl: string;
  /** The feed's token, sent as a bearer token with every feed read when set. */
  roadConditionsFeedToken?: string;
  /** Host-visible directory the per-tile CSVs are written to. Defaults under `DATA_DIR`. */
  csvDir?: string;
  /** Test seam; production creates a unique directory for every prepared bake. */
  preparedGeneration?: string;
  /** Test seam: invoked instead of a real `fetch()` against `${roadConditionsFeedUrl}/segments/profiles.json`. */
  fetchProfiles?: () => Promise<ProfileSegment[]>;
  /** Test seam: resolves the union way-id key set the pre-bake map refresh is built from. */
  getCoveredWayIds?: () => Promise<Set<number>>;
  /** Test seam: invoked instead of the real `loadWaysToEdges`. */
  loadWaysToEdges?: () => Promise<Map<number, WayEdge[]>>;
  /** Test seam: invoked instead of the real `refreshWaysToEdges`. */
  refreshWaysToEdges?: (
    coveredWayIds: Set<number>,
    deps?: { logger?: { info: (msg: string, extra?: Record<string, unknown>) => void } },
  ) => Promise<RefreshWaysToEdgesResult>;
  logger?: TrafficLogger;
  trace?: typeof traceSpanEdges;
  readGeneration?: () => Promise<string>;
  hasPredictions?: () => Promise<boolean>;
}

export interface BakePredictedResult {
  /** Number of profile segments fetched from OpenConditions. */
  segments: number;
  /**
   * Fetched profiles skipped because their `hourly` array is not one full
   * week. They are not baked and do not count towards any rate below.
   */
  malformed: number;
  /** Total per-tile CSV rows written (after the forward/backward direction filter). */
  rows: number;
  /** Number of distinct tiles (CSV files) touched. */
  tiles: number;
  /** Whether the watchdog rebuilt `traffic.tar`. An empty snapshot can withdraw the previous bake. */
  built: boolean;
  /** Profiles whose way appears in the way→edge map. Because the map is derived
   * from a key set containing every profile way immediately before it is read,
   * this is exactly "profile ways present in the graph". */
  resolvable: number;
  /** Profiles matched to at least one emitted directed edge. */
  matched: number;
  /**
   * `matched` as a percentage of `resolvable`. Catches direction-mapping and
   * graph-shape regressions. It CANNOT catch a narrow map (that drops profiles
   * from numerator and denominator alike and leaves the ratio near 100) which
   * is what `coverageRatePct` is for.
   */
  matchRatePct: number;
  /**
   * `resolvable` as a percentage of the well-formed profiles served. The denominator is
   * external to the map, so unlike `matchRatePct` this moves when the map is
   * narrow. Around 20 in normal operation: the graph covers one country while
   * the feed spans several.
   */
  coverageRatePct: number;
  /** Ways the pre-bake map refresh found in the graph for the covered-way key set. */
  wayCount: number;
  /** Directed edges those ways resolved to. */
  edgeCount: number;
}

function defaultCsvDir(): string {
  // Must be written to the ONE host directory both containers can see. Valhalla
  // mounts host `data/valhalla/osm-pbf` at `/custom_files` (its `osm-pbf`
  // consume mount), and data-manager reaches that SAME host dir through its own
  // `/data` mount at `/data/valhalla/osm-pbf`. It is NOT a purpose-built shared
  // bind mount: it's the Valhalla consumer's osm-pbf directory that
  // data-manager happens to also see. data-manager's own produce dir
  // (`/data/osm`) is a separate hardlink target Valhalla never reads without an
  // explicit `POST /link`, so writing there would make the bake a silent no-op.
  // Mirrors `cron.ts`'s `trafficTarPath` default, which resolves the same
  // host dir for `/custom_files/traffic.tar`.
  return envString(
    "TRAFFIC_PREDICTED_CSV_DIR",
    join(envString("DATA_DIR", "/data"), "valhalla", "osm-pbf", "predicted-csv"),
  );
}

/** The whole profile feed in one read; generous beside the live reads because it is the largest document. */
const PROFILES_FETCH_TIMEOUT_MS = 120_000;

const SPEED_FIELD_MIN_KPH = 0;
/**
 * Defensive upper bound for the freeflow/constrained CSV fields. Real
 * Valhalla behavior for these single-byte fields near/above this value is
 * NOT validated in this test suite: flagged for operator acceptance on a
 * real bake.
 */
const SPEED_FIELD_MAX_KPH = 250;

/**
 * Below this share of resolvable profiles reaching an edge in their own
 * direction, the way→edge mapping itself is wrong rather than merely sparse.
 */
const MIN_HEALTHY_MATCH_RATE_PCT = 50;

/**
 * Below this share of the served profiles being resolvable at all, the map is
 * too narrow to be a plausible view of the graph. Normal is ~20% (the feed is
 * multi-country, the graph is not); the 2026-07-27 incident was 0.26% and went
 * unnoticed because the numbers were logged but never compared.
 */
const MIN_HEALTHY_COVERAGE_RATE_PCT = 5;

/**
 * Rounds a freeflow/constrained speed to the CSV's integer field, clamping
 * only the upper bound. `0` is a legitimate "not set" sentinel for these
 * fields (unlike `expandHourlyToBuckets`'s bucket clamp, which floors at 5),
 * so it's never floored away: the caller always ships the field.
 */
function clampSpeedField(kph: number): number {
  const rounded = Math.round(kph);
  return Math.min(SPEED_FIELD_MAX_KPH, Math.max(SPEED_FIELD_MIN_KPH, rounded));
}

/** Yield to the event loop periodically so large country-scale bakes never stall HTTP/health checks. */
const YIELD_EVERY_ENCODED_PROFILES = 250;

/** Bounded parallel filesystem writes for per-tile predicted CSV output. */
const TILE_WRITE_CONCURRENCY = 32;

interface TileGroup {
  level: number;
  tile: number;
  lines: string[];
}

/**
 * Combines OpenConditions' profiles on each directed edge, encodes each into
 * Valhalla's DCT-II payload, groups the resulting rows into per-tile CSVs at
 * their `tileSuffix` paths, and hands the prepared generation to the watchdog.
 * The map is derived from this graph before preparing rows. The watchdog
 * then owns tile mutation, extract rebuilding, validation and restart together.
 */
export async function bakePredicted(deps: BakePredictedDeps): Promise<BakePredictedResult> {
  const preparedGeneration = deps.preparedGeneration ?? randomUUID();
  const csvDir = deps.csvDir ?? join(defaultCsvDir(), preparedGeneration);

  const fetchProfiles =
    deps.fetchProfiles ??
    (() =>
      readProfiles({
        url: deps.roadConditionsFeedUrl,
        token: deps.roadConditionsFeedToken,
        timeoutMs: PROFILES_FETCH_TIMEOUT_MS,
        coverage: true,
      }));
  const resolveCoveredWayIds =
    deps.getCoveredWayIds ??
    (() =>
      fetchCoveredWayIds(
        deps.roadConditionsFeedUrl,
        deps.roadConditionsFeedToken,
        (message) => deps.logger?.warn(message),
        { skipProfiles: true },
      ));
  const loadEdges = deps.loadWaysToEdges ?? (() => loadWaysToEdgesDefault());
  const refreshWays = deps.refreshWaysToEdges ?? refreshWaysToEdgesDefault;

  // Re-derive the way->edge map BEFORE reading it. The copy on disk is written
  // by whichever job last needed one, and is only rewritten on a graph rebuild
  // or a cold boot, so it can be arbitrarily stale. On 2026-07-27 this bake read
  // one that resolved 33 rows where the same matching against a current map
  // resolves 2,776 (roughly 1%) while the profile feed was already full.
  // (What that map actually was is not recoverable; it was overwritten hours
  // later. The defect is reading a shared artifact this job does not control,
  // not any particular thing that was in it.) Deriving it here also makes "way
  // present in the map" mean "way present in the graph", which the match-rate
  // check downstream depends on.
  //
  // A failure here is fatal by design. Falling back to the map on disk is the
  // exact behaviour that produced the incident.
  const [fetchedProfiles, coveredWayIds] = await Promise.all([
    fetchProfiles(),
    resolveCoveredWayIds(),
  ]).catch((cause: unknown) => {
    throw new PredictedTrafficInputError(cause);
  });
  const { wellFormed: profiles, malformed } = splitMalformedProfiles(fetchedProfiles);
  // A feed with nothing usable is a broken feed, not a quiet one: an empty
  // bake would rebuild nothing and report success.
  if (malformed > 0 && profiles.length === 0) {
    throw new Error(
      `bake-predicted: all ${malformed} profiles from ${deps.roadConditionsFeedUrl}/segments/profiles.json lack a full week of hourly speeds`,
    );
  }
  if (malformed > 0) {
    deps.logger?.warn("bake-predicted: skipped profiles without a full week of hourly speeds", {
      segments: fetchedProfiles.length,
      malformed,
    });
  }
  // Include all profiles from this exact snapshot, even if the ancillary
  // covered-way read raced an update or omitted partial links.
  for (const profile of profiles) {
    const id = Number(profile.way_id);
    if (Number.isSafeInteger(id) && id > 0) coveredWayIds.add(id);
  }
  const waysResult = await refreshWays(coveredWayIds, { logger: deps.logger });
  const generation = deps.readGeneration ?? (() => readTrafficGraphGeneration(graphDirectory()));
  const epoch = await generation();
  const waysToEdges = await loadEdges();

  const tiles = new Map<string, TileGroup>();
  let rows = 0;
  const { groups, resolvable } = await profileEdges(
    profiles,
    {
      waysToEdges,
      logger: deps.logger,
      valhallaUrl: envString("TRAFFIC_VALHALLA_URL", "http://openmapx-valhalla:8002"),
      // Two trace workers share up to 100 ms per measured stretch.
      // Keep the existing minimum and cap a national pass at 15 minutes.
      budgetMs: Math.min(
        900_000,
        Math.max(120_000, profiles.filter((p) => p.geometry).length * 100),
      ),
      concurrency: 2,
    },
    deps.trace,
  );
  const matchedProfiles = new Set<ProfileSegment>();
  const encoded = new WeakMap<object, string>();
  let scanned = 0;
  for (const { edge, pieces } of groups.values()) {
    if (++scanned % YIELD_EVERY_ENCODED_PROFILES === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
    const profile = combineProfiles(pieces);
    if (!profile) continue;
    for (const piece of pieces) matchedProfiles.add(piece.profile);
    let payload = encoded.get(profile);
    if (!payload) {
      const base64 = encodeHourlyPredictedSpeeds(profile.hourly, profile.free_flow_kph);
      payload = `${clampSpeedField(profile.free_flow_kph)},${clampSpeedField(profile.constrained_kph)},${base64}`;
      encoded.set(profile, payload);
    }
    const key = `${edge.level}:${edge.tile}`;
    let group = tiles.get(key);
    if (!group) {
      group = { level: edge.level, tile: edge.tile, lines: [] };
      tiles.set(key, group);
    }
    group.lines.push(`${edge.level}/${edge.tile}/${edge.index},${payload}`);
    rows++;
  }
  const matched = matchedProfiles.size;

  const matchRatePct = resolvable === 0 ? 0 : Math.round((matched / resolvable) * 100);
  const coverageRatePct =
    profiles.length === 0 ? 0 : Math.round((resolvable / profiles.length) * 100);
  const counts = {
    segments: fetchedProfiles.length,
    malformed,
    resolvable,
    matched,
    matchRatePct,
    coverageRatePct,
  };

  // Logged every run, tripped or not, so a drift shows up in the record before
  // it crosses a threshold.
  deps.logger?.info("bake-predicted: match counts", { ...counts, rows });

  // Zero output may indicate a bad map or an unsupported graph. Only an
  // explicitly empty response authorizes withdrawing the last prediction.
  if (rows === 0 && fetchedProfiles.length > 0) {
    throw new Error("bake-predicted: no rows matched a nonempty profile snapshot");
  }
  const hasPredictions =
    deps.hasPredictions ??
    (async () =>
      (await boundedJson(join(graphDirectory(), "traffic-generations.json"))).predicted === true);
  if (rows === 0 && !(await hasPredictions())) {
    deps.logger?.info("bake-predicted: no predictions to withdraw", counts);
    return {
      ...counts,
      rows: 0,
      tiles: 0,
      built: false,
      wayCount: waysResult.wayCount,
      edgeCount: waysResult.edgeCount,
    };
  }

  // Two independent failure modes. A low match rate means the mapping is wrong;
  // a low coverage rate means the map is too narrow to be a view of the graph.
  // The second is the one that would have caught 2026-07-27: the first reads
  // ~100% whether the map holds 33 ways or 2,560.
  if (matchRatePct < MIN_HEALTHY_MATCH_RATE_PCT) {
    deps.logger?.warn("bake-predicted: low match rate", counts);
  }
  if (coverageRatePct < MIN_HEALTHY_COVERAGE_RATE_PCT) {
    deps.logger?.warn("bake-predicted: way→edge map covers too little of the feed", counts);
  }

  await rm(csvDir, { recursive: true, force: true });
  const tileWrites: Array<{ filePath: string; lines: string[] }> = [];
  const parentDirs = new Set<string>();
  for (const group of tiles.values()) {
    const filePath = join(csvDir, `${tileSuffix(group.level, group.tile)}.csv`);
    tileWrites.push({ filePath, lines: group.lines });
    parentDirs.add(dirname(filePath));
  }
  // Drain each batch before cleanup so no sibling can recreate a failed generation.
  const options = { concurrency: TILE_WRITE_CONCURRENCY, stopOnError: false } as const;
  try {
    if (rows === 0) {
      await mkdir(csvDir, { recursive: true });
      await writeFile(join(csvDir, ".empty"), "", "utf8");
    }
    await pMap(parentDirs, (dir) => mkdir(dir, { recursive: true }), options);
    await pMap(
      tileWrites,
      ({ filePath, lines }) => writeFile(filePath, `${lines.join("\n")}\n`, "utf8"),
      options,
    );
    if ((await generation()) !== epoch) throw new Error("Valhalla changed during profile tracing");
  } catch (error) {
    await rm(csvDir, { recursive: true, force: true }).catch((cleanupError) => {
      deps.logger?.warn("bake-predicted: failed to remove incomplete CSVs", { cleanupError });
    });
    throw error instanceof AggregateError ? error.errors[0] : error;
  }

  const maintained = await requestTrafficMaintenance({
    plan: "apply-predicted-and-rebuild",
    preparedGeneration,
  });

  // Baking changes the tile hash. Use the raw map built during maintenance
  // without requesting another online tool run.
  await filterWaysToEdges(coveredWayIds, { logger: deps.logger });

  const result: BakePredictedResult = {
    ...counts,
    rows,
    tiles: tiles.size,
    built: maintained.changed,
    wayCount: waysResult.wayCount,
    edgeCount: waysResult.edgeCount,
  };
  deps.logger?.info("bake-predicted: cycle complete", { ...result });
  return result;
}
