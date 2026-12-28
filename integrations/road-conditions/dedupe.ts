import { itemAt } from "@openmapx/core";
import { hasRestrictionEvidence } from "./effects.js";
import type { LocalizedText, RoadConditionEvent } from "./types.js";

const CLUSTER_METERS = 60;
/** Upper bound on vertices compared per geometry, so a long line/polygon can't
 * blow up the cluster comparison. Vertices beyond this are evenly downsampled. */
const VERTEX_SAMPLE = 24;
const RAW_VERTEX_CAP = 512;
const M_PER_DEG = 111_320;
const DIST_EPS = 1e-6;
const HYPOT_BAND_EPS = 1e-9;

const PASS1_CELL_DEG = 0.01;
const PASS1_MAX_CELLS = 64;
const PASS1_MAX_LAT = 85;
const PASS1_MAX_LAT_SPAN_DEG = 0.5;
const CELL_KEY_LON_OFFSET = 20_000;
const CELL_KEY_LAT_OFFSET = 10_000;
const CELL_KEY_LAT_STRIDE = 20_000;

const COVER_METERS = 15;
const COPY_ALONG_METERS = 30;
const SAME_DAY_H = 25;
const SAME_MONTH_H = 31 * 24;
const SAMPLES = 64;
/** Shorter than this, a geometry is a point: it cannot cover a line. */
const POINT_METERS = 20;
/** Grid cells, about a kilometre across, that a bounding box grown by {@link COVER_METERS} touches. */
const CELL_DEG = 0.01;
/**
 * At most this many cells (about 50 km square) per record: a record spanning
 * more is not compared across sources, rather than indexed in a number of
 * cells its publisher chooses.
 */
const MAX_CELLS = 2500;
const SEGMENT_CHUNK_SIZE = 16;

const SCRATCH_AX = new Float64Array(VERTEX_SAMPLE);
const SCRATCH_AY = new Float64Array(VERTEX_SAMPLE);
const SCRATCH_BX = new Float64Array(VERTEX_SAMPLE);
const SCRATCH_BY = new Float64Array(VERTEX_SAMPLE);

function packCellKey(cx: number, cy: number): number {
  return (cx + CELL_KEY_LON_OFFSET) * CELL_KEY_LAT_STRIDE + (cy + CELL_KEY_LAT_OFFSET);
}

/** Every [lon,lat] vertex of a geometry, evenly downsampled to {@link VERTEX_SAMPLE}.
 * Sampling across the whole geometry (not just the first vertices) keeps a long
 * line represented end to end. */
function positions(geometry: RoadConditionEvent["geometry"]): [number, number][] {
  const raw: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (raw.length >= RAW_VERTEX_CAP || !Array.isArray(c)) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      raw.push([c[0], c[1]]);
      return;
    }
    for (const x of c) {
      if (raw.length >= RAW_VERTEX_CAP) break;
      walk(x);
    }
  };
  const g = geometry as { coordinates?: unknown; geometries?: unknown[] };
  if (Array.isArray(g.geometries)) {
    for (const sub of g.geometries) walk((sub as { coordinates?: unknown }).coordinates);
  } else {
    walk(g.coordinates);
  }
  if (raw.length <= VERTEX_SAMPLE) return raw;
  const stride = raw.length / VERTEX_SAMPLE;
  const out: [number, number][] = [];
  for (let i = 0; i < VERTEX_SAMPLE; i++) {
    out.push(itemAt(raw, Math.floor(i * stride), "vertex sample"));
  }
  return out;
}

interface PosBounds {
  verts: [number, number][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  refLat: number;
  finite: boolean;
  overflow: boolean;
  minCx: number;
  maxCx: number;
  minCy: number;
  maxCy: number;
}

function computePosBounds(verts: [number, number][]): PosBounds {
  const first = verts[0];
  const refLat = first ? first[1] : Number.NaN;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let finite = true;
  let overflow = false;

  for (const [x, y] of verts) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      finite = false;
      overflow = true;
      break;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (Math.abs(x) > 180 || Math.abs(y) > PASS1_MAX_LAT) {
      overflow = true;
    }
  }

  let minCx = 0;
  let maxCx = -1;
  let minCy = 0;
  let maxCy = -1;
  if (!overflow) {
    if (maxY - minY > PASS1_MAX_LAT_SPAN_DEG) {
      overflow = true;
    } else {
      minCx = Math.floor(minX / PASS1_CELL_DEG);
      maxCx = Math.floor(maxX / PASS1_CELL_DEG);
      minCy = Math.floor(minY / PASS1_CELL_DEG);
      maxCy = Math.floor(maxY / PASS1_CELL_DEG);
      if ((maxCx - minCx + 1) * (maxCy - minCy + 1) > PASS1_MAX_CELLS) {
        overflow = true;
      }
    }
  }

  return { verts, minX, minY, maxX, maxY, refLat, finite, overflow, minCx, maxCx, minCy, maxCy };
}

function posBboxesWithinCluster(a: PosBounds, b: PosBounds): boolean {
  if (!a.finite || !b.finite) return true;
  const dLat = (CLUSTER_METERS + DIST_EPS) / M_PER_DEG;
  if (a.maxY + dLat < b.minY || b.maxY + dLat < a.minY) return false;
  const absCos = Math.abs(Math.cos((((a.refLat + b.refLat) / 2) * Math.PI) / 180));
  if (absCos > 1e-9) {
    const dLon = dLat / absCos;
    if (a.maxX + dLon < b.minX || b.maxX + dLon < a.minX) return false;
  }
  return true;
}

