import {
  type ContributingRecord,
  contributorsForRecords,
  readCapturedFieldContributors,
  snapshotContributors,
} from "./contributors.js";
import {
  decodeMotisLineReference,
  decodeMotisRoutePatternId,
  type MotisRoutePatternIdV1,
} from "./motis-route-pattern-id.js";
import type { Attribution } from "./types/attribution.js";
import { freshnessNow } from "./types/freshness.js";
import { withAttribution } from "./types/result.js";
import type { TripItinerary, TripLeg } from "./types/transit.js";

/** Host supplies a captured index; the pure adapter owns no provider runtime. */
export interface MotisContributorIndex {
  getById(sourceId: string): Attribution | undefined;
  listMotisFeedTags(): string[];
}

interface MaybeStopShape {
  id?: unknown;
  stopId?: unknown;
  tripId?: unknown;
  routeId?: unknown;
  route?: unknown;
  legs?: unknown;
  itineraries?: unknown;
  stops?: unknown;
  from?: unknown;
  to?: unknown;
  intermediateStops?: unknown;
  seeds?: unknown;
  stop?: unknown;
  affectedRouteIds?: unknown;
  affectedStopIds?: unknown;
}

interface TagAccumulator {
  single: string | undefined;
  set: Set<string> | null;
}

interface ResolvedTagReceipt {
  raw: Attribution | undefined;
  snapshot: Attribution | null;
  invalid: boolean;
}

const EMPTY_TAG_SET: ReadonlySet<string> = new Set();
const frozenTagSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
const frozenReceiptCache = new WeakMap<
  Attribution,
  { snapshot: Attribution | null; invalid: boolean }
>();
const ROUTE_PATTERN_SCALAR_FIELDS = [
  "shortName",
  "longName",
  "mode",
  "color",
  "textColor",
  "operatorName",
] as const;

function getFeedTagSet(feedTags: readonly string[]): ReadonlySet<string> {
  if (feedTags.length === 0) return EMPTY_TAG_SET;
  if (Object.isFrozen(feedTags)) {
    let cached = frozenTagSetCache.get(feedTags);
    if (!cached) {
      cached = new Set(feedTags);
      frozenTagSetCache.set(feedTags, cached);
    }
    return cached;
  }
  return new Set(feedTags);
}

function addTag(acc: TagAccumulator, tag: string): void {
  if (acc.set !== null) {
    acc.set.add(tag);
    return;
  }
  if (acc.single === undefined) {
    acc.single = tag;
    return;
  }
  if (acc.single === tag) return;
  const set = new Set<string>();
  set.add(acc.single);
  set.add(tag);
  acc.set = set;
}

function mergeTags(target: TagAccumulator, source: TagAccumulator): void {
  if (source.set !== null) {
    for (const tag of source.set) addTag(target, tag);
  } else if (source.single !== undefined) {
    addTag(target, source.single);
  }
}

function tagsFromAccumulator(acc: TagAccumulator): string[] {
  if (acc.set !== null) return Array.from(acc.set);
  return acc.single !== undefined ? [acc.single] : [];
}

/**
 * Strip the MOTIS instance prefix (`ms:`, `mo:`, or `mr:`) from an id and find
 * the longest matching feed tag in `tagSet` where the remainder either equals
 * the tag or starts with `<tag>_`.
 *
 * MOTIS feed tags can themselves contain underscores (e.g.
 * `au-nsw_Transport-for-New-South-Wales-...`), so we check an exact match first
 * and then walk underscore boundaries right-to-left — mathematically equivalent
 * to scanning tags sorted longest-first, in O(#underscores) time.
 */
function feedTagFromId(id: string | undefined, tagSet: ReadonlySet<string>): string | undefined {
  if (!id || tagSet.size === 0) return undefined;
  const rest =
    id.startsWith("ms:") || id.startsWith("mo:") || id.startsWith("mr:") ? id.slice(3) : id;
  if (tagSet.has(rest)) return rest;
  for (
    let idx = rest.lastIndexOf("_");
    idx >= 0;
    idx = idx === 0 ? -1 : rest.lastIndexOf("_", idx - 1)
  ) {
    const candidate = rest.slice(0, idx);
    if (tagSet.has(candidate)) return candidate;
  }
  return undefined;
}

