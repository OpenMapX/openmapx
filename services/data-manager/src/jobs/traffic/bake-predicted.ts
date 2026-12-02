import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { envString } from "@openmapx/core/server-env";
import { runOpsOperation } from "../../ops-client.js";
import { fetchCoveredWayIds } from "./covered-ways.js";
import { openConditionsHeaders } from "./openconditions-auth.js";
import {
  encodePredictedSpeeds,
  expandHourlyToBuckets,
  HOURS_PER_WEEK,
} from "./predicted-encode.js";
import { PredictedTrafficInputError } from "./predicted-input-error.js";
import {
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
 *   `FileSuffix` — the SAME tileid, zero-padded and `/`-split (`tileSuffix`
 *   below), e.g. tile 3198 level 0 lives at `<csvdir>/0/003/198.csv`. The
 *   tool derives which tile a row belongs to FROM the file path it was read
 *   from, not from the row content — rows written to the wrong file are
 *   silently skipped by the tool, so this grouping must be exact.
 */

/** Hard-coded compile-time hierarchy tile sizes (degrees) Valhalla ships with. */
const TILE_SIZE_DEGREES_BY_LEVEL: Record<number, number> = { 0: 4, 1: 1, 2: 0.25 };

function tileCountForLevel(level: number): number {
  const size = TILE_SIZE_DEGREES_BY_LEVEL[level];
  if (size === undefined) {
    throw new Error(`bake-predicted: unknown Valhalla hierarchy level ${level}`);
  }
  return (360 / size) * (180 / size);
}

/**
 * Valhalla's `FileSuffix` for a tile: zero-pad `tileid` to a width equal to
 * the base-10 digit count of `(tileCount - 1)` for that level, rounded UP to
 * the nearest multiple of 3, then insert `/` every 3 digits. VALIDATED
 * against real staging tiles: `(0,3198)->"0/003/198"`, `(1,51313)->
 * "1/051/313"`, `(2,820133)->"2/000/820/133"`.
 */
export function tileSuffix(level: number, tileid: number): string {
  const maxId = tileCountForLevel(level) - 1;
  const digitCount = String(maxId).length;
  const width = Math.ceil(digitCount / 3) * 3;
  const padded = String(tileid).padStart(width, "0");
  const groups: string[] = [];
  for (let i = 0; i < padded.length; i += 3) groups.push(padded.slice(i, i + 3));
  return `${level}/${groups.join("/")}`;
}

/** One OpenConditions predicted-speed profile segment (`segments/profiles.json`). */
export interface ProfileSegment {
  /** OSM way id, transmitted as a string because it's a bigint on the wire. */
  way_id: string;
  dir: "f" | "b";
  free_flow_kph: number;
  constrained_kph: number;
  /**
   * 168 hourly speeds, Sunday-first (`hourly[24*day + hour]`); `null` falls back
   * to `free_flow_kph`. The bake skips and counts a profile of any other length.
   */
  hourly: (number | null)[];
}

/**
 * The feed is cast from JSON without a schema, so a short or missing `hourly`
 * array would otherwise be encoded with invented hours that look like real
 * data. Such profiles are dropped here and only counted.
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
  /** Base URL of the OpenConditions ingest extension (`GET {url}/segments/profiles.json`). */
  openConditionsUrl: string;
  /** The feed's token, sent as a bearer token with every OpenConditions read when set. */
  openConditionsToken?: string;
  /** Host-visible directory the per-tile CSVs are written to. Defaults under `DATA_DIR`. */
  csvDir?: string;
  /** Test seam; production creates a unique directory for every prepared bake. */
  preparedGeneration?: string;
  /** Same directory as seen INSIDE the Valhalla container. Defaults to the `osm-pbf` shared mount point. */
  containerCsvDir?: string;
  configPath?: string;
  /** Test seam: invoked instead of a real `fetch()` against `${openConditionsUrl}/segments/profiles.json`. */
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
  /** Whether `ensureTrafficExtract` rebuilt `traffic.tar`. False when the bake was skipped for having no rows. */
  built: boolean;
  /** Profiles whose way appears in the way→edge map. Because the map is derived
   * from a key set containing every profile way immediately before it is read,
   * this is exactly "profile ways present in the graph". */
  resolvable: number;
  /** Of those, the ones that also had an edge in the profile's direction. */
  matched: number;
  /**
   * `matched` as a percentage of `resolvable`. Catches direction-mapping and
   * graph-shape regressions. It CANNOT catch a narrow map — that drops profiles
   * from numerator and denominator alike and leaves the ratio near 100 — which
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
  // bind mount — it's the Valhalla consumer's osm-pbf directory that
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

async function defaultFetchProfiles(
  openConditionsUrl: string,
  openConditionsToken: string | undefined,
): Promise<ProfileSegment[]> {
  // The request carries the feed's token: a provider must not send it on to
  // another platform address or the internet.
  const res = await fetch(`${openConditionsUrl}/segments/profiles.json`, {
    headers: openConditionsHeaders(openConditionsToken),
    redirect: "error",
  });
  if (!res.ok) {
    throw new Error(`bake-predicted: OpenConditions profiles feed responded ${res.status}`);
  }
  return (await res.json()) as ProfileSegment[];
}

const SPEED_FIELD_MIN_KPH = 0;
/**
 * Defensive upper bound for the freeflow/constrained CSV fields. Real
 * Valhalla behavior for these single-byte fields near/above this value is
 * NOT validated in this test suite — flagged for operator acceptance on a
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
 * so it's never floored away — the caller always ships the field.
 */
function clampSpeedField(kph: number): number {
  const rounded = Math.round(kph);
  return Math.min(SPEED_FIELD_MAX_KPH, Math.max(SPEED_FIELD_MIN_KPH, rounded));
}

interface TileGroup {
  level: number;
  tile: number;
  lines: string[];
}

/**
 * Fetches OpenConditions' predicted-speed profiles, encodes each into
 * Valhalla's DCT-II payload, groups the resulting rows into per-tile CSVs at
 * their `tileSuffix` paths, runs `valhalla_add_predicted_traffic` against
 * them, then rebuilds the downstream traffic extract. Order matters: the
 * way-to-edge map is re-derived FIRST so the bake matches against this graph
 * rather than against whatever an earlier job left on disk, then the bake runs,
 * then `ensureTrafficExtract({ force: true })` rebuilds the extract against
 * the now-updated tiles — that call ALSO restarts Valhalla itself, so no
 * separate restart is issued here.
 */
export async function bakePredicted(deps: BakePredictedDeps): Promise<BakePredictedResult> {
  const preparedGeneration = deps.preparedGeneration ?? randomUUID();
  const csvDir = deps.csvDir ?? join(defaultCsvDir(), preparedGeneration);

  const fetchProfiles =
    deps.fetchProfiles ??
    (() => defaultFetchProfiles(deps.openConditionsUrl, deps.openConditionsToken));
  const resolveCoveredWayIds =
    deps.getCoveredWayIds ??
    (() => fetchCoveredWayIds(deps.openConditionsUrl, deps.openConditionsToken));
  const loadEdges = deps.loadWaysToEdges ?? (() => loadWaysToEdgesDefault());
  const refreshWays = deps.refreshWaysToEdges ?? refreshWaysToEdgesDefault;

  // Re-derive the way->edge map BEFORE reading it. The copy on disk is written
  // by whichever job last needed one, and is only rewritten on a graph rebuild
  // or a cold boot, so it can be arbitrarily stale. On 2026-07-27 this bake read
  // one that resolved 33 rows where the same matching against a current map
  // resolves 2,776 — roughly 1% — while the profile feed was already full.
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
      `bake-predicted: all ${malformed} profiles from ${deps.openConditionsUrl}/segments/profiles.json lack a full week of hourly speeds`,
    );
  }
  if (malformed > 0) {
    deps.logger?.warn("bake-predicted: skipped profiles without a full week of hourly speeds", {
      segments: fetchedProfiles.length,
      malformed,
    });
  }
  const waysResult = await refreshWays(coveredWayIds, { logger: deps.logger });
  const waysToEdges = await loadEdges();

  const tiles = new Map<string, TileGroup>();
  let rows = 0;
  let matched = 0;
  let resolvable = 0;

  for (const profile of profiles) {
    const wayId = Number(profile.way_id);
    if (!Number.isFinite(wayId)) continue;

    const edges = waysToEdges.get(wayId);
    if (!edges || edges.length === 0) continue;
    resolvable++;

    const forward = profile.dir === "f";
    const matching = edges.filter((edge) => edge.forward === forward);
    if (matching.length === 0) continue;
    matched++;

    const buckets = expandHourlyToBuckets(profile.hourly, profile.free_flow_kph);
    const base64 = encodePredictedSpeeds(buckets);
    const freeflow = clampSpeedField(profile.free_flow_kph);
    const constrained = clampSpeedField(profile.constrained_kph);

    for (const edge of matching) {
      const key = `${edge.level}:${edge.tile}`;
      let group = tiles.get(key);
      if (!group) {
        group = { level: edge.level, tile: edge.tile, lines: [] };
        tiles.set(key, group);
      }
      group.lines.push(
        `${edge.level}/${edge.tile}/${edge.index},${freeflow},${constrained},${base64}`,
      );
      rows++;
    }
  }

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

  // Rebuilding the tiles and bouncing Valhalla to apply nothing is pure
  // downtime, so a bake with no rows stops here. The map refresh at the top of
  // this function has already run, so this is not a state the next bake is
  // stuck in.
  if (rows === 0) {
    deps.logger?.warn("bake-predicted: no rows matched, skipping bake and extract rebuild", counts);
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
  // The second is the one that would have caught 2026-07-27 — the first reads
  // ~100% whether the map holds 33 ways or 2,560.
  if (matchRatePct < MIN_HEALTHY_MATCH_RATE_PCT) {
    deps.logger?.warn("bake-predicted: low match rate", counts);
  }
  if (coverageRatePct < MIN_HEALTHY_COVERAGE_RATE_PCT) {
    deps.logger?.warn("bake-predicted: way→edge map covers too little of the feed", counts);
  }

  await rm(csvDir, { recursive: true, force: true });
  await mkdir(csvDir, { recursive: true });
  for (const group of tiles.values()) {
    const filePath = join(csvDir, `${tileSuffix(group.level, group.tile)}.csv`);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, `${group.lines.join("\n")}\n`, "utf8");
  }

  // Tile mutation, extract rebuilding, final way-edge generation, validation,
  // and restart are one fenced operations-authority transaction. Splitting
  // these into calls lets the live writer mmap a replacement mid-sequence.
  const maintained = await runOpsOperation({
    kind: "valhalla.traffic.maintain",
    plan: "apply-predicted-and-rebuild",
    preparedGeneration,
  });

  const result: BakePredictedResult = {
    ...counts,
    rows,
    tiles: tiles.size,
    // Without a Valhalla container the agent changes nothing.
    built: maintained.changed,
    wayCount: waysResult.wayCount,
    edgeCount: waysResult.edgeCount,
  };
  deps.logger?.info("bake-predicted: cycle complete", { ...result });
  return result;
}