function pointWithinSegmentLocal(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  meters: number,
  bound: number,
  tightSq: number,
  looseSq: number,
): boolean {
  const minX = Math.min(ax, bx);
  const maxX = Math.max(ax, bx);
  if (px < minX - bound || px > maxX + bound) return false;
  const minY = Math.min(ay, by);
  const maxY = Math.max(ay, by);
  if (py < minY - bound || py > maxY + bound) return false;

  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  const d2 = ex * ex + ey * ey;
  if (d2 <= tightSq) return true;
  return d2 <= looseSq && Math.hypot(ex, ey) <= meters;
}

function anyVertexWithinPolylineLocal(
  ax: Float64Array,
  ay: Float64Array,
  na: number,
  bx: Float64Array,
  by: Float64Array,
  nb: number,
  meters: number,
  bound: number,
  tightSq: number,
  looseSq: number,
): boolean {
  if (nb === 1) {
    const x0 = bx[0] ?? 0;
    const y0 = by[0] ?? 0;
    for (let i = 0; i < na; i++) {
      const ex = (ax[i] ?? 0) - x0;
      const ey = (ay[i] ?? 0) - y0;
      const d2 = ex * ex + ey * ey;
      if (d2 <= tightSq) return true;
      if (d2 <= looseSq && Math.hypot(ex, ey) <= meters) return true;
    }
    return false;
  }

  for (let i = 0; i < na; i++) {
    const px = ax[i] ?? 0;
    const py = ay[i] ?? 0;
    let prevX = bx[0] ?? 0;
    let prevY = by[0] ?? 0;
    for (let j = 1; j < nb; j++) {
      const curX = bx[j] ?? 0;
      const curY = by[j] ?? 0;
      if (
        pointWithinSegmentLocal(px, py, prevX, prevY, curX, curY, meters, bound, tightSq, looseSq)
      ) {
        return true;
      }
      prevX = curX;
      prevY = curY;
    }
  }
  return false;
}

/**
 * Whether the minimum vertex-to-segment distance between two geometries (checked
 * both ways) is at most {@link CLUSTER_METERS}. Uses pre-projected local
 * coordinates and squared distances with early exit.
 */
function geometryWithinCluster(a: [number, number][], b: [number, number][]): boolean {
  const a0 = a[0];
  const b0 = b[0];
  if (!a0 || !b0) return false;
  const cosRefLat = Math.cos((((a0[1] + b0[1]) / 2) * Math.PI) / 180);
  const na = a.length;
  const nb = b.length;
  for (let i = 0; i < na; i++) {
    const p = a[i];
    if (p) {
      SCRATCH_AX[i] = p[0] * M_PER_DEG * cosRefLat;
      SCRATCH_AY[i] = p[1] * M_PER_DEG;
    }
  }
  for (let i = 0; i < nb; i++) {
    const p = b[i];
    if (p) {
      SCRATCH_BX[i] = p[0] * M_PER_DEG * cosRefLat;
      SCRATCH_BY[i] = p[1] * M_PER_DEG;
    }
  }

  const bound = CLUSTER_METERS + DIST_EPS;
  const tight = CLUSTER_METERS - HYPOT_BAND_EPS;
  const loose = CLUSTER_METERS + HYPOT_BAND_EPS;
  const tightSq = tight * tight;
  const looseSq = loose * loose;

  if (
    anyVertexWithinPolylineLocal(
      SCRATCH_AX,
      SCRATCH_AY,
      na,
      SCRATCH_BX,
      SCRATCH_BY,
      nb,
      CLUSTER_METERS,
      bound,
      tightSq,
      looseSq,
    )
  ) {
    return true;
  }
  return anyVertexWithinPolylineLocal(
    SCRATCH_BX,
    SCRATCH_BY,
    nb,
    SCRATCH_AX,
    SCRATCH_AY,
    na,
    CLUSTER_METERS,
    bound,
    tightSq,
    looseSq,
  );
}

function words(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
}

function wordSetsSimilar(wa: Set<string>, wb: Set<string>): boolean {
  const sa = wa.size;
  const sb = wb.size;
  if (sa === 0 || sb === 0) return false;
  if (sa * 2 < sb || sb * 2 < sa) return false;
  const [small, big] = sa <= sb ? [wa, wb] : [wb, wa];
  let inter = 0;
  for (const w of small) if (big.has(w)) inter++;
  const union = sa + sb - inter;
  return union > 0 && inter / union >= 0.5;
}

interface ParsedHeadlineEntry {
  lang: string;
  words: Set<string>;
}

interface RoadInfo {
  size: number;
  single: string | undefined;
  set: Set<string> | undefined;
}

const EMPTY_ROAD_INFO: RoadInfo = { size: 0, single: undefined, set: undefined };

const roadKey = (s: string) => s.toLowerCase().replace(/\s+/g, "");

interface EventMeta {
  event: RoadConditionEvent;
  hasEvidence: boolean;
  updatedAtMs: number | undefined;
  roads: RoadInfo | undefined;
  headline: ParsedHeadlineEntry[] | null | undefined;
  effectKinds: string | undefined;
  startHours: number | null | undefined;
  endHours: number | null | undefined;
  shape: Shape | null | undefined;
}

function createEventMeta(event: RoadConditionEvent): EventMeta {
  return {
    event,
    hasEvidence: hasRestrictionEvidence(event),
    updatedAtMs: undefined,
    roads: undefined,
    headline: undefined,
    effectKinds: undefined,
    startHours: undefined,
    endHours: undefined,
    shape: undefined,
  };
}

function getUpdatedAtMs(meta: EventMeta): number {
  if (meta.updatedAtMs === undefined) {
    meta.updatedAtMs = meta.event.updatedAt ? Date.parse(meta.event.updatedAt) : 0;
  }
  return meta.updatedAtMs;
}