function addCandidateFeedTags(
  candidate: unknown,
  tagSet: ReadonlySet<string>,
  acc: TagAccumulator,
): void {
  if (typeof candidate !== "string") return;
  if (candidate.startsWith("ms:rp:")) {
    const pattern = decodeMotisRoutePatternId(candidate);
    if (pattern) {
      for (const routeId of pattern.r) {
        const tag = feedTagFromId(routeId, tagSet);
        if (tag) addTag(acc, tag);
      }
      return;
    }
  } else if (candidate.startsWith("ms:ln:")) {
    const line = decodeMotisLineReference(candidate);
    if (line) {
      const tag = feedTagFromId(line.r, tagSet);
      if (tag) addTag(acc, tag);
      return;
    }
  }
  const tag = feedTagFromId(candidate, tagSet);
  if (tag) addTag(acc, tag);
}

function addDirectFeedTags(
  obj: MaybeStopShape,
  tagSet: ReadonlySet<string>,
  acc: TagAccumulator,
  decodedIdPattern?: MotisRoutePatternIdV1 | null,
): void {
  if (decodedIdPattern) {
    for (const routeId of decodedIdPattern.r) {
      const tag = feedTagFromId(routeId, tagSet);
      if (tag) addTag(acc, tag);
    }
  } else if (decodedIdPattern === undefined) {
    addCandidateFeedTags(obj.id, tagSet, acc);
  } else if (typeof obj.id === "string") {
    // `obj.id` was already checked as a non-pattern (either not `ms:rp:` or invalid pattern);
    // still handle `ms:ln:` and plain feed-tagged ids identically to addCandidateFeedTags.
    if (obj.id.startsWith("ms:ln:")) {
      const line = decodeMotisLineReference(obj.id);
      if (line) {
        const tag = feedTagFromId(line.r, tagSet);
        if (tag) addTag(acc, tag);
      } else {
        const tag = feedTagFromId(obj.id, tagSet);
        if (tag) addTag(acc, tag);
      }
    } else {
      const tag = feedTagFromId(obj.id, tagSet);
      if (tag) addTag(acc, tag);
    }
  }
  addCandidateFeedTags(obj.stopId, tagSet, acc);
  addCandidateFeedTags(obj.tripId, tagSet, acc);
  addCandidateFeedTags(obj.routeId, tagSet, acc);
  if (Array.isArray(obj.affectedRouteIds)) {
    for (let i = 0; i < obj.affectedRouteIds.length; i++) {
      addCandidateFeedTags(obj.affectedRouteIds[i], tagSet, acc);
    }
  }
  if (Array.isArray(obj.affectedStopIds)) {
    for (let i = 0; i < obj.affectedStopIds.length; i++) {
      addCandidateFeedTags(obj.affectedStopIds[i], tagSet, acc);
    }
  }
}

function collectFeedTagsInto(
  node: unknown,
  tagSet: ReadonlySet<string>,
  acc: TagAccumulator,
): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectFeedTagsInto(node[i], tagSet, acc);
    return;
  }
  if (typeof node !== "object") return;
  const obj = node as MaybeStopShape;
  addDirectFeedTags(obj, tagSet, acc);
  if (Array.isArray(obj.legs)) collectFeedTagsInto(obj.legs, tagSet, acc);
  if (Array.isArray(obj.itineraries)) collectFeedTagsInto(obj.itineraries, tagSet, acc);
  if (Array.isArray(obj.stops)) collectFeedTagsInto(obj.stops, tagSet, acc);
  if (obj.route) collectFeedTagsInto(obj.route, tagSet, acc);
  if (obj.from) collectFeedTagsInto(obj.from, tagSet, acc);
  if (obj.to) collectFeedTagsInto(obj.to, tagSet, acc);
  if (Array.isArray(obj.intermediateStops)) {
    collectFeedTagsInto(obj.intermediateStops, tagSet, acc);
  }
  if (Array.isArray(obj.seeds)) collectFeedTagsInto(obj.seeds, tagSet, acc);
  if (obj.stop) collectFeedTagsInto(obj.stop, tagSet, acc);
}