function getRoadInfo(meta: EventMeta): RoadInfo {
  if (meta.roads !== undefined) return meta.roads;
  const roads = meta.event.roads;
  if (!roads || roads.length === 0) {
    meta.roads = EMPTY_ROAD_INFO;
    return EMPTY_ROAD_INFO;
  }
  let single: string | undefined;
  let set: Set<string> | undefined;
  for (const r of roads) {
    if (r.ref) {
      const k = roadKey(r.ref);
      if (set) set.add(k);
      else if (single === undefined) single = k;
      else if (single !== k) set = new Set([single, k]);
    }
    for (const name of r.name ?? []) {
      const k = roadKey(name.text);
      if (k) {
        if (set) set.add(k);
        else if (single === undefined) single = k;
        else if (single !== k) set = new Set([single, k]);
      }
    }
  }
  const info: RoadInfo = set
    ? { size: set.size, single: undefined, set }
    : single !== undefined
      ? { size: 1, single, set: undefined }
      : EMPTY_ROAD_INFO;
  meta.roads = info;
  return info;
}

/**
 * True when both events name roads and share NONE — i.e. they are on different
 * roads, so they must not merge even if co-located with a similar headline (an
 * interchange where two roads pass within the cluster radius). When either event
 * carries no road ref (e.g. NDW, which omits road names) there is no discriminator
 * and this returns false, preserving the geometry+headline behaviour.
 */
function roadsConflictMeta(a: EventMeta, b: EventMeta): boolean {
  const ka = getRoadInfo(a);
  if (ka.size === 0) return false;
  const kb = getRoadInfo(b);
  if (kb.size === 0) return false;
  if (ka.single !== undefined && kb.single !== undefined) return ka.single !== kb.single;
  if (ka.single !== undefined) return !(kb.set?.has(ka.single) ?? false);
  if (kb.single !== undefined) return !(ka.set?.has(kb.single) ?? false);
  if (!ka.set || !kb.set) return false;
  const [small, big] = ka.size <= kb.size ? [ka.set, kb.set] : [kb.set, ka.set];
  for (const k of small) if (big.has(k)) return false;
  return true;
}

function parseHeadline(headline: LocalizedText | undefined): ParsedHeadlineEntry[] | null {
  if (!headline?.[0]) return null;
  const entries: ParsedHeadlineEntry[] = [];
  for (const item of headline) {
    entries.push({ lang: item.lang.toLowerCase(), words: words(item.text) });
  }
  return entries;
}

function getHeadline(meta: EventMeta): ParsedHeadlineEntry[] | null {
  if (meta.headline === undefined) {
    meta.headline = parseHeadline(meta.event.headline);
  }
  return meta.headline;
}

/**
 * Whether two headlines say the same: the publishers' own texts, or any two
 * texts in one language. Providers publish in different languages, and a
 * translation never matches the original word for word.
 */
function headlineSimilarMeta(a: EventMeta, b: EventMeta): boolean {
  const ha = getHeadline(a);
  if (!ha) return false;
  const hb = getHeadline(b);
  if (!hb) return false;
  const ownA = ha[0];
  const ownB = hb[0];
  if (!ownA || !ownB) return false;
  if (wordSetsSimilar(ownA.words, ownB.words)) return true;
  if (ha.length === 1 && hb.length === 1) return false;
  for (const ta of ha) {
    for (const tb of hb) {
      if (ta.lang === tb.lang && wordSetsSimilar(ta.words, tb.words)) return true;
    }
  }
  return false;
}

function getEffectKinds(meta: EventMeta): string {
  if (meta.effectKinds === undefined) {
    meta.effectKinds = [...new Set(meta.event.effects.map((x) => x.kind))].sort().join(",");
  }
  return meta.effectKinds;
}

const hours = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 3_600_000 : undefined;
};

function getStartHours(meta: EventMeta): number | undefined {
  if (meta.startHours === undefined) {
    meta.startHours = hours(meta.event.validity.start) ?? null;
  }
  return meta.startHours ?? undefined;
}

function getEndHours(meta: EventMeta): number | undefined {
  if (meta.endHours === undefined) {
    meta.endHours = hours(meta.event.validity.end) ?? null;
  }
  return meta.endHours ?? undefined;
}

function getShape(meta: EventMeta): Shape | undefined {
  if (meta.shape === undefined) {
    meta.shape = shapeOf(meta.event.geometry) ?? null;
  }
  return meta.shape ?? undefined;
}

/**
 * What a situation does, independent of who reported it: its classification,
 * when it holds, where it heads and each effect's rule. Ids, texts and
 * provenance are left out, so two providers' copies of one situation agree.
 */
function semanticKey(e: RoadConditionEvent): string {
  return JSON.stringify([
    e.kind,
    e.type,
    e.subtype ?? null,
    e.validity,
    e.direction?.value ?? null,
    e.effects.map(
      ({ id: _id, sourceRecordRef: _ref, issues: _issues, location: _loc, ...rule }) => rule,
    ),
  ]);
}

function newer(a: RoadConditionEvent, b: RoadConditionEvent): RoadConditionEvent {
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  return tb > ta ? b : a;
}

interface SemanticBucket {
  grid: Map<number, number[]>;
  overflow: number[];
  all: number[];
  hasReplacements: boolean;
}

function indexSurvivorInBucket(
  bucket: SemanticBucket,
  idx: number,
  bounds: PosBounds,
  isReplacement: boolean,
): void {
  if (!isReplacement) {
    bucket.all.push(idx);
  } else {
    bucket.hasReplacements = true;
  }
  if (bounds.overflow) {
    if (!isReplacement || !bucket.overflow.includes(idx)) {
      bucket.overflow.push(idx);
    }
    return;
  }
  for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
    for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
      const ck = packCellKey(cx, cy);
      const list = bucket.grid.get(ck);
      if (!list) {
        bucket.grid.set(ck, [idx]);
      } else if (!isReplacement || !list.includes(idx)) {
        list.push(idx);
      }
    }
  }
}

function matchesPass1Candidate(
  survivor: EventMeta,
  survivorBound: PosBounds,
  candidate: EventMeta,
  candidateBound: PosBounds,
): boolean {
  if (!posBboxesWithinCluster(candidateBound, survivorBound)) return false;
  if (roadsConflictMeta(survivor, candidate)) return false;
  if (!headlineSimilarMeta(survivor, candidate)) return false;
  if (!geometryWithinCluster(candidateBound.verts, survivorBound.verts)) return false;
  return liesAlongMeta(survivor, candidate);
}

/**
 * Merges duplicate road-condition situations across providers. First collapses
 * exact `id` matches, then clusters situations with the same classification,
 * validity, direction and effect rules whose geometries come within
 * {@link CLUSTER_METERS} (minimum vertex-to-segment distance, so a Point and a
 * LineString — or two overlapping lines — for the same incident match) and whose
 * headlines are similar (so NDW and TomTom reporting the same accident become
 * one). Situations that name different roads never merge (see
 * {@link roadsConflictMeta}), so two incidents passing within the radius at an
 * interchange stay distinct. The newest `updatedAt` survives whole, keeping its
 * own provider, source and attribution; the other copy is dropped.
 *
 * Greedy single-linkage: each situation merges into the first matching
 * survivor, preserving exact ascending survivor-index order via a per-semantic
 * spatial index.
 */
export function dedupeRoadConditionEvents(events: RoadConditionEvent[]): RoadConditionEvent[] {
  if (events.length === 0) return [];

  const byId = new Map<string, RoadConditionEvent>();
  for (const e of events) {
    const prev = byId.get(e.id);
    byId.set(e.id, prev ? newer(prev, e) : e);
  }
  const unique = [...byId.values()];

  const survivors: EventMeta[] = [];
  const survivorBounds: Array<PosBounds | undefined> = [];
  const buckets = new Map<string, SemanticBucket>();
  const seenStamp = new Int32Array(unique.length);
  let stamp = 0;
  const candidateIdxs: number[] = [];

  for (const e of unique) {
    const meta = createEventMeta(e);
    // A situation carrying restriction evidence never merges into another.
    // Two sources' partly read rules are two claims and two provenances;
    // dropping one would silently lose what the other did not say.
    if (meta.hasEvidence) {
      survivors.push(meta);
      survivorBounds.push(undefined);
      continue;
    }

    const ep = positions(e.geometry);
    if (ep.length === 0) {
      survivors.push(meta);
      survivorBounds.push(undefined);
      continue;
    }

    const key = semanticKey(e);
    const bounds = computePosBounds(ep);
    let bucket = buckets.get(key);
    let dupIdx = -1;

    if (bucket) {
      if (bounds.overflow) {
        for (const idx of bucket.all) {
          const s = survivors[idx];
          const sb = survivorBounds[idx];
          if (s && sb && matchesPass1Candidate(s, sb, meta, bounds)) {
            dupIdx = idx;
            break;
          }
        }
      } else {
        const dLat = (CLUSTER_METERS + 1) / M_PER_DEG;
        const maxAbsLat = Math.max(Math.abs(bounds.minY), Math.abs(bounds.maxY));
        const worstLat = Math.min(PASS1_MAX_LAT, maxAbsLat + PASS1_MAX_LAT_SPAN_DEG + dLat);
        const dLon = dLat / Math.cos((worstLat * Math.PI) / 180);
        const qMinCx = Math.floor((bounds.minX - dLon) / PASS1_CELL_DEG);
        const qMaxCx = Math.floor((bounds.maxX + dLon) / PASS1_CELL_DEG);
        const qMinCy = Math.floor((bounds.minY - dLat) / PASS1_CELL_DEG);
        const qMaxCy = Math.floor((bounds.maxY + dLat) / PASS1_CELL_DEG);

        if (
          qMinCx === qMaxCx &&
          qMinCy === qMaxCy &&
          bucket.overflow.length === 0 &&
          !bucket.hasReplacements
        ) {
          const list = bucket.grid.get(packCellKey(qMinCx, qMinCy));
          if (list) {
            for (const idx of list) {
              const s = survivors[idx];
              const sb = survivorBounds[idx];
              if (s && sb && matchesPass1Candidate(s, sb, meta, bounds)) {
                dupIdx = idx;
                break;
              }
            }
          }
        } else {
          stamp++;
          candidateIdxs.length = 0;
          for (let cx = qMinCx; cx <= qMaxCx; cx++) {
            for (let cy = qMinCy; cy <= qMaxCy; cy++) {
              const list = bucket.grid.get(packCellKey(cx, cy));
              if (!list) continue;
              for (const idx of list) {
                if (seenStamp[idx] !== stamp) {
                  seenStamp[idx] = stamp;
                  candidateIdxs.push(idx);
                }
              }
            }
          }
          for (const idx of bucket.overflow) {
            if (seenStamp[idx] !== stamp) {
              seenStamp[idx] = stamp;
              candidateIdxs.push(idx);
            }
          }
          if (candidateIdxs.length > 1) {
            candidateIdxs.sort((a, b) => a - b);
          }
          for (const idx of candidateIdxs) {
            const s = survivors[idx];
            const sb = survivorBounds[idx];
            if (s && sb && matchesPass1Candidate(s, sb, meta, bounds)) {
              dupIdx = idx;
              break;
            }
          }
        }
      }
    }

    if (dupIdx === -1) {
      const idx = survivors.length;
      survivors.push(meta);
      survivorBounds.push(bounds);
      if (!bucket) {
        bucket = { grid: new Map(), overflow: [], all: [], hasReplacements: false };
        buckets.set(key, bucket);
      }
      indexSurvivorInBucket(bucket, idx, bounds, false);
    } else {
      const duplicate = survivors[dupIdx];
      if (duplicate && getUpdatedAtMs(meta) > getUpdatedAtMs(duplicate)) {
        // The newer copy survives whole, with its own geometry as the cluster's.
        survivors[dupIdx] = meta;
        survivorBounds[dupIdx] = bounds;
        if (bucket) {
          indexSurvivorInBucket(bucket, dupIdx, bounds, true);
        }
      }
    }
  }

  return foldAcrossSources(survivors);
}