function isDeeplyFrozen(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  for (const child of Object.values(value)) {
    if (child && typeof child === "object" && !isDeeplyFrozen(child)) return false;
  }
  return true;
}

function createTagReceiptResolver(index: MotisContributorIndex | undefined) {
  const byTag = new Map<string, ResolvedTagReceipt>();

  const resolve = (tag: string): ResolvedTagReceipt => {
    let entry = byTag.get(tag);
    if (entry !== undefined) return entry;
    const raw = index?.getById(tag);
    if (raw === undefined) {
      entry = { raw: undefined, snapshot: null, invalid: false };
    } else {
      const cached = frozenReceiptCache.get(raw);
      if (cached !== undefined) {
        entry = { raw, snapshot: cached.snapshot, invalid: cached.invalid };
      } else {
        const snapped = snapshotContributors([raw]);
        const first = snapped[0];
        const computed =
          first !== undefined
            ? { snapshot: first, invalid: false }
            : { snapshot: null, invalid: true };
        if (isDeeplyFrozen(raw)) {
          frozenReceiptCache.set(raw, computed);
        }
        entry = { raw, snapshot: computed.snapshot, invalid: computed.invalid };
      }
    }
    byTag.set(tag, entry);
    return entry;
  };

  const snapshotAccumulator = (acc: TagAccumulator): Attribution[] => {
    if (acc.set === null) {
      if (acc.single === undefined) return [];
      const entry = resolve(acc.single);
      return entry.snapshot !== null ? [entry.snapshot] : [];
    }
    const receipts: Attribution[] = [];
    for (const tag of acc.set) {
      const entry = resolve(tag);
      if (entry.invalid) return [];
      if (entry.snapshot !== null) receipts.push(entry.snapshot);
    }
    if (receipts.length <= 1) return receipts;
    return snapshotContributors(receipts);
  };

  return { resolve, snapshotAccumulator };
}

/**
 * Walk an arbitrary MOTIS-derived response shape and collect every feed tag
 * embedded in stop/trip ids it carries. Deduplicated, insertion-ordered.
 *
 * `feedTagsByLength` is the AttributionIndex's MOTIS feed-tag set; longest
 * prefix matching is performed via exact Set lookups over underscore
 * boundaries so ordering of `feedTagsByLength` does not affect correctness.
 * If empty, returns an empty array; the caller preserves the unknown supplier
 * as [].
 *
 * Supports: TransitStop, Departure, VehicleJourney, TripPlan, TripItinerary,
 * TripLeg, VehicleJourneyStop, VehiclePosition, ServiceAlert, and plain arrays
 * of the above.
 * Anything it does not understand contributes zero tags.
 */
export function extractFeedTags(data: unknown, feedTagsByLength: string[]): string[] {
  if (feedTagsByLength.length === 0) return [];
  const tagSet = getFeedTagSet(feedTagsByLength);
  const acc: TagAccumulator = { single: undefined, set: null };
  collectFeedTagsInto(data, tagSet, acc);
  return tagsFromAccumulator(acc);
}

/**
 * Walk each itinerary leg and populate `leg.attributions` based on the feed
 * tags embedded in the leg's stop/trip ids. Leaves legs with no recognisable
 * feed tags unchanged (the trip-level envelope still credits the union).
 *
 * When `index` is missing or returns no feed tags, all legs pass through
 * untouched so single-feed planners and offline tests are behaviour-preserving.
 */