/**
 * Cross-source folding, from 1,442 candidate pairs of 34 live feeds labelled by
 * hand (2026-10-28): a city's roadworks against the state's or the motorway
 * operator's record of the same works. Two publishers' records of one measure
 * agree on their dates and lie one on top of the other, but share neither the
 * publisher's own type nor, often, the exact validity or wording. Distance is
 * no signal: a street crossing a motorway lies at 0 m. So a record folds into
 * another of a different source when:
 *
 * - their kinds agree, works and closures counting as one;
 * - both state a start and an end, both within a day of the other's, or one
 *   within a day and the other within a month when the headlines also agree;
 * - one lies along the other (at least 80 %, 60 % with agreeing headlines,
 *   of its length within {@link COVER_METERS}) and, unless one is a point,
 *   the smaller covers at least 30 % of the larger: a ramp or a short section
 *   inside a long corridor record of the same works is another element of it;
 * - a point, which covers nothing, also has an agreeing headline and lies on
 *   no other named road;
 * - both state no effects, or the same kinds of effect (a closure for a
 *   closure), so the survivor's say as much;
 * - their dates' slack is at most half the shorter record: a night closure a
 *   day later is the next night's.
 *
 * On the labelled pairs this folds 99 of 140 duplicates and 91 of 192 records
 * covering part of another, against 3 of 1,109 pairs describing different
 * measures. The record covering the other survives, so a section folds into
 * the whole; a record with restriction evidence (lanes, dimensions) is never
 * dropped, and two such records never fold.
 */
type Part = [number, number][];

/** A geometry's lines, polygon rings and points as [lon,lat] vertex lists. */
function partsOf(geometry: RoadConditionEvent["geometry"]): Part[] {
  const out: Part[] = [];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c) || c.length === 0) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      out.push([[c[0], c[1]]]);
      return;
    }
    const first = c[0] as unknown;
    if (Array.isArray(first) && typeof first[0] === "number") {
      out.push((c as [number, number][]).map(([x, y]) => [x, y]));
      return;
    }
    for (const x of c) walk(x);
  };
  const g = geometry as { coordinates?: unknown; geometries?: { coordinates?: unknown }[] };
  if (Array.isArray(g.geometries)) for (const sub of g.geometries) walk(sub.coordinates);
  else walk(g.coordinates);
  return out;
}

interface ProjectedPart {
  raw: Part;
  xs: Float64Array;
  ys: Float64Array;
  segLens: Float64Array | undefined;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  chunkBboxes: Float64Array | undefined;
}

interface ProjectedShape {
  parts: ProjectedPart[];
  length: number;
  cosRefLat: number;
}

interface Shape {
  parts: Part[];
  bbox: [number, number, number, number];
  selfCosRefLat: number;
  selfProjected: ProjectedShape | undefined;
}

const shapes = new WeakMap<object, Shape | null>();

/** A geometry's parts and bounding box, computed once per geometry object. */
function shapeOf(geometry: RoadConditionEvent["geometry"]): Shape | undefined {
  const cached = shapes.get(geometry);
  if (cached !== undefined) return cached ?? undefined;
  const shape = computeShape(geometry);
  shapes.set(geometry, shape ?? null);
  return shape;
}

function computeShape(geometry: RoadConditionEvent["geometry"]): Shape | undefined {
  const parts = partsOf(geometry);
  if (parts.length === 0) return undefined;
  // A coordinate that is no longitude/latitude makes the record no shape to compare.
  if (parts.length > RAW_VERTEX_CAP) return undefined;
  let total = 0;
  for (const part of parts) {
    total += part.length;
    for (const [x, y] of part) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) {
        return undefined;
      }
    }
  }
  // Comparing two shapes costs their vertex counts multiplied: a longer line is
  // thinned evenly, keeping each part's ends, and one of more parts is not compared.
  if (total > RAW_VERTEX_CAP) {
    const stride = Math.ceil(total / RAW_VERTEX_CAP);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const lastIdx = part.length - 1;
      const thinned: Part = [];
      for (let k = 0; k < part.length; k++) {
        if (k % stride === 0 || k === lastIdx) {
          const v = part[k];
          if (v) thinned.push(v);
        }
      }
      parts[i] = thinned;
    }
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const part of parts) {
    for (const [x, y] of part) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  const bbox: [number, number, number, number] = [minX, minY, maxX, maxY];
  const selfCosRefLat = Math.cos((((minY + maxY) / 2) * Math.PI) / 180);
  return { parts, bbox, selfCosRefLat, selfProjected: undefined };
}