export function annotateLegsWithAttribution(
  itineraries: TripItinerary[],
  index: MotisContributorIndex | undefined,
): TripItinerary[] {
  if (!index) return itineraries;
  const tagSet = getFeedTagSet(index.listMotisFeedTags());
  if (tagSet.size === 0) return itineraries;
  const resolver = createTagReceiptResolver(index);
  return itineraries.map((itin) => ({
    ...itin,
    legs: annotateLegs(itin.legs, tagSet, resolver),
  }));
}

/** Annotate each leg, and the legs of each of its alternatives, from its feed tags. */
function annotateLegs(
  legs: TripLeg[],
  tagSet: ReadonlySet<string>,
  resolver: ReturnType<typeof createTagReceiptResolver>,
): TripLeg[] {
  return legs.map((originalLeg) => {
    const leg = originalLeg.alternatives?.length
      ? {
          ...originalLeg,
          alternatives: originalLeg.alternatives.map((alt) => ({
            ...alt,
            ...(alt.legs ? { legs: annotateLegs(alt.legs, tagSet, resolver) } : {}),
          })),
        }
      : originalLeg;
    const acc: TagAccumulator = { single: undefined, set: null };
    collectFeedTagsInto(leg, tagSet, acc);
    if (acc.single === undefined) return leg;
    const attributions: Attribution[] = [];
    const receipts: Attribution[] = [];
    let hasInvalid = false;
    if (acc.set === null) {
      const entry = resolver.resolve(acc.single);
      if (entry.raw !== undefined) {
        attributions.push(entry.raw);
        if (entry.invalid) hasInvalid = true;
        else if (entry.snapshot !== null) receipts.push(entry.snapshot);
      }
    } else {
      for (const tag of acc.set) {
        const entry = resolver.resolve(tag);
        if (entry.raw !== undefined) {
          attributions.push(entry.raw);
          if (entry.invalid) hasInvalid = true;
          else if (entry.snapshot !== null) receipts.push(entry.snapshot);
        }
      }
    }
    if (attributions.length === 0) return leg;
    const contributors = hasInvalid
      ? []
      : receipts.length <= 1
        ? receipts
        : snapshotContributors(receipts);
    const next: TripLeg = {
      ...leg,
      attributions,
      contributors,
    };
    return next;
  });
}

/**
 * Wrap a MOTIS-derived value with attributions resolved against the host's
 * AttributionIndex. Unrecognised references remain explicitly unknown;
 * a software licence is never substituted for missing timetable lineage.
 */