function projectShape(shape: Shape, cosRefLat: number): ProjectedShape {
  if (cosRefLat === shape.selfCosRefLat && shape.selfProjected) {
    return shape.selfProjected;
  }
  const projectedParts: ProjectedPart[] = [];
  let totalLength = 0;

  for (const raw of shape.parts) {
    const n = raw.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < n; i++) {
      const v = raw[i];
      if (!v) continue;
      const lx = v[0] * M_PER_DEG * cosRefLat;
      const ly = v[1] * M_PER_DEG;
      xs[i] = lx;
      ys[i] = ly;
      if (lx < minX) minX = lx;
      if (lx > maxX) maxX = lx;
      if (ly < minY) minY = ly;
      if (ly > maxY) maxY = ly;
    }

    let segLens: Float64Array | undefined;
    let chunkBboxes: Float64Array | undefined;
    if (n > 1) {
      const segCount = n - 1;
      segLens = new Float64Array(segCount);
      for (let i = 0; i < segCount; i++) {
        const len = Math.hypot((xs[i + 1] ?? 0) - (xs[i] ?? 0), (ys[i + 1] ?? 0) - (ys[i] ?? 0));
        segLens[i] = len;
        totalLength += len;
      }

      if (segCount > SEGMENT_CHUNK_SIZE) {
        const numChunks = Math.ceil(segCount / SEGMENT_CHUNK_SIZE);
        chunkBboxes = new Float64Array(numChunks * 4);
        for (let c = 0; c < numChunks; c++) {
          const startVert = c * SEGMENT_CHUNK_SIZE;
          const endVert = Math.min(n - 1, startVert + SEGMENT_CHUNK_SIZE);
          let cMinX = Infinity;
          let cMinY = Infinity;
          let cMaxX = -Infinity;
          let cMaxY = -Infinity;
          for (let v = startVert; v <= endVert; v++) {
            const vx = xs[v] ?? 0;
            const vy = ys[v] ?? 0;
            if (vx < cMinX) cMinX = vx;
            if (vx > cMaxX) cMaxX = vx;
            if (vy < cMinY) cMinY = vy;
            if (vy > cMaxY) cMaxY = vy;
          }
          const base = c * 4;
          chunkBboxes[base] = cMinX;
          chunkBboxes[base + 1] = cMinY;
          chunkBboxes[base + 2] = cMaxX;
          chunkBboxes[base + 3] = cMaxY;
        }
      }
    }

    projectedParts.push({ raw, xs, ys, segLens, minX, minY, maxX, maxY, chunkBboxes });
  }

  const projected: ProjectedShape = { parts: projectedParts, length: totalLength, cosRefLat };
  if (cosRefLat === shape.selfCosRefLat) {
    shape.selfProjected = projected;
  }
  return projected;
}

function pointWithinProjectedShape(
  px: number,
  py: number,
  target: ProjectedShape,
  meters: number,
  bound: number,
  tightSq: number,
  looseSq: number,
): boolean {
  for (const part of target.parts) {
    if (
      px < part.minX - bound ||
      px > part.maxX + bound ||
      py < part.minY - bound ||
      py > part.maxY + bound
    ) {
      continue;
    }
    const xs = part.xs;
    const ys = part.ys;
    const n = xs.length;
    if (n === 1) {
      const ex = px - (xs[0] ?? 0);
      const ey = py - (ys[0] ?? 0);
      const d2 = ex * ex + ey * ey;
      if (d2 <= tightSq) return true;
      if (d2 <= looseSq && Math.hypot(ex, ey) <= meters) return true;
      continue;
    }

    const chunks = part.chunkBboxes;
    if (chunks) {
      const numChunks = chunks.length >> 2;
      for (let c = 0; c < numChunks; c++) {
        const base = c * 4;
        if (
          px < (chunks[base] ?? 0) - bound ||
          px > (chunks[base + 2] ?? 0) + bound ||
          py < (chunks[base + 1] ?? 0) - bound ||
          py > (chunks[base + 3] ?? 0) + bound
        ) {
          continue;
        }
        const startSeg = c * SEGMENT_CHUNK_SIZE;
        const endSeg = Math.min(n - 1, startSeg + SEGMENT_CHUNK_SIZE);
        let prevX = xs[startSeg] ?? 0;
        let prevY = ys[startSeg] ?? 0;
        for (let i = startSeg + 1; i <= endSeg; i++) {
          const curX = xs[i] ?? 0;
          const curY = ys[i] ?? 0;
          if (
            pointWithinSegmentLocal(
              px,
              py,
              prevX,
              prevY,
              curX,
              curY,
              meters,
              bound,
              tightSq,
              looseSq,
            )
          ) {
            return true;
          }
          prevX = curX;
          prevY = curY;
        }
      }
    } else {
      let prevX = xs[0] ?? 0;
      let prevY = ys[0] ?? 0;
      for (let i = 1; i < n; i++) {
        const curX = xs[i] ?? 0;
        const curY = ys[i] ?? 0;
        if (
          pointWithinSegmentLocal(px, py, prevX, prevY, curX, curY, meters, bound, tightSq, looseSq)
        ) {
          return true;
        }
        prevX = curX;
        prevY = curY;
      }
    }
  }
  return false;
}

/**
 * The share of `src`'s length lying within `meters` of `dst`, evaluated at the
 * same sample points as evenly spaced sampling along each segment without
 * allocating intermediate sample arrays.
 */
function coverageProjected(
  src: ProjectedShape,
  dst: ProjectedShape,
  meters: number,
  minRequired?: number,
  earlySuccess?: number,
): number {
  const bound = meters + DIST_EPS;
  const tight = meters - HYPOT_BAND_EPS;
  const loose = meters + HYPOT_BAND_EPS;
  const tightSq = tight * tight;
  const looseSq = loose * loose;

  if (src.length === 0) {
    let totalSamples = 0;
    for (const part of src.parts) {
      if (part.raw.length > 0) totalSamples++;
    }
    if (totalSamples === 0) return 0;
    let near = 0;
    for (const part of src.parts) {
      if (part.raw.length === 0) continue;
      if (
        pointWithinProjectedShape(
          part.xs[0] ?? 0,
          part.ys[0] ?? 0,
          dst,
          meters,
          bound,
          tightSq,
          looseSq,
        )
      ) {
        near++;
      }
    }
    return near / totalSamples;
  }

  const step = src.length / SAMPLES;
  let totalSamples = 0;
  for (const part of src.parts) {
    const segLens = part.segLens;
    if (part.raw.length === 1) {
      totalSamples += 1;
    } else if (segLens) {
      for (let i = 0; i < segLens.length; i++) {
        totalSamples += Math.max(1, Math.ceil((segLens[i] ?? 0) / step));
      }
      totalSamples += 1;
    }
  }
  if (totalSamples === 0) return 0;

  const cosRefLat = src.cosRefLat;
  let near = 0;
  let tested = 0;

  for (const part of src.parts) {
    const raw = part.raw;
    if (raw.length === 1) {
      if (
        pointWithinProjectedShape(
          part.xs[0] ?? 0,
          part.ys[0] ?? 0,
          dst,
          meters,
          bound,
          tightSq,
          looseSq,
        )
      ) {
        near++;
      }
      tested++;
      if (earlySuccess !== undefined && near / totalSamples >= earlySuccess) {
        return near / totalSamples;
      }
      if (
        minRequired !== undefined &&
        (near + (totalSamples - tested)) / totalSamples < minRequired
      ) {
        return 0;
      }
      continue;
    }

    const segLens = part.segLens;
    if (!segLens) continue;
    for (let i = 0; i < segLens.length; i++) {
      const a = raw[i];
      const b = raw[i + 1];
      if (!a || !b) continue;
      const ax = a[0];
      const ay = a[1];
      const dx = b[0] - ax;
      const dy = b[1] - ay;
      const n = Math.max(1, Math.ceil((segLens[i] ?? 0) / step));

      for (let k = 0; k < n; k++) {
        const px = k === 0 ? (part.xs[i] ?? 0) : (ax + (dx * k) / n) * M_PER_DEG * cosRefLat;
        const py = k === 0 ? (part.ys[i] ?? 0) : (ay + (dy * k) / n) * M_PER_DEG;
        if (pointWithinProjectedShape(px, py, dst, meters, bound, tightSq, looseSq)) {
          near++;
        }
        tested++;
        if (earlySuccess !== undefined && near / totalSamples >= earlySuccess) {
          return near / totalSamples;
        }
        if (
          minRequired !== undefined &&
          (near + (totalSamples - tested)) / totalSamples < minRequired
        ) {
          return 0;
        }
      }
    }

    const lastIdx = raw.length - 1;
    if (
      pointWithinProjectedShape(
        part.xs[lastIdx] ?? 0,
        part.ys[lastIdx] ?? 0,
        dst,
        meters,
        bound,
        tightSq,
        looseSq,
      )
    ) {
      near++;
    }
    tested++;
    if (earlySuccess !== undefined && near / totalSamples >= earlySuccess) {
      return near / totalSamples;
    }
    if (
      minRequired !== undefined &&
      (near + (totalSamples - tested)) / totalSamples < minRequired
    ) {
      return 0;
    }
  }

  return near / totalSamples;
}

/** Whether two bounding boxes come within `meters` of each other. */
function bboxesNear(a: Shape["bbox"], b: Shape["bbox"], meters: number): boolean {
  const dLat = meters / M_PER_DEG;
  const dLon = dLat / Math.max(0.1, Math.cos((((a[1] + a[3]) / 2) * Math.PI) / 180));
  return a[0] - dLon <= b[2] && b[0] - dLon <= a[2] && a[1] - dLat <= b[3] && b[1] - dLat <= a[3];
}

function kindGroup(kind: string): string {
  return kind === "roadworks" || kind === "closure" ? "roadworks|closure" : kind;
}

/**
 * How `b` relates to `a` across sources: undefined when they are not one
 * measure, else which of them survives (the one covering the other).
 */
function crossSourceSurvivor(
  a: EventMeta,
  sa: Shape,
  b: EventMeta,
  sb: Shape,
): EventMeta | undefined {
  const evA = a.event;
  const evB = b.event;
  if (evA.source === evB.source) return undefined;
  // Two records stating effects are one measure only when they state the same
  // kinds of effect (a closure for a closure), so the survivor's say as much.
  if (evA.effects.length > 0 && evB.effects.length > 0 && getEffectKinds(a) !== getEffectKinds(b)) {
    return undefined;
  }
  const evidenceA = a.hasEvidence;
  const evidenceB = b.hasEvidence;
  if (evidenceA && evidenceB) return undefined;
  const startA = getStartHours(a);
  const endA = getEndHours(a);
  const startB = getStartHours(b);
  const endB = getEndHours(b);
  if (startA === undefined || endA === undefined || startB === undefined || endB === undefined) {
    return undefined;
  }
  const dStart = Math.abs(startA - startB);
  const dEnd = Math.abs(endA - endB);
  // A day's slack absorbs dates written as days; a night closure a day later
  // is the next night's, so the slack is at most half the shorter record.
  const day = Math.min(SAME_DAY_H, Math.min(endA - startA, endB - startB) / 2);
  const sameDays = dStart <= day && dEnd <= day;
  const oneDay = (dStart <= day && dEnd <= SAME_MONTH_H) || (dEnd <= day && dStart <= SAME_MONTH_H);
  let headlineChecked = false;
  let headlineMatched = false;
  if (!sameDays) {
    if (!oneDay) return undefined;
    headlineChecked = true;
    headlineMatched = headlineSimilarMeta(a, b);
    if (!headlineMatched) return undefined;
  }
  if (!bboxesNear(sa.bbox, sb.bbox, COVER_METERS)) return undefined;

  const cosRefLat = sa.selfCosRefLat;
  const projA = projectShape(sa, cosRefLat);
  const projB = projectShape(sb, cosRefLat);
  const point = projA.length < POINT_METERS || projB.length < POINT_METERS;
  // A point near a line or another point may be another report, or on a crossing road.
  if (point) {
    if (!(headlineChecked ? headlineMatched : headlineSimilarMeta(a, b)) || roadsConflictMeta(a, b))
      return undefined;
  }

  const along = sameDays ? 0.8 : 0.6;
  const aInB = coverageProjected(projA, projB, COVER_METERS, point ? undefined : 0.3);
  if (!point && aInB < 0.3) return undefined;
  const bInA = coverageProjected(
    projB,
    projA,
    COVER_METERS,
    point ? undefined : aInB < along ? along : 0.3,
  );
  if (Math.max(aInB, bInA) < along) return undefined;
  if (!point && Math.min(aInB, bInA) < 0.3) return undefined;

  if (evidenceA) return a;
  if (evidenceB) return b;
  // Stated effects (a closure, a limit) are what routing reads: their record stays.
  if (evA.effects.length > 0) return a;
  if (evB.effects.length > 0) return b;
  if (aInB !== bInA) return aInB > bInA ? b : a;
  return getUpdatedAtMs(b) > getUpdatedAtMs(a) ? b : a;
}