export function wrapMotisWithFeedAttribution<T>(
  data: T,
  index: MotisContributorIndex | undefined,
  isRealtime = false,
) {
  const tagSet = index ? getFeedTagSet(index.listMotisFeedTags()) : EMPTY_TAG_SET;
  const hasTags = tagSet.size > 0;
  const resolver = createTagReceiptResolver(index);

  const capture = (node: unknown, parentAcc: TagAccumulator | null): unknown => {
    if (Array.isArray(node)) {
      const out = new Array<unknown>(node.length);
      for (let i = 0; i < node.length; i++) {
        out[i] = capture(node[i], parentAcc);
      }
      return out;
    }
    if (!node || typeof node !== "object") return node;
    const original = node as MaybeStopShape & Record<string, unknown>;
    const result: Record<string, unknown> = { ...original };
    if (original.fieldContributors !== undefined) {
      result.fieldContributors = readCapturedFieldContributors(original.fieldContributors) ?? {};
    }

    const idPattern =
      typeof original.id === "string" && original.id.startsWith("ms:rp:")
        ? decodeMotisRoutePatternId(original.id)
        : null;

    const nodeAcc: TagAccumulator = { single: undefined, set: null };
    if (hasTags) {
      addDirectFeedTags(original, tagSet, nodeAcc, idPattern);
    }

    // Visit child subtrees in the exact order extractFeedTags traverses them so
    // deduplicated tag insertion order is preserved without re-walking children.
    if (original.legs !== undefined) {
      result.legs = capture(
        original.legs,
        hasTags && Array.isArray(original.legs) ? nodeAcc : null,
      );
    }
    if (original.itineraries !== undefined) {
      result.itineraries = capture(
        original.itineraries,
        hasTags && Array.isArray(original.itineraries) ? nodeAcc : null,
      );
    }
    if (original.stops !== undefined) {
      result.stops = capture(
        original.stops,
        hasTags && Array.isArray(original.stops) ? nodeAcc : null,
      );
    }
    if (original.route !== undefined) {
      result.route = capture(original.route, hasTags && original.route ? nodeAcc : null);
    }
    if (original.from !== undefined) {
      result.from = capture(original.from, hasTags && original.from ? nodeAcc : null);
    }
    if (original.to !== undefined) {
      result.to = capture(original.to, hasTags && original.to ? nodeAcc : null);
    }
    if (hasTags && Array.isArray(original.intermediateStops)) {
      collectFeedTagsInto(original.intermediateStops, tagSet, nodeAcc);
    }
    if (original.seeds !== undefined) {
      result.seeds = capture(
        original.seeds,
        hasTags && Array.isArray(original.seeds) ? nodeAcc : null,
      );
    }
    if (original.stop !== undefined) {
      result.stop = capture(original.stop, hasTags && original.stop ? nodeAcc : null);
    }

    // Subtrees captured independently without charging their feeds to the parent.
    if (original.alternatives !== undefined) {
      result.alternatives = capture(original.alternatives, null);
    }
    if (original.alerts !== undefined) {
      result.alerts = capture(original.alerts, null);
    }
    if (original.remarks !== undefined) {
      result.remarks = capture(original.remarks, null);
    }
    if (original.fare !== undefined) {
      result.fare = capture(original.fare, null);
    }

    if (parentAcc !== null) {
      mergeTags(parentAcc, nodeAcc);
    }

    // MOTIS transport references are decoded against the active known-file index;
    // unknown feed references remain explicitly unknown, never a manifest fallback.
    const needsSeedFields = typeof original.arrivalSeconds === "number" && Boolean(original.stop);
    const needsPatternFields = idPattern !== null && original.fieldContributors === undefined;
    const needsMatched =
      original.contributors === undefined || needsSeedFields || needsPatternFields;
    const matchedSnapshot = needsMatched ? resolver.snapshotAccumulator(nodeAcc) : [];

    result.contributors =
      original.contributors !== undefined
        ? snapshotContributors(original.contributors as Attribution[])
        : needsSeedFields || needsPatternFields
          ? matchedSnapshot.slice()
          : matchedSnapshot;
    if (needsSeedFields) {
      result.lineageComplete = false;
      result.fieldContributors = {
        lat: matchedSnapshot.slice(),
        lng: matchedSnapshot.slice(),
        stop: matchedSnapshot.slice(),
        arrivalSeconds: [],
      };
    }
    if (
      Array.isArray(original.seeds) ||
      (original.lattice && original.values) ||
      (original.queryTime && Array.isArray(original.results))
    ) {
      result.lineageComplete = false;
    }
    // A route pattern's geometry can combine several feeds, while its visible
    // name/color/mode come from the first typed transport reference.
    if (needsPatternFields) {
      const scalarAcc: TagAccumulator = { single: undefined, set: null };
      if (hasTags && idPattern.r.length > 0) {
        addCandidateFeedTags(idPattern.r[0], tagSet, scalarAcc);
      }
      const scalarSnapshot = resolver.snapshotAccumulator(scalarAcc);
      const fieldContributors: Record<string, Attribution[]> = {};
      for (const field of ROUTE_PATTERN_SCALAR_FIELDS) {
        fieldContributors[field] = scalarSnapshot.slice();
      }
      fieldContributors.geometry = matchedSnapshot.slice();
      result.fieldContributors = fieldContributors;
    }
    return result;
  };

  const captured = capture(data, null) as T;
  const records = (Array.isArray(captured) ? captured : [captured]) as ContributingRecord[];
  return withAttribution(
    captured,
    contributorsForRecords(records),
    freshnessNow({ hasRealtimeData: isRealtime }),
  );
}