interface CellBounds {
  minCx: number;
  maxCx: number;
  minCy: number;
  maxCy: number;
}

function cellBoundsOf(bbox: Shape["bbox"]): CellBounds | undefined {
  const grow = (2 * COVER_METERS) / M_PER_DEG;
  const minCx = Math.floor((bbox[0] - grow) / CELL_DEG);
  const maxCx = Math.floor((bbox[2] + grow) / CELL_DEG);
  const minCy = Math.floor((bbox[1] - grow) / CELL_DEG);
  const maxCy = Math.floor((bbox[3] + grow) / CELL_DEG);
  const count = (maxCx - minCx + 1) * (maxCy - minCy + 1);
  if (!Number.isFinite(count) || count > MAX_CELLS) return undefined;
  return { minCx, maxCx, minCy, maxCy };
}

interface Kept {
  meta: EventMeta;
  shape: Shape | undefined;
  order: number;
  sources: Set<string>;
}

interface FoldCell {
  plain: Kept[];
  evidence: Kept[];
}

/** Folds each record into an earlier one of another source describing the same measure. */
function foldAcrossSources(metas: EventMeta[]): RoadConditionEvent[] {
  const kept: Kept[] = [];
  const gridsByKind = new Map<string, Map<number, FoldCell>>();
  const seenStamp = new Int32Array(metas.length);
  let stamp = 0;
  const near: Kept[] = [];

  const getGrid = (group: string): Map<number, FoldCell> => {
    let grid = gridsByKind.get(group);
    if (!grid) {
      grid = new Map();
      gridsByKind.set(group, grid);
    }
    return grid;
  };

  const indexKept = (
    grid: Map<number, FoldCell>,
    k: Kept,
    bounds: CellBounds,
    isReplacement: boolean,
  ) => {
    const isEv = k.meta.hasEvidence;
    for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
      for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
        const ck = packCellKey(cx, cy);
        let cell = grid.get(ck);
        if (!cell) {
          cell = { plain: [], evidence: [] };
          grid.set(ck, cell);
        }
        const list = isEv ? cell.evidence : cell.plain;
        if (!isReplacement || !list.includes(k)) {
          list.push(k);
        }
      }
    }
  };

  for (const meta of metas) {
    const shape = getShape(meta);
    const hasDates = getStartHours(meta) !== undefined && getEndHours(meta) !== undefined;
    let folded = false;

    if (shape && hasDates) {
      const bounds = cellBoundsOf(shape.bbox);
      if (bounds) {
        const group = kindGroup(meta.event.kind);
        const grid = gridsByKind.get(group);
        if (grid) {
          stamp++;
          near.length = 0;
          const isEv = meta.hasEvidence;
          for (let cx = bounds.minCx; cx <= bounds.maxCx; cx++) {
            for (let cy = bounds.minCy; cy <= bounds.maxCy; cy++) {
              const cell = grid.get(packCellKey(cx, cy));
              if (!cell) continue;
              for (const k of cell.plain) {
                if (seenStamp[k.order] !== stamp) {
                  seenStamp[k.order] = stamp;
                  near.push(k);
                }
              }
              if (!isEv) {
                for (const k of cell.evidence) {
                  if (seenStamp[k.order] !== stamp) {
                    seenStamp[k.order] = stamp;
                    near.push(k);
                  }
                }
              }
            }
          }
          if (near.length > 1) {
            near.sort((a, b) => a.order - b.order);
          }
          for (const k of near) {
            // Each source's own records stay apart, whichever of the fold survives.
            if (!k.shape || k.sources.has(meta.event.source)) continue;
            if (isEv && k.meta.hasEvidence) continue;
            const survivor = crossSourceSurvivor(k.meta, k.shape, meta, shape);
            if (!survivor) continue;
            k.sources.add(meta.event.source);
            if (survivor === meta) {
              k.meta = meta;
              k.shape = shape;
              indexKept(grid, k, bounds, true);
            }
            folded = true;
            break;
          }
        }
        if (folded) continue;
        const entry: Kept = {
          meta,
          shape,
          order: kept.length,
          sources: new Set([meta.event.source]),
        };
        kept.push(entry);
        indexKept(getGrid(group), entry, bounds, false);
        continue;
      }
    }

    if (folded) continue;
    kept.push({
      meta,
      shape,
      order: kept.length,
      sources: new Set([meta.event.source]),
    });
  }

  return kept.map((k) => k.meta.event);
}

/**
 * Whether one of two lines lies along the other, at least half of it within
 * {@link COPY_ALONG_METERS}; a point always does. Vertex distance alone lets
 * two sections that merely meet at a junction pass as one.
 */
function liesAlongMeta(a: EventMeta, b: EventMeta): boolean {
  const sa = getShape(a);
  const sb = getShape(b);
  if (!sa || !sb) return true;
  const cosRefLat = sa.selfCosRefLat;
  const projA = projectShape(sa, cosRefLat);
  const projB = projectShape(sb, cosRefLat);
  if (projA.length < POINT_METERS || projB.length < POINT_METERS) return true;
  if (coverageProjected(projA, projB, COPY_ALONG_METERS, 0.5, 0.5) >= 0.5) return true;
  return coverageProjected(projB, projA, COPY_ALONG_METERS, 0.5, 0.5) >= 0.5;
}
