import type { BBox } from "@openmapx/core";
import { diceSimilarity, haversineMeters } from "@openmapx/core";
import type { IntegrationContext, TransitProvider } from "@openmapx/integration-framework";
import { captureCacheWriter, captureTransitContributors } from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorKey,
  contributorsForField,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import { platformChanged } from "@openmapx/mobility-core/platform";
import { TTL as TTL_POLICY } from "@openmapx/mobility-core/policy";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type {
  Departure,
  Facility,
  MergedDeparture,
  MergedRoute,
  ServiceAlert,
  TransitStop,
} from "@openmapx/mobility-core/transit";
import { expandSearchQuery, getQueryVariants } from "@openmapx/provider-kit/geocoding";
import { headsignPlace, normalizeHeadsign, normalizeShortName, stationLineName } from "./dedup.js";
import type { LookupOptions, TransitOrchestrator } from "./orchestrator.js";
import { emptyResult, mergeFreshness } from "./result-merge.js";
import {
  isStreetWord,
  mainStopKey,
  stopNameKey,
  stopNameSpecificity,
  stopNameWords,
  withoutStationWords,
} from "./stop-names.js";

/** Place fan-outs look up stops the server found through provider stop search. */
const DERIVED_IDS: LookupOptions = { idOrigin: "derived" };
const MAX_TIMETABLE_DRIFT_MS = 90_000;
const TIMETABLE_BUCKET_MS = 120_000;
const TIMETABLE_BUCKET_HALF_MS = 60_000;
const HEADSIGN_SIMILARITY_MIN = 0.6;
const LINE_KIND_RE = /^(\p{L}+)\d{1,2}$/u;
const LETTERS_ONLY_RE = /^\p{L}+$/u;
const HAS_DIGIT_RE = /\d/;

/** Tracks fieldContributors maps owned by retainFieldReceipt to avoid re-cloning on repeated updates. */
const ownedFieldContributors = new WeakSet<object>();
/** Tracks Attribution[] arrays already normalized and deduplicated by snapshotContributors. */
const validatedReceipts = new WeakSet<readonly Attribution[]>();

function snapshotOnce(receipts: readonly Attribution[] | undefined): Attribution[] {
  if (!receipts || receipts.length === 0) return [];
  if (validatedReceipts.has(receipts)) {
    const copy = receipts.slice();
    validatedReceipts.add(copy);
    return copy;
  }
  const snap = snapshotContributors(receipts);
  validatedReceipts.add(snap);
  return snap;
}

function unionReceipts(
  existing: readonly Attribution[] | undefined,
  added: readonly Attribution[] | undefined,
): Attribution[] {
  const hasExisting = existing !== undefined && existing.length > 0;
  const hasAdded = added !== undefined && added.length > 0;
  if (!hasExisting) return snapshotOnce(added);
  if (!hasAdded) return snapshotOnce(existing);
  if (validatedReceipts.has(existing) && validatedReceipts.has(added)) {
    if (added.length === 1) {
      const item = added[0];
      if (item) {
        const itemKey = contributorKey(item);
        for (let i = 0; i < existing.length; i++) {
          const cur = existing[i];
          if (cur === item || (cur && contributorKey(cur) === itemKey)) {
            const copy = existing.slice();
            validatedReceipts.add(copy);
            return copy;
          }
        }
        const merged = [...existing, item];
        validatedReceipts.add(merged);
        return merged;
      }
    }
    const merged = existing.slice();
    for (let j = 0; j < added.length; j++) {
      const item = added[j];
      if (!item) continue;
      const itemKey = contributorKey(item);
      let found = false;
      for (let i = 0; i < merged.length; i++) {
        const cur = merged[i];
        if (cur === item || (cur && contributorKey(cur) === itemKey)) {
          found = true;
          break;
        }
      }
      if (!found) merged.push(item);
    }
    validatedReceipts.add(merged);
    return merged;
  }
  const snap = snapshotContributors(existing, added);
  validatedReceipts.add(snap);
  return snap;
}

function collectRowAttributions(rows: readonly MergedDeparture[]): Attribution[] {
  const seenRefs = new Set<Attribution>();
  const seenKeys = new Set<string>();
  const out: Attribution[] = [];
  for (let i = 0; i < rows.length; i++) {
    const receipts = rows[i]?.contributors;
    if (!receipts || receipts.length === 0) continue;
    if (!validatedReceipts.has(receipts)) {
      return contributorsForRecords(rows);
    }
    for (let j = 0; j < receipts.length; j++) {
      const item = receipts[j];
      if (!item || seenRefs.has(item)) continue;
      seenRefs.add(item);
      const key = contributorKey(item);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push(item);
    }
  }
  return out;
}

function validatedFieldReceipt(
  record: {
    contributors?: readonly Attribution[];
    fieldContributors?: import("@openmapx/mobility-core/contributors").FieldContributors;
  },
  field: string,
  fallback?: readonly Attribution[],
): Attribution[] {
  if (record.fieldContributors === undefined) {
    return fallback ? snapshotOnce(fallback) : snapshotOnce(record.contributors);
  }
  const receipt = contributorsForField(record, field);
  validatedReceipts.add(receipt);
  return receipt;
}

/** Preserve scalar ownership when a weaker row supplies a missing field. */
function retainFieldReceipt(
  record: {
    contributors?: readonly Attribution[];
    fieldContributors?: import("@openmapx/mobility-core/contributors").FieldContributors;
  },
  field: string,
  supplied: readonly Attribution[],
  append = false,
): void {
  let target: Record<string, Attribution[]>;
  if (record.fieldContributors) {
    if (ownedFieldContributors.has(record.fieldContributors)) {
      target = record.fieldContributors as Record<string, Attribution[]>;
    } else {
      target = { ...record.fieldContributors } as Record<string, Attribution[]>;
      ownedFieldContributors.add(target);
      record.fieldContributors = target;
    }
  } else {
    const baseReceipts = snapshotOnce(record.contributors);
    const hasBase = baseReceipts.length > 0;
    target = {};
    for (const key of Object.keys(record)) {
      if (key === "contributors" || key === "fieldContributors") continue;
      const value = (record as Record<string, unknown>)[key];
      const receipts =
        !hasBase ||
        value === undefined ||
        value === null ||
        (Array.isArray(value) && value.length === 0)
          ? []
          : baseReceipts.slice();
      if (receipts.length > 0 && (key === "providers" || key === "tripIds" || key === "remarks")) {
        validatedReceipts.add(receipts);
      }
      if (key === "__proto__") {
        Object.defineProperty(target, key, {
          value: receipts,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        target[key] = receipts;
      }
    }
    ownedFieldContributors.add(target);
    record.fieldContributors = target;
  }
  const existingFieldReceipts = Object.hasOwn(target, field) ? target[field] : undefined;
  const nextReceipts = append
    ? unionReceipts(existingFieldReceipts, supplied)
    : snapshotOnce(supplied);
  if (field === "__proto__") {
    Object.defineProperty(target, field, {
      value: nextReceipts,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[field] = nextReceipts;
  }
}

/** What a stop's board answered. */
interface StopBoard {
  stop: TransitStop;
  result: PromiseSettledResult<MobilityResult<Departure[]>>;
}

/** A stop a merged row was listed at, with the receipt for its name. */
interface RowStop {
  id: string;
  name: string;
  receipt: readonly Attribution[];
  /** The source named this as the departure's own stop, not just the stop it asked about. */
  stated: boolean;
}

/**
 * The stop a departure leaves from: its own stop when the source states one,
 * else the linked stop whose board listed it.
 */
function departureStop(
  dep: Departure,
  linkedRowStop: RowStop,
  depContributors?: readonly Attribution[],
): RowStop {
  if (dep.stop?.id && dep.stop.name) {
    return {
      id: dep.stop.id,
      name: dep.stop.name,
      receipt: validatedFieldReceipt(dep, "stop", depContributors),
      stated: true,
    };
  }
  return linkedRowStop;
}

/**
 * Name the stop each merged row leaves from, and mark rows whose stop is not
 * the place's main one when the board's stops have different names.
 *
 * Spellings of one name ("Köln Hbf", "Köln Hauptbahnhof") count as one stop.
 * The main stop is the one the place was opened for, such as a journey's stop,
 * else the one named like the place (see {@link mainStopKey}). A
 * row listed at the main stop by any source stays there, because a stop's
 * board can include a whole station's departures. Otherwise a stop the source
 * names as the departure's own wins over the stop it was asked about, then
 * the most specifically named one.
 */
function nameRowStops(
  rows: MergedDeparture[],
  folded: Map<MergedDeparture, FoldedDeparture[]>,
  placeName: string,
  openedFor?: string,
): void {
  const keyCache = new Map<string, string>();
  const specificityCache = new Map<string, number>();
  const keyOf = (name: string): string => {
    let key = keyCache.get(name);
    if (key === undefined) {
      key = stopNameKey(name);
      keyCache.set(name, key);
    }
    return key;
  };
  const specificityOf = (key: string): number => {
    let spec = specificityCache.get(key);
    if (spec === undefined) {
      spec = stopNameSpecificity(key);
      specificityCache.set(key, spec);
    }
    return spec;
  };

  const rowsByKey = new Map<string, number>();
  const seenKeys = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const parts = folded.get(row);
    if (!parts || parts.length === 0) continue;
    if (parts.length === 1) {
      const first = parts[0];
      if (first) {
        const k = keyOf(first.stop.name);
        rowsByKey.set(k, (rowsByKey.get(k) ?? 0) + 1);
      }
      continue;
    }
    seenKeys.clear();
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!part) continue;
      const k = keyOf(part.stop.name);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        rowsByKey.set(k, (rowsByKey.get(k) ?? 0) + 1);
      }
    }
  }

  const main = rowsByKey.size > 1 ? mainStopKey(placeName, rowsByKey, openedFor) : undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const parts = folded.get(row);
    if (!parts || parts.length === 0) continue;
    let chosenStop: RowStop | undefined;
    let chosenKey = "";
    let chosenScore = -1;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!part) continue;
      const stop = part.stop;
      const key = keyOf(stop.name);
      const score = (key === main ? 10_000 : 0) + (stop.stated ? 1_000 : 0) + specificityOf(key);
      if (!chosenStop || score > chosenScore) {
        chosenStop = stop;
        chosenKey = key;
        chosenScore = score;
      }
    }
    if (!chosenStop) continue;
    retainFieldReceipt(row, "stop", chosenStop.receipt);
    row.stop = { id: chosenStop.id, name: chosenStop.name };
    row.contributors = unionReceipts(row.contributors, chosenStop.receipt);
    if (main !== undefined && chosenKey !== main) {
      retainFieldReceipt(row, "atOtherStop", chosenStop.receipt);
      row.atOtherStop = true;
    }
  }
}

/** A source's departure folded into a merged row. */
interface FoldedDeparture {
  stop: RowStop;
  /** The linked stop's provider. */
  provider: string;
  /** Whom the row credits for it: the feed, then the provider. */
  providers: string[];
  tripId: string;
  scheduledMs: number;
  line: string;
  normLine: string;
  lineKind: string | undefined;
  trainNum: string | undefined;
  headsign: string;
  /** The planned platform, else the current one. */
  platform?: string;
  trackVal: string | undefined;
  /** The departure as its source listed it. */
  departure: Departure;
}

/** Per-timetable memoized string normalisers and comparison helpers. */
interface TimetableComparators {
  normShort: (name: string) => string;
  lineKind: (normLine: string) => string | undefined;
  normHeadsign: (headsign: string) => string;
  headsignPlace: (headsign: string) => Set<string>;
  headsignsCompatible: (a: string | undefined, b: string | undefined) => boolean;
  headsignsNested: (a: string, b: string) => boolean;
  lineNamesCompatible: (a: string | undefined, b: string | undefined) => boolean;
}

function createTimetableComparators(): TimetableComparators {
  const shortCache = new Map<string, string>();
  const kindCache = new Map<string, string | undefined>();
  const headsignCache = new Map<string, string>();
  const tokensCache = new Map<string, Set<string>>();
  const placeCache = new Map<string, Set<string>>();

  const normShort = (name: string): string => {
    let norm = shortCache.get(name);
    if (norm === undefined) {
      norm = normalizeShortName(name);
      shortCache.set(name, norm);
    }
    return norm;
  };

  const lineKind = (normLine: string): string | undefined => {
    if (kindCache.has(normLine)) return kindCache.get(normLine);
    const kind = LINE_KIND_RE.exec(normLine)?.[1];
    kindCache.set(normLine, kind);
    return kind;
  };

  const normHeadsign = (headsign: string): string => {
    let norm = headsignCache.get(headsign);
    if (norm === undefined) {
      norm = normalizeHeadsign(headsign);
      headsignCache.set(headsign, norm);
    }
    return norm;
  };

  const tokensOf = (norm: string): Set<string> => {
    let tokens = tokensCache.get(norm);
    if (tokens === undefined) {
      tokens = new Set(norm.split(" "));
      tokensCache.set(norm, tokens);
    }
    return tokens;
  };

  const headsignPlaceCached = (headsign: string): Set<string> => {
    let words = placeCache.get(headsign);
    if (words === undefined) {
      words = headsignPlace(headsign);
      placeCache.set(headsign, words);
    }
    return words;
  };

  const headsignsCompatible = (a: string | undefined, b: string | undefined): boolean => {
    if (!a || !b) return true;
    const na = normHeadsign(a);
    const nb = normHeadsign(b);
    if (!na || !nb || na === nb) return true;
    const ta = tokensOf(na);
    const tb = tokensOf(nb);
    const [fewer, more] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
    let allIn = true;
    for (const token of fewer) {
      if (!more.has(token)) {
        allIn = false;
        break;
      }
    }
    if (allIn) return true;
    return diceSimilarity(na, nb) >= HEADSIGN_SIMILARITY_MIN;
  };

  const headsignsNested = (a: string, b: string): boolean => {
    const pa = headsignPlaceCached(a);
    const pb = headsignPlaceCached(b);
    const [fewer, more] = pa.size <= pb.size ? [pa, pb] : [pb, pa];
    if (fewer.size === 0) return false;
    for (const word of fewer) {
      if (!more.has(word)) return false;
    }
    return true;
  };

  const lineNamesCompatible = (a: string | undefined, b: string | undefined): boolean => {
    const na = normShort(a ?? "");
    const nb = normShort(b ?? "");
    if (!na || !nb || na === nb) return true;
    const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na];
    return LETTERS_ONLY_RE.test(shorter) && longer.startsWith(shorter) && HAS_DIGIT_RE.test(longer);
  };

  return {
    normShort,
    lineKind,
    normHeadsign,
    headsignPlace: headsignPlaceCached,
    headsignsCompatible,
    headsignsNested,
    lineNamesCompatible,
  };
}

/**
 * Whether a source's departure repeats one it already listed: the same
 * scheduled time, line and direction, and the same platform where both state
 * one. Two trains of a line can't leave in the same direction at the same
 * minute, so this holds whatever trip ids the source gave each copy.
 */
function repeats(
  part: FoldedDeparture,
  dep: Departure,
  depNormLine: string,
  cmp: TimetableComparators,
): boolean {
  const platform = dep.scheduledPlatform ?? dep.platform;
  return (
    part.departure.scheduledAt === dep.scheduledAt &&
    part.normLine === depNormLine &&
    cmp.headsignsCompatible(part.headsign, dep.headsign) &&
    (!part.platform || !platform || part.platform === platform)
  );
}

/**
 * The value `stated` by the most sources, counting each source once. A tie goes to
 * the value more sources state by `tieBreak`, then to the first source's.
 */
function mostStated(
  parts: readonly FoldedDeparture[],
  stated: (departure: Departure) => string | undefined,
  tieBreak?: (value: string) => number,
): { value: string; departure: Departure } | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1) {
    const first = parts[0];
    if (!first) return undefined;
    const value = stated(first.departure);
    return value ? { value, departure: first.departure } : undefined;
  }
  const sources = new Map<string, Set<string>>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const value = stated(part.departure);
    if (!value) continue;
    let stating = sources.get(value);
    if (!stating) {
      stating = new Set<string>();
      sources.set(value, stating);
    }
    stating.add(part.provider);
  }
  let bestValue: string | undefined;
  let bestDeparture: Departure | undefined;
  let bestCount = -1;
  let bestTie = -1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const value = stated(part.departure);
    if (!value) continue;
    const count = sources.get(value)?.size ?? 0;
    const tie = tieBreak ? tieBreak(value) : 0;
    if (bestValue === undefined || count > bestCount || (count === bestCount && tie > bestTie)) {
      bestValue = value;
      bestDeparture = part.departure;
      bestCount = count;
      bestTie = tie;
    }
  }
  return bestValue !== undefined && bestDeparture
    ? { value: bestValue, departure: bestDeparture }
    : undefined;
}

/**
 * Set the platform a merged row shows. Sources number platforms differently:
 * at Köln Messe/Deutz, Transitous passes on DELFI's internal numbers ("85")
 * while the HAFAS sources give the track riders see ("2"), and for some trains
 * Transitous pairs DELFI's planned number with the real current track.
 *
 * The planned platform is the one the most sources plan. A source's platform
 * change counts when it moves the departure off both its own plan and that
 * one, because a source that only knows the plan can't report it. Otherwise
 * the current platform is the one the most sources give. A tie keeps the
 * first source's.
 */
function choosePlatform(row: MergedDeparture, parts: readonly FoldedDeparture[]): void {
  const stated: FoldedDeparture[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part?.departure.platform) stated.push(part);
  }
  if (stated.length === 0) return;
  let currentByValue: Map<string, Set<string>> | undefined;
  const statingCurrent = (value: string) => {
    if (!currentByValue) {
      currentByValue = new Map();
      for (let i = 0; i < stated.length; i++) {
        const part = stated[i];
        const plat = part?.departure.platform;
        if (!part || !plat) continue;
        let providers = currentByValue.get(plat);
        if (!providers) {
          providers = new Set();
          currentByValue.set(plat, providers);
        }
        providers.add(part.provider);
      }
    }
    return currentByValue.get(value)?.size ?? 0;
  };
  const plan = mostStated(stated, (d) => d.scheduledPlatform ?? d.platform, statingCurrent);
  const changed: FoldedDeparture[] = [];
  for (let i = 0; i < stated.length; i++) {
    const part = stated[i];
    if (!part) continue;
    const d = part.departure;
    if (
      platformChanged(d.scheduledPlatform, d.platform) &&
      platformChanged(plan?.value, d.platform)
    ) {
      changed.push(part);
    }
  }
  const current = mostStated(changed.length > 0 ? changed : stated, (d) => d.platform);
  if (!current) return;
  // Without a change, keep a scheduled platform only where a source states it.
  let scheduled: { value: string; departure: Departure } | undefined;
  if (changed.length > 0) {
    scheduled = plan;
  } else {
    for (let i = 0; i < stated.length; i++) {
      const departure = stated[i]?.departure;
      if (departure && departure.scheduledPlatform === current.value) {
        scheduled = { value: current.value, departure };
        break;
      }
    }
  }
  if (row.platform !== current.value) {
    retainFieldReceipt(row, "platform", validatedFieldReceipt(current.departure, "platform"));
    row.platform = current.value;
    row.contributors = unionReceipts(row.contributors, current.departure.contributors);
  }
  if (row.scheduledPlatform === scheduled?.value) return;
  if (scheduled) {
    retainFieldReceipt(
      row,
      "scheduledPlatform",
      validatedFieldReceipt(scheduled.departure, "scheduledPlatform"),
    );
    row.scheduledPlatform = scheduled.value;
    row.contributors = unionReceipts(row.contributors, scheduled.departure.contributors);
  } else {
    retainFieldReceipt(row, "scheduledPlatform", []);
    delete row.scheduledPlatform;
  }
}

type Parts = readonly FoldedDeparture[];

/** A regional line, whose digits are no train number: "RE 200". */
const REGIONAL_LINE_RE = /^(?:re|rb|r|s)\s?\d{3}$/i;

/** The number a train runs under: "2204" for "IC 2204". */
function trainNumberOfDeparture(departure: Departure, line: string): string | undefined {
  const name = departure.serviceInfo?.trainNumber ?? line.trim();
  return REGIONAL_LINE_RE.test(name) ? undefined : /\d{3,}$/.exec(name)?.[0];
}

/** The track a train leaves from, without the platform's sections: "8" for "8 D-G". */
function trackOfPlatform(platform: string | undefined): string | undefined {
  return platform && (/^\d+/.exec(platform)?.[0] ?? platform);
}

function sameNumber(part: FoldedDeparture, other: FoldedDeparture): boolean {
  return part.trainNum !== undefined && part.trainNum === other.trainNum;
}

function sameTrack(part: FoldedDeparture, other: FoldedDeparture): boolean {
  return part.trackVal !== undefined && part.trackVal === other.trackVal;
}

function sameDestination(
  part: FoldedDeparture,
  other: FoldedDeparture,
  cmp: TimetableComparators,
): boolean {
  return (
    !!part.headsign &&
    !!other.headsign &&
    (cmp.headsignsNested(part.headsign, other.headsign) ||
      cmp.headsignsCompatible(part.headsign, other.headsign))
  );
}

function areTwoLinesFast(part: FoldedDeparture, other: FoldedDeparture): boolean {
  return (
    part.normLine !== other.normLine &&
    part.lineKind !== undefined &&
    part.lineKind === other.lineKind
  );
}

/**
 * Whether two rows can be one train under two names: they leave at the same time,
 * are not two lines of one kind ("S1", "S2"), and no source lists both as trains
 * of their own. Sources number a long-distance train differently ("ICE 901",
 * "ICE 3760") and call a regional one by its line or by its number ("REX1",
 * "REX 22319"); one that combines several feeds can list a train under both.
 */
function canBeOneTrain(a: Parts, b: Parts, cmp: TimetableComparators): boolean {
  for (let i = 0; i < a.length; i++) {
    const part = a[i];
    if (!part) continue;
    for (let j = 0; j < b.length; j++) {
      const other = b[j];
      if (!other) continue;
      if (!(Math.abs(part.scheduledMs - other.scheduledMs) <= MAX_TIMETABLE_DRIFT_MS)) {
        return false;
      }
      if (
        part.provider === other.provider &&
        !(sameNumber(part, other) && sameDestination(part, other, cmp))
      ) {
        return false;
      }
      if (areTwoLinesFast(part, other)) return false;
    }
  }
  return true;
}

/**
 * One train number. The destinations can differ: some sources end a train at the
 * border ("ICE 148" to Hengelo rather than Amsterdam).
 */
function haveOneNumber(a: Parts, b: Parts): boolean {
  for (let i = 0; i < a.length; i++) {
    const part = a[i];
    if (!part || part.trainNum === undefined) continue;
    for (let j = 0; j < b.length; j++) {
      const other = b[j];
      if (other && part.trainNum === other.trainNum) return true;
    }
  }
  return false;
}

/** One track and destination. A cancelled train stays beside the one that replaces it. */
function leaveOneTrack(a: Parts, b: Parts, cmp: TimetableComparators): boolean {
  for (let i = 0; i < a.length; i++) {
    const part = a[i];
    if (!part || part.trackVal === undefined || !part.headsign) continue;
    for (let j = 0; j < b.length; j++) {
      const other = b[j];
      if (other && sameTrack(part, other) && sameDestination(part, other, cmp)) return true;
    }
  }
  return false;
}

function sourceCount(parts: Parts): number {
  if (parts.length <= 1) return parts.length;
  if (parts.length === 2) {
    return parts[0]?.provider === parts[1]?.provider ? 1 : 2;
  }
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part) seen.add(part.provider);
  }
  return seen.size;
}

/**
 * Set the destination a merged row shows. The row keeps its own unless no other
 * source's has the same words, as for "MG Hbf /Europaplatz", "Lüd., Bahnhof" and
 * a "Hauptbahnhof" without its town. Then it is the one the most sources state of
 * those that another source confirms.
 */
function chooseHeadsign(row: MergedDeparture, parts: Parts, cmp: TimetableComparators): void {
  if (parts.length <= 1) return;
  const confirmed: FoldedDeparture[] = [];
  let rowConfirmed = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    let isConfirmed = false;
    for (let j = 0; j < parts.length; j++) {
      const other = parts[j];
      if (
        other &&
        other.provider !== part.provider &&
        cmp.headsignsNested(part.headsign, other.headsign)
      ) {
        isConfirmed = true;
        break;
      }
    }
    if (isConfirmed) {
      if (part.headsign === row.headsign) rowConfirmed = true;
      confirmed.push(part);
    }
  }
  if (rowConfirmed) return;
  let candidates: Parts;
  if (confirmed.length > 0 || cmp.headsignPlace(row.headsign).size > 0) {
    candidates = confirmed;
  } else {
    const named: FoldedDeparture[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part && cmp.headsignPlace(part.headsign).size > 0) named.push(part);
    }
    candidates = named;
  }
  const chosen = mostStated(candidates, (departure) => departure.headsign);
  if (!chosen) return;
  retainFieldReceipt(row, "headsign", validatedFieldReceipt(chosen.departure, "headsign"));
  row.headsign = chosen.value;
  row.contributors = unionReceipts(row.contributors, chosen.departure.contributors);
}

/**
 * Show a row's line without a vehicle word ("Tra 5", "Tram 5") when a source
 * writes it that way ("5"). The row's icon already tells the vehicle.
 */
function chooseLineName(row: MergedDeparture, parts: Parts, cmp: TimetableComparators): void {
  if (parts.length <= 1) return;
  const line = cmp.normShort(row.route.shortName);
  const isBare = (name: string) => name.replace(/\s+/g, "").toLowerCase() === line;
  if (isBare(row.route.shortName)) return;
  let bare: Departure | undefined;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part && isBare(part.line)) {
      bare = part.departure;
      break;
    }
  }
  if (!bare) return;
  retainFieldReceipt(row, "route.shortName", validatedFieldReceipt(bare, "route.shortName"));
  row.route = { ...row.route, shortName: bare.route.shortName };
  row.contributors = unionReceipts(row.contributors, bare.contributors);
}

/** Extended Departure with optional feedTag (set by some providers like MOTIS). */
interface DepartureWithFeed extends Departure {
  feedTag?: string;
}

const LINK_RADIUS_M = 1000; // 1 km
/** Where stops are looked up around the place, for sources whose search misses its name. */
const NEARBY_RADIUS_M = 500;
/** How close a stop named for a street is to its station: others lie further along the street. */
const STREET_RADIUS_M = 200;
/** How far apart stops of one name share a board at a source with `stationBoards`. */
const STATION_BOARD_RADIUS_M = 300;
const isBesideStop = (a: TransitStop, b: TransitStop) =>
  haversineMeters(a.lat, a.lng, b.lat, b.lng) <= STATION_BOARD_RADIUS_M;
/** How far stops named after a place as their town tell that it is one, as "Brühl Mitte" does. */
const TOWN_EVIDENCE_RADIUS_M = 2000;
const MIN_TOWN_STOPS = 3;

const TTL = {
  placeStops: TTL_POLICY.PLACE_LINK,
  placeRoutes: TTL_POLICY.SHORT_LIVED,
  placeAlerts: TTL_POLICY.REALTIME_WARM,
  placeFacilities: TTL_POLICY.STATIC_ARCHIVE,
  // Long enough that boards polling every 30 seconds don't repeat the whole
  // stop search, short enough that a recovered provider is picked up soon.
  partialDiscovery: TTL_POLICY.REALTIME_WARM,
};

/**
 * Whether some of a place's per-stop lookups failed. When all of them failed it
 * rejects instead, so an outage is neither shown nor cached as "nothing here".
 */
function partialLookups(results: PromiseSettledResult<unknown>[], what: string): boolean {
  const failed = results.filter((result) => result.status === "rejected").length;
  if (failed > 0 && failed === results.length) {
    throw new Error(`Transit ${what} sources unavailable`);
  }
  return failed > 0;
}

function withPartial(freshness: Freshness, partial: boolean): Freshness {
  return partial ? { ...freshness, isPartial: true } : freshness;
}

/** A result built on a partial discovery is retried soon instead of living for its full lifetime. */
function cacheTtl(freshness: Freshness, completeTtl: number): number {
  return freshness.isPartial ? Math.min(completeTtl, TTL.partialDiscovery) : completeTtl;
}

/**
 * Resolve a route's raw provider ids (e.g. "ms", "db", "dyn:at/oebb") to
 * human-readable names from each provider's static attribution, mirroring the
 * prefix matching the orchestrator uses elsewhere. Provider ids and attribution
 * sourceIds are separate namespaces, so the UI can't derive these itself. Falls
 * back to the raw id when a provider declares no attribution.
 */
function resolveProviderNames(providers: TransitProvider[], ids: string[]): string[] {
  const names: string[] = [];
  for (const id of ids) {
    const match = providers.find(
      (p) => p.id === id || id === p.prefix.replace(/:$/, "") || id.startsWith(p.prefix),
    );
    const name = match?.attribution[0]?.name ?? id;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** A place whose transit stops a board links, as the client knows it. */
export interface PlaceQuery {
  lat: number;
  lng: number;
  /** The name shown to the user, which may be a translation. */
  name: string;
  /** The client's id for the place. */
  placeId?: string;
  /** The place's OSM object ("node/123"); its local name links the stops. */
  osmRef?: string;
  /**
   * The transit stop the place was opened for, such as a journey's stop: its
   * name also links stops, and its departures count as the main stop's.
   */
  stopName?: string;
}

export interface PlaceTransit {
  getLinkedStops(place: PlaceQuery): Promise<MobilityResult<TransitStop[]>>;
  getMergedRoutes(place: PlaceQuery): Promise<MobilityResult<MergedRoute[]>>;
  getMergedDepartures(
    place: PlaceQuery,
    minutes: number,
  ): Promise<MobilityResult<MergedDeparture[]>>;
  getMergedArrivals(place: PlaceQuery, minutes: number): Promise<MobilityResult<MergedDeparture[]>>;
  getMergedAlerts(place: PlaceQuery): Promise<MobilityResult<ServiceAlert[]>>;
  getMergedFacilities(place: PlaceQuery): Promise<MobilityResult<Facility[]>>;
}

export interface PlaceTransitOptions {
  /**
   * The local names of an OSM object ("node/123"), its `name` tag first: they
   * are how transit sources name a station. Translated names such as "Munich
   * Central Station" don't find "München Hbf".
   */
  lookupLocalNames?: (osmRef: string) => Promise<string[]>;
}

/** The names that link a place's stops, and the identity of its cached links. */
interface PlaceLink {
  lat: number;
  lng: number;
  /** Search names: the local name (else the shown one) and the opened stop's. */
  names: string[];
  /** Other local names, which link the stops found but aren't searched for. */
  aliases: string[];
  /** The name the place's main stop is named like. */
  placeName: string;
  openedFor?: string;
  cacheId: string;
}

/** Build a deterministic cache key from prefix + data. */
function hashKey(prefix: string, data: unknown): string {
  // Simple but deterministic key: no crypto needed for cache keys
  const json = JSON.stringify(data);
  let hash = 0;
  for (let i = 0; i < json.length; i++) {
    const ch = json.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return `${prefix}:${(hash >>> 0).toString(36)}`;
}

/** Words saying a stop is a station's own, as in "Köln Dom/Hbf" or "Köln Bf Deutz/Messe". */
const STATION_WORDS = new Set(["hauptbahnhof", "bahnhof", "bhf"]);
/** A station named for its side of town: "Ostbahnhof" is "München Ost". */
const SIDE_STATION = /^(nord|ost|sud|west)bahnhof$/;
/** Spellings of station words the search's synonyms don't cover. */
const STATION_SPELLINGS: Readonly<Record<string, string>> = {
  hauptbf: "hauptbahnhof",
  hb: "hauptbahnhof",
};
/** Line or pole codes after a stop's name: "Piola M2", "Centrum 03", "Centrum A13". */
const STOP_CODES = /(?:\s+\p{L}?\d{1,2})+\s*$/u;
/** A Danish station: "Nørreport St.", "Nørreport St. (Metro)". */
const DANISH_STATION = /\sSt\.(?=\s*(?:$|[(,]))/u;
/** The most words a town written apart by a comma has, as in "Marienplatz, München". */
const MAX_TOWN_WORDS = 2;

interface LinkName {
  /** Distinct words in order, street abbreviations written out. */
  words: string[];
  /** The words without a town leading the name ("Köln Neumarkt"), when no comma sets one apart. */
  withoutLeadingTown: string[][];
  /** Whether that first word is a street or square, as in "Bowery/Grand St" and "Pl Sants". */
  startsWithStreet: boolean;
  /** The words without a town a comma sets apart, first or last ("Marienplatz, München"). */
  withoutCommaTown: string[][];
  /** Whether the name calls the stop a station. */
  station: boolean;
}

function linkWords(text: string): { words: string[]; station: boolean } {
  const spelt = stopNameWords(text).map((word) => STATION_SPELLINGS[word] ?? word);
  const words = withoutStationWords(spelt).map(
    (word) => SIDE_STATION.exec(word)?.[1] ?? word.replace(/ß/g, "ss").replace(/str$/, "strasse"),
  );
  return {
    words: [...new Set(words)],
    station: spelt.some((word) => STATION_WORDS.has(word) || SIDE_STATION.test(word)),
  };
}

/** Whether a name starts with a square or a street corner rather than a town. */
function startsWithStreet(name: string, words: string[]): boolean {
  if (isStreetWord(words[0])) return true;
  const [corner = "", ...rest] = name.split(/[/&]/);
  if (rest.length === 0) return false;
  const { words: street } = linkWords(corner);
  return street.length < 2 || isStreetWord(street.at(-1));
}

function linkName(name: string): LinkName {
  const { words, station } = linkWords(name);
  const parts = name.split(",");
  const withoutCommaTown: string[][] = [];
  const firstPart = parts[0];
  const lastPart = parts.at(-1);
  if (parts.length > 1 && firstPart !== undefined && lastPart !== undefined) {
    for (const [town, rest] of [
      [firstPart, parts.slice(1)],
      [lastPart, parts.slice(0, -1)],
    ] as const) {
      if (linkWords(town).words.length <= MAX_TOWN_WORDS) {
        withoutCommaTown.push(linkWords(rest.join(",")).words);
      }
    }
  }
  const nonEmpty = (list: string[][]) => list.filter((w) => w.length > 0);
  return {
    words,
    withoutLeadingTown: nonEmpty(parts.length > 1 ? [] : [words.slice(1)]),
    startsWithStreet: startsWithStreet(name, words),
    withoutCommaTown: nonEmpty(withoutCommaTown),
    station,
  };
}

const sameWords = (a: string[], b: string[]) =>
  a.length > 0 && a.length === b.length && a.every((word) => b.includes(word));

/**
 * Whether a stop's name names the place: the same words, in any order, where
 * one of the two may leave out its town ("Köln Neumarkt" and "Neumarkt",
 * "Messe/Deutz" and "Köln Messe/Deutz", "Marienplatz, München" and
 * "Marienplatz"); or a name calling the stop a station that has all of the
 * place's words but its town ("Köln Dom/Hbf" and "Dom/Hbf" for "Köln
 * Hauptbahnhof"). Sharing a district alone doesn't link: "Köln Deutz
 * Suevenstr." is not "Köln Messe/Deutz".
 *
 * When the place is itself named like a town, a comma doesn't tell a stop's
 * town: in "Brühl, Giesler Galerie" or "Rathaus, Garmisch-Partenkirchen"
 * either part could be it.
 *
 * A stop named for a street corner or square ("Bowery/Grand St", "Pl Sants")
 * is the place's only right beside it: others lie further along the street.
 */
function namesPlace(
  stop: LinkName,
  place: LinkName,
  placeIsTown: boolean,
  meters: number,
): boolean {
  const stopWithoutTown = [
    ...(stop.startsWithStreet && meters > STREET_RADIUS_M ? [] : stop.withoutLeadingTown),
    ...(placeIsTown ? [] : stop.withoutCommaTown),
  ];
  const placeWithoutTown = [...place.withoutLeadingTown, ...place.withoutCommaTown];
  if (sameWords(stop.words, place.words)) return true;
  if (stopWithoutTown.some((words) => sameWords(words, place.words))) return true;
  if (placeWithoutTown.some((words) => sameWords(stop.words, words))) return true;
  if (!stop.station) return false;
  return [place.words, ...placeWithoutTown].some(
    (words) => words.length > 0 && words.every((word) => stop.words.includes(word)),
  );
}

/**
 * Whether nearby stops are named after the place as their town: at least
 * {@link MIN_TOWN_STOPS} different ones begin with its name, as "Brühl Mitte",
 * "Brühl Nord" and "Brühl Am Stern" do. A comma part is read on its own, so
 * "Marienplatz, München" doesn't make Marienplatz a town.
 */
function namedLikeTown(place: LinkName, nearbyNames: string[]): boolean {
  const n = place.words.length;
  if (n === 0) return false;
  const after = new Set<string>();
  for (const name of nearbyNames) {
    for (const part of name.split(",")) {
      const { words } = linkWords(part);
      if (words.length > n && place.words.every((word, i) => words[i] === word)) {
        after.add(words.slice(n).join(" "));
      }
    }
  }
  return after.size >= MIN_TOWN_STOPS;
}

/** Whether a place is named for a street, along which other stations can share its name. */
function isStreetName(name: LinkName): boolean {
  return isStreetWord(name.words.at(-1));
}

/** Whether a position belongs to a street's station: it is beside one of the station's stops. */
function isBeside(at: { lat: number; lng: number }, stops: TransitStop[]): boolean {
  return stops.some((s) => haversineMeters(s.lat, s.lng, at.lat, at.lng) <= STREET_RADIUS_M);
}

/** A name's canonical form, so "Köln Hbf" and "Köln Hauptbahnhof" are one. */
function canonicalLinkName(name: string): string {
  return expandSearchQuery(name).toLowerCase().replace(/\s+/g, "-");
}

/**
 * Cache identity of a place's links: the place, and the names that linked its
 * stops, so a board found by one name never stands in for another name's. The
 * aliases stay apart from the names, which are also searched for.
 */
function placeCacheId(
  lat: number,
  lng: number,
  names: string[],
  aliases: string[],
  placeId?: string,
): string {
  const place = placeId ?? `${lat.toFixed(5)}_${lng.toFixed(5)}`;
  return [place, ...names.map(canonicalLinkName), "", ...aliases.map(canonicalLinkName)].join("|");
}

const OSM_REF = /^(node|way|relation)\/[1-9]\d*$/;

/**
 * The stops a place's name links: within 1 km and naming the place (see
 * {@link namesPlace}). A place named for a street links only the station
 * nearest to it: four of New York's avenues have a "23 St", 270 m apart.
 */
function linkByName(
  candidates: TransitStop[],
  lat: number,
  lng: number,
  name: string,
): TransitStop[] {
  const place = linkName(name);
  const near = candidates.flatMap((stop) => {
    const meters = haversineMeters(lat, lng, stop.lat, stop.lng);
    return meters <= TOWN_EVIDENCE_RADIUS_M ? [{ stop, meters }] : [];
  });
  const placeIsTown = namedLikeTown(
    place,
    near.map((n) => n.stop.name),
  );
  const linked = near.filter(({ stop, meters }) => {
    if (meters > LINK_RADIUS_M) return false;
    const names = (stopName: string) => namesPlace(linkName(stopName), place, placeIsTown, meters);
    if (names(stop.name)) return true;
    return (
      meters <= NEARBY_RADIUS_M &&
      (names(stop.name.replace(STOP_CODES, "")) ||
        names(stop.name.replace(DANISH_STATION, " Station")))
    );
  });
  if (!isStreetName(place)) return linked.map((n) => n.stop);
  const station: TransitStop[] = [];
  for (const { stop } of linked.sort((a, b) => a.meters - b.meters)) {
    if (station.length === 0 || isBeside(stop, station)) station.push(stop);
  }
  return station;
}

interface CachedStopsEnvelope {
  stops: TransitStop[];
  attributions: Attribution[];
  freshness: Freshness;
}

// Linked stops

export function createPlaceTransit(
  ctx: IntegrationContext,
  orchestrator: TransitOrchestrator,
  options: PlaceTransitOptions = {},
): PlaceTransit {
  const cache = ctx.cache;

  /** The OSM object's local names, cached like the links; none when the lookup fails. */
  async function localNamesOf(osmRef: string | undefined): Promise<string[]> {
    const lookup = options.lookupLocalNames;
    if (!lookup || !osmRef || !OSM_REF.test(osmRef)) return [];
    try {
      const found = await cache.withCache<{ names: string[] }>(
        hashKey("transit:osm-local-names", { osmRef }),
        TTL.placeStops,
        async () => ({ names: await lookup(osmRef) }),
      );
      return found.names;
    } catch {
      return [];
    }
  }

  async function linkFor(place: PlaceQuery): Promise<PlaceLink> {
    const [placeName = place.name, ...otherNames] = await localNamesOf(place.osmRef);
    const known = new Set<string>();
    const unseen = (name: string | undefined): name is string => {
      const canonical = name ? canonicalLinkName(name) : "";
      if (!canonical || known.has(canonical)) return false;
      known.add(canonical);
      return true;
    };
    const names = [placeName, place.stopName].filter(unseen);
    const aliases = otherNames.filter(unseen);
    return {
      lat: place.lat,
      lng: place.lng,
      names,
      aliases,
      placeName,
      openedFor: place.stopName,
      cacheId: placeCacheId(place.lat, place.lng, names, aliases, place.placeId),
    };
  }

  /**
   * Find all transit stops that belong to a given OSM place.
   * Returns ALL stops its names link (see {@link linkByName}) (NOT deduplicated)
   * so that multiple providers' entries for the same physical station are all kept
   * (their routes/departures will be merged separately).
   *
   * Only a complete discovery is cached for the full link lifetime. A partial one
   * (some lookup failed) is kept briefly under its own key, and a discovery that
   * links nothing while no source answered a lookup rejects, so an outage never
   * becomes a cached "this place has no stops".
   */
  async function getLinkedStops(place: PlaceQuery): Promise<MobilityResult<TransitStop[]>> {
    return linkedStops(await linkFor(place));
  }

  async function linkedStops(link: PlaceLink): Promise<MobilityResult<TransitStop[]>> {
    const id = link.cacheId;
    const key = hashKey("transit:place-stops", { id });
    const partialKey = hashKey("transit:place-stops-partial", { id });
    // All four station-panel requests share this discovery, including cold misses.
    const envelope = await cache.withCache<CachedStopsEnvelope>(
      key,
      TTL.placeStops,
      async () => {
        // The short-lived entry is best effort, like the shared cache's own reads and writes.
        const recent = await cache.get<CachedStopsEnvelope>(partialKey).catch(() => null);
        if (recent) return recent;
        const writer = await captureCacheWriter(cache);
        const discovered = await discoverLinkedStops(link);
        if (discovered.freshness.isPartial) {
          await writer.set(partialKey, discovered, TTL.partialDiscovery).catch(() => {});
        }
        return discovered;
      },
      undefined,
      (value) => !value.freshness.isPartial,
    );
    return {
      data: envelope.stops,
      attributions: envelope.attributions,
      freshness: envelope.freshness,
    };
  }

  async function discoverLinkedStops({
    lat,
    lng,
    names,
    aliases,
  }: PlaceLink): Promise<CachedStopsEnvelope> {
    // Scope dynamic providers to a ~1 degree buffer around the place (approx 100 km) so that
    // providers from distant regions don't contribute stops that share stop-database
    // IDs but would then return their own regional routes via getRoutesForStop.
    const buf = 1.0;
    const placeBbox: BBox = [lng - buf, lat - buf, lng + buf, lat + buf];
    // Search with all synonym variants (e.g. "Hbf" + "Hauptbahnhof") so that
    // providers indexing either form are found. A search still misses a stop its
    // source spells otherwise ("York St", "Zürich HB"), and some sources have no
    // search, so also take the stops around the place, then deduplicate by id.
    const variants = [...new Set(names.flatMap((name) => getQueryVariants(name)))];
    const settled = await Promise.allSettled([
      ...variants.map((v) =>
        orchestrator.searchByNameRaw(v, 30, placeBbox, undefined, { lat, lng }),
      ),
      orchestrator.getStopsNearbyRaw({ lat, lng }, NEARBY_RADIUS_M),
    ]);
    const lookups = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    const merged = mergeFreshness(...lookups.map((r) => r.freshness));
    const freshness: Freshness = failed ? { ...merged, isPartial: true } : merged;
    const seen = new Set<string>();
    const raw = lookups
      .flatMap((r) => captureTransitContributors(r.data, r.attributions))
      .filter((s) => {
        if (seen.has(s.id)) return false;
        seen.add(s.id);
        return true;
      });
    // Each name links the stops it would link alone, e.g. the station's local
    // name and the name of the stop the place was opened for.
    const kept = new Set([...names, ...aliases].flatMap((name) => linkByName(raw, lat, lng, name)));
    const linked = raw.filter((stop) => kept.has(stop));
    if (failed && linked.length === 0) throw failed.reason;
    return { stops: linked, attributions: contributorsForRecords(linked), freshness };
  }

  // Route merging

  /**
   * Fetch routes for all linked stops and merge across providers.
   *
   * Deduplication key: (mode, shortName)
   * - Same route from DB + iRail -> providers: ["db", "irail"], keep entry with color data
   * - Same route from 3 DB bus platforms -> providers: ["db"] (one entry)
   */
  async function getMergedRoutes(place: PlaceQuery): Promise<MobilityResult<MergedRoute[]>> {
    const link = await linkFor(place);
    const cacheId = link.cacheId;
    const key = hashKey("transit:place-routes", { id: cacheId });
    interface CachedRoutes {
      routes: MergedRoute[];
      attributions: Attribution[];
      freshness: Freshness;
    }
    const cached = await cache.get<CachedRoutes>(key);
    if (cached) {
      return {
        data: cached.routes,
        attributions: cached.attributions,
        freshness: cached.freshness,
      };
    }

    const writer = await captureCacheWriter(cache);
    const stopsRes = await linkedStops(link);
    const stops = stopsRes.data;
    if (stops.length === 0) {
      const envelope: CachedRoutes = {
        routes: [],
        attributions: [],
        freshness: stopsRes.freshness,
      };
      await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeRoutes));
      return { data: [], attributions: [], freshness: stopsRes.freshness };
    }

    // Fetch routes for all stops in parallel
    const askedStops = lineStops(stops);
    const routeResults = await Promise.allSettled(
      askedStops.map((s) => orchestrator.getRoutesForStop(s.id, DERIVED_IDS)),
    );
    const partialRoutes = partialLookups(routeResults, "route");

    // Map: "(mode):(shortName)" -> best MergedRoute candidate
    const byKey = new Map<string, MergedRoute>();
    // Attribute only providers that actually returned routes: NOT the stop-search
    // fan-out, which queries every provider (and the dynamic registry's whole
    // operator catalog) regardless of whether they contribute displayed lines.
    const allFresh: Freshness[] = [stopsRes.freshness];

    for (const [i, stop] of askedStops.entries()) {
      const result = routeResults[i];
      if (result?.status !== "fulfilled") continue;
      const providerName = stop.provider;
      allFresh.push(result.value.freshness);

      for (const route of captureTransitContributors(
        result.value.data,
        result.value.attributions,
      )) {
        const shortName = stationLineName(route.shortName, route.mode);
        if (!shortName) continue;
        const k = `${route.mode}:${normalizeShortName(shortName)}`;
        const existing = byKey.get(k);

        if (!existing) {
          // First time seeing this route
          byKey.set(k, {
            ...route,
            shortName,
            providers: [providerName],
            hintStopId: stop.id,
          } as MergedRoute);
        } else {
          let contributed = false;
          // Already seen: merge providers
          if (!existing.providers.includes(providerName)) {
            retainFieldReceipt(existing, "providers", route.contributors ?? [], true);
            existing.providers.push(providerName);
            contributed = true;
          }
          if (!existing.hintStopId) {
            retainFieldReceipt(existing, "hintStopId", route.contributors ?? []);
            existing.hintStopId = stop.id;
            contributed = true;
          }
          // Prefer entry with color data
          if (!existing.color && route.color) {
            retainFieldReceipt(existing, "color", contributorsForField(route, "color"));
            retainFieldReceipt(existing, "textColor", contributorsForField(route, "textColor"));
            existing.color = route.color;
            contributed = true;
            existing.textColor = route.textColor;
          }
          if (contributed)
            existing.contributors = snapshotContributors(
              existing.contributors ?? [],
              route.contributors ?? [],
            );
        }
      }
    }

    const merged = Array.from(byKey.values());
    // Sort by mode then shortName for stable display order
    merged.sort((a, b) => {
      if (a.mode !== b.mode) return a.mode.localeCompare(b.mode);
      return a.shortName.localeCompare(b.shortName, "en", { numeric: true });
    });

    // Resolve provider ids to human-readable names for the line-badge tooltip.
    const providerDefs = orchestrator.collectProviders();
    for (const route of merged) {
      route.providerNames = resolveProviderNames(providerDefs, route.providers);
    }

    const attributions = contributorsForRecords(merged);
    const freshness = withPartial(mergeFreshness(...allFresh), partialRoutes);
    const envelope: CachedRoutes = { routes: merged, attributions, freshness };
    await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeRoutes));
    return { data: merged, attributions, freshness };
  }

  // Timetable merging (shared by departures & arrivals)

  /**
   * Asks the stops of the sources that have a board for theirs. A source whose
   * boards cover the station (see `TransitCapabilities.stationBoards`) is asked
   * at one stop first, then only at those that board leaves out: a large
   * station has dozens of stops, and every one of them would answer the same.
   */
  async function stopBoards(
    stops: TransitStop[],
    board: "getDepartures" | "getArrivals",
    ask: (stopId: string) => Promise<MobilityResult<Departure[]>>,
  ): Promise<StopBoard[]> {
    const providers = orchestrator.collectProviders();
    const providerOf = (stop: TransitStop) => providers.find((p) => stop.id.startsWith(p.prefix));
    const withBoard = stops.filter((stop) => providerOf(stop)?.[board]);
    // Without any such source, asking anyway reports that there is no board.
    const asked = withBoard.length > 0 ? withBoard : stops;
    const boards = new Map<TransitStop, StopBoard["result"]>();
    const askEach = async (each: TransitStop[]) => {
      const results = await Promise.allSettled(each.map((stop) => ask(stop.id)));
      for (const [i, result] of results.entries()) boards.set(each[i] as TransitStop, result);
    };
    await Promise.all(
      [...Map.groupBy(asked, (stop) => stop.provider).values()].map(async (own) => {
        const [first, ...rest] = own;
        if (!first || !providerOf(first)?.capabilities.stationBoards) return askEach(own);
        await askEach([first]);
        const answer = boards.get(first);
        const departures = answer?.status === "fulfilled" ? answer.value.data : [];
        const named = new Set(departures.map((departure) => departure.stop?.id));
        // An empty board can be that of a stop nothing leaves from, and speaks for no other.
        const covered = departures.length
          ? [first, ...rest.filter((stop) => named.has(stop.id))]
          : [];
        const others: TransitStop[] = [];
        for (const stop of rest) {
          const isAnswered =
            covered.includes(stop) ||
            (isBesideStop(first, stop) && covered.some(({ name }) => name === stop.name)) ||
            others.some((other) => other.name === stop.name && isBesideStop(other, stop));
          if (!isAnswered) others.push(stop);
        }
        await askEach(others);
      }),
    );
    // In the order of the stops: the first source to list a departure describes it.
    return stops.flatMap((stop) => {
      const result = boards.get(stop);
      return result ? [{ stop, result }] : [];
    });
  }

  /**
   * The stops to ask for the lines or alerts of a station: those of sources that
   * have a board or alerts, and only one of the stops that share a station's (see
   * `TransitCapabilities.stationBoards`).
   */
  function boardStops(
    stops: TransitStop[],
    lookup: "getDepartures" | "getAlertsForStop",
  ): TransitStop[] {
    const providers = orchestrator.collectProviders();
    const asked: TransitStop[] = [];
    for (const stop of stops) {
      const provider = providers.find((p) => stop.id.startsWith(p.prefix));
      if (!provider?.[lookup]) continue;
      const isAnswered =
        provider.capabilities.stationBoards &&
        asked.some(
          (other) =>
            other.provider === stop.provider &&
            other.name === stop.name &&
            isBesideStop(other, stop),
        );
      if (!isAnswered) asked.push(stop);
    }
    // Without any such source, asking anyway reports that there is none.
    return asked.length > 0 ? asked : stops;
  }

  /** The stops to ask for lines, which a source without a line lookup reads off its boards. */
  function lineStops(stops: TransitStop[]): TransitStop[] {
    const lookups = orchestrator.collectProviders().filter((p) => p.getRoutesForStop);
    const hasLookup = (stop: TransitStop) => lookups.some((p) => stop.id.startsWith(p.prefix));
    const boards = boardStops(
      stops.filter((stop) => !hasLookup(stop)),
      "getDepartures",
    );
    return stops.filter((stop) => hasLookup(stop) || boards.includes(stop));
  }

  /**
   * Merge departures/arrivals from all linked stops, folding each provider's
   * copy of one departure into a single row.
   *
   * Candidate rows are found by keys in the departure's 2-minute bucket and the
   * neighbouring one:
   *   line:     normalizedShortName + bucket
   *   headsign: normalizedHeadsign + bucket (+ platform when known)
   * A key only proposes candidates. All scheduled times in a row must be
   * within 90 seconds of each other, and a bus only merges with a bus. Rows
   * from one source merge only for the same trip or a repeated listing. A line
   * match also needs the same train number or a compatible headsign so the two
   * directions stay apart, and a headsign match needs a compatible line. Of
   * several candidates, the one closest in time wins, so a frequent line keeps
   * one row per departure. Rows that are one train under two names are folded
   * afterwards (see {@link canBeOneTrain}).
   *
   * Each row names the stop it leaves from, and is marked when that is not the
   * place's main stop (see {@link nameRowStops}), the platform most likely
   * right (see {@link choosePlatform}), and a destination that riders can
   * recognise (see {@link chooseHeadsign}).
   *
   * Not cached: caller refetches every 30s for real-time data.
   */
  function buildMergedTimetable(
    boards: StopBoard[],
    placeName: string,
    openedFor?: string,
  ): MobilityResult<MergedDeparture[]> {
    if (boards.length === 0) return emptyResult<MergedDeparture[]>([], { hasRealtimeData: true });

    // A transport failure must not replace a cached timetable with a successful empty result.
    const partial = partialLookups(
      boards.map(({ result }) => result),
      "timetable",
    );
    const cmp = createTimetableComparators();
    let rows: MergedDeparture[] = [];
    const byKey = new Map<string, MergedDeparture[]>();
    // The stop, linked-stop provider and trip id of every departure folded into a row.
    const folded = new Map<MergedDeparture, FoldedDeparture[]>();
    const rowMsMap = new Map<MergedDeparture, number>();
    const allFresh: Freshness[] = [];

    function register(row: MergedDeparture, keys: string[]): void {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === undefined) continue;
        const list = byKey.get(key);
        if (!list) byKey.set(key, [row]);
        else if (!list.includes(row)) list.push(row);
      }
    }

    function isSameDeparture(
      row: MergedDeparture,
      dep: DepartureWithFeed,
      scheduledMs: number,
      stopProvider: string,
      matchedBy: "line" | "headsign",
      depNormLine: string,
    ): boolean {
      const parts = folded.get(row) ?? [];
      // A replacement bus takes the line, time and destination of the cancelled
      // train it stands in for, and has to stay on the board beside it.
      if ((row.route.mode === "bus") !== (dep.route.mode === "bus")) return false;
      // Checking just the row's earliest time would let successively earlier
      // reports pull two distinct trips into one row.
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part && Math.abs(part.scheduledMs - scheduledMs) > MAX_TIMETABLE_DRIFT_MS) {
          return false;
        }
      }
      // The same trip seen at two linked stops, e.g. a station and its platform.
      if (dep.tripId) {
        for (let i = 0; i < parts.length; i++) {
          if (parts[i]?.tripId === dep.tripId) return true;
        }
      }
      let hasSameSource = false;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part && part.provider === stopProvider) {
          hasSameSource = true;
          // Another row of the same source is another departure, such as the
          // next train of a frequent line, unless it repeats one: some sources
          // list a train twice under two trip ids (RMV's "RE1" and "RE 1 (RR").
          if (repeats(part, dep, depNormLine, cmp)) return true;
        }
      }
      if (hasSameSource) return false;
      if (matchedBy === "headsign")
        return cmp.lineNamesCompatible(row.route.shortName, dep.route.shortName);
      // One train can have its destination in two languages: "Kortrijk" and "Courtrai".
      const trainNumber = dep.serviceInfo?.trainNumber;
      return (
        (trainNumber !== undefined && trainNumber === row.serviceInfo?.trainNumber) ||
        cmp.headsignsCompatible(row.headsign, dep.headsign)
      );
    }

    function mergeInto(
      existing: MergedDeparture,
      dep: DepartureWithFeed,
      providerNames: string[],
      depMs: number,
    ): void {
      let contributed = false;
      const depContributors =
        dep.contributors && validatedReceipts.has(dep.contributors)
          ? dep.contributors
          : snapshotOnce(dep.contributors);
      const depField = (field: string) => validatedFieldReceipt(dep, field, depContributors);
      for (const p of providerNames) {
        if (!existing.providers.includes(p)) {
          retainFieldReceipt(existing, "providers", depContributors, true);
          existing.providers.push(p);
          contributed = true;
        }
      }
      if (dep.tripId) {
        if (!existing.tripId) {
          retainFieldReceipt(existing, "tripId", depField("tripId"));
          existing.tripId = dep.tripId;
          contributed = true;
        }
        // Collect all non-empty tripIds for fallback lookups
        if (!existing.tripIds) existing.tripIds = existing.tripId ? [existing.tripId] : [];
        if (!existing.tripIds.includes(dep.tripId)) {
          retainFieldReceipt(existing, "tripIds", depField("tripId"), true);
          existing.tripIds.push(dep.tripId);
          contributed = true;
        }
      }
      const existingMs = rowMsMap.get(existing) ?? Date.parse(existing.scheduledAt);
      if (depMs < existingMs) {
        retainFieldReceipt(existing, "scheduledAt", depField("scheduledAt"));
        existing.scheduledAt = dep.scheduledAt;
        rowMsMap.set(existing, depMs);
        contributed = true;
      }
      if (!existing.expectedAt && dep.expectedAt) {
        retainFieldReceipt(existing, "expectedAt", depField("expectedAt"));
        retainFieldReceipt(existing, "delaySeconds", depField("delaySeconds"));
        existing.expectedAt = dep.expectedAt;
        contributed = true;
        existing.delaySeconds = dep.delaySeconds;
      }
      if (dep.canceled && !existing.canceled) {
        retainFieldReceipt(existing, "canceled", depField("canceled"));
        existing.canceled = true;
        contributed = true;
      }
      if (dep.remarks?.length) {
        const existingTexts = new Set((existing.remarks ?? []).map((r) => r.text));
        for (const r of dep.remarks) {
          if (!existingTexts.has(r.text)) {
            existing.remarks = existing.remarks ?? [];
            retainFieldReceipt(existing, "remarks", r.contributors ?? depField("remarks"), true);
            existing.remarks.push(r);
            contributed = true;
            existingTexts.add(r.text);
          }
        }
      }
      if (contributed)
        existing.contributors = unionReceipts(existing.contributors, depContributors);
    }

    /**
     * Fold rail rows that are one train into the row of more sources, each into the
     * one closest in time. Expects and keeps the rows in order of time.
     */
    function foldTrains(mode: "number" | "track"): void {
      interface KeptEntry {
        row: MergedDeparture;
        parts: FoldedDeparture[];
        ms: number;
        sources: number;
        hasCanceled: boolean;
        hasTrainNum: boolean;
        hasTrackAndHeadsign: boolean;
      }
      const kept: KeptEntry[] = [];
      let from = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row) continue;
        const parts = folded.get(row) ?? [];
        const ms = rowMsMap.get(row) ?? Date.parse(row.scheduledAt);
        let hasCanceled = false;
        let hasTrainNum = false;
        let hasTrackAndHeadsign = false;
        for (let p = 0; p < parts.length; p++) {
          const part = parts[p];
          if (!part) continue;
          if (part.departure.canceled) hasCanceled = true;
          if (part.trainNum !== undefined) hasTrainNum = true;
          if (part.trackVal !== undefined && part.headsign) hasTrackAndHeadsign = true;
        }
        const next: KeptEntry = {
          row,
          parts,
          ms,
          sources: sourceCount(parts),
          hasCanceled,
          hasTrainNum,
          hasTrackAndHeadsign,
        };
        while ((kept[from]?.ms ?? next.ms) < next.ms - MAX_TIMETABLE_DRIFT_MS) from++;
        let match: KeptEntry | undefined;
        if (row.route.mode === "rail") {
          if (mode === "number") {
            if (next.hasTrainNum) {
              for (let j = kept.length - 1; j >= from; j--) {
                const other = kept[j];
                if (
                  other &&
                  other.row.route.mode === "rail" &&
                  other.hasTrainNum &&
                  haveOneNumber(other.parts, next.parts) &&
                  canBeOneTrain(other.parts, next.parts, cmp)
                ) {
                  match = other;
                  break;
                }
              }
            }
          } else if (!next.hasCanceled && next.hasTrackAndHeadsign) {
            for (let j = kept.length - 1; j >= from; j--) {
              const other = kept[j];
              if (
                other &&
                other.row.route.mode === "rail" &&
                !other.hasCanceled &&
                other.hasTrackAndHeadsign &&
                leaveOneTrack(other.parts, next.parts, cmp) &&
                canBeOneTrain(other.parts, next.parts, cmp)
              ) {
                match = other;
                break;
              }
            }
          }
        }
        if (!match) {
          kept.push(next);
          continue;
        }
        const [into, joins] = next.sources > match.sources ? [next, match] : [match, next];
        for (let p = 0; p < joins.parts.length; p++) {
          const part = joins.parts[p];
          if (part) mergeInto(into.row, part.departure, part.providers, part.scheduledMs);
        }
        const mergedParts = [...into.parts, ...joins.parts];
        match.row = into.row;
        match.parts = mergedParts;
        match.sources = sourceCount(mergedParts);
        match.hasCanceled = into.hasCanceled || joins.hasCanceled;
        match.hasTrainNum = into.hasTrainNum || joins.hasTrainNum;
        match.hasTrackAndHeadsign = into.hasTrackAndHeadsign || joins.hasTrackAndHeadsign;
        folded.set(match.row, mergedParts);
      }
      rows = kept.map((entry) => entry.row);
    }

    for (const { stop, result } of boards) {
      if (result.status !== "fulfilled") continue;
      const stopProvider = stop.provider;
      allFresh.push(result.value.freshness);
      const linkedRowStop: RowStop = {
        id: stop.id,
        name: stop.name,
        receipt: validatedFieldReceipt(stop, "name"),
        stated: false,
      };

      for (const dep of captureTransitContributors(
        result.value.data,
        result.value.attributions,
      ) as DepartureWithFeed[]) {
        if (dep.contributors) validatedReceipts.add(dep.contributors);
        // Include both feed-level tag (e.g. "de_DELFI") and instance provider (e.g. "mo")
        const feedProviders: string[] = [];
        if (dep.feedTag) feedProviders.push(dep.feedTag);
        if (stopProvider && stopProvider !== dep.feedTag) feedProviders.push(stopProvider);
        const providerName = feedProviders[0] ?? stopProvider;

        const scheduled = Date.parse(dep.scheduledAt);
        // Index and query both 2-minute buckets. Only one of two nearby times may pick
        // the other's bucket as its neighbour.
        let bucket0: string;
        let bucket1: string;
        if (Number.isFinite(scheduled)) {
          const lower = Math.floor(scheduled / TIMETABLE_BUCKET_MS) * TIMETABLE_BUCKET_MS;
          const neighbor =
            scheduled < lower + TIMETABLE_BUCKET_HALF_MS
              ? lower - TIMETABLE_BUCKET_MS
              : lower + TIMETABLE_BUCKET_MS;
          bucket0 = String(lower);
          bucket1 = String(neighbor);
        } else {
          const raw = `raw:${dep.scheduledAt}`;
          bucket0 = raw;
          bucket1 = raw;
        }
        const normShort = cmp.normShort(dep.route.shortName);
        const normHeadsign = dep.headsign ? cmp.normHeadsign(dep.headsign) : null;
        // Line keys, then headsign keys ("trip:"-prefixed) for each bucket, preserving tie order.
        const keys: string[] = [];
        const pushBucketKeys = (bucket: string) => {
          keys.push(`${normShort}:${bucket}`);
          if (normHeadsign) {
            if (dep.platform) {
              keys.push(`trip:${normHeadsign}:${bucket}:${dep.platform}`);
            }
            keys.push(`trip:${normHeadsign}:${bucket}`);
          }
        };
        pushBucketKeys(bucket0);
        pushBucketKeys(bucket1);

        let existing: MergedDeparture | undefined;
        let distance = Number.POSITIVE_INFINITY;
        for (let k = 0; k < keys.length; k++) {
          const key = keys[k];
          if (key === undefined) continue;
          const candidates = byKey.get(key);
          if (!candidates) continue;
          const matchedBy = key.startsWith("trip:") ? "headsign" : "line";
          for (let c = 0; c < candidates.length; c++) {
            const row = candidates[c];
            if (!row) continue;
            const gap = Math.abs((rowMsMap.get(row) ?? Number.NaN) - scheduled);
            if (
              gap < distance &&
              isSameDeparture(row, dep, scheduled, stopProvider, matchedBy, normShort)
            ) {
              existing = row;
              distance = gap;
            }
          }
        }

        const platform = dep.scheduledPlatform ?? dep.platform;
        const part: FoldedDeparture = {
          stop: departureStop(dep, linkedRowStop, dep.contributors),
          provider: stopProvider,
          providers: feedProviders.length ? feedProviders : [providerName],
          tripId: dep.tripId ?? "",
          scheduledMs: scheduled,
          line: dep.route.shortName,
          normLine: normShort,
          lineKind: cmp.lineKind(normShort),
          trainNum: trainNumberOfDeparture(dep, dep.route.shortName),
          headsign: dep.headsign,
          platform,
          trackVal: trackOfPlatform(platform),
          departure: dep,
        };
        if (!existing) {
          const entry: MergedDeparture = {
            ...dep,
            stopPosition: undefined, // the row can name another source's stop
            providers: [...part.providers],
            tripIds: dep.tripId ? [dep.tripId] : [],
          };
          rows.push(entry);
          folded.set(entry, [part]);
          rowMsMap.set(entry, scheduled);
          register(entry, keys);
        } else {
          register(existing, keys);
          folded.get(existing)?.push(part);
          mergeInto(existing, dep, part.providers, scheduled);
        }
      }
    }

    rows.sort((a, b) => (rowMsMap.get(a) ?? Number.NaN) - (rowMsMap.get(b) ?? Number.NaN));
    foldTrains("number");
    foldTrains("track");
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const parts = folded.get(row) ?? [];
      choosePlatform(row, parts);
      chooseHeadsign(row, parts, cmp);
      chooseLineName(row, parts, cmp);
    }
    nameRowStops(rows, folded, placeName, openedFor);
    return {
      data: rows,
      attributions: collectRowAttributions(rows),
      freshness: withPartial(mergeFreshness(...allFresh), partial),
    };
  }

  async function mergedBoard(
    place: PlaceQuery,
    minutes: number,
    board: "getDepartures" | "getArrivals",
  ): Promise<MobilityResult<MergedDeparture[]>> {
    const link = await linkFor(place);
    const stopsRes = await linkedStops(link);
    const byStreet = link.names.some((name) => isStreetName(linkName(name)));
    // A station's board can bring back the street's other stations, which weren't linked.
    const isOwn = ({ stopPosition }: Departure) =>
      !byStreet || !stopPosition || isBeside(stopPosition, stopsRes.data);
    const boards = await stopBoards(stopsRes.data, board, async (id) => {
      const answer =
        board === "getDepartures"
          ? await orchestrator.getDepartures(id, minutes, undefined, DERIVED_IDS)
          : await orchestrator.getArrivals(id, minutes, DERIVED_IDS);
      return { ...answer, data: answer.data.filter(isOwn) };
    });
    const merged = buildMergedTimetable(boards, link.placeName, link.openedFor);
    return {
      data: merged.data,
      // Attribute only the timetable results, not the stop-search fan-out.
      attributions: merged.attributions,
      freshness: mergeFreshness(stopsRes.freshness, merged.freshness),
    };
  }

  const getMergedDepartures = (place: PlaceQuery, minutes: number) =>
    mergedBoard(place, minutes, "getDepartures");
  const getMergedArrivals = (place: PlaceQuery, minutes: number) =>
    mergedBoard(place, minutes, "getArrivals");

  // Alert merging

  /**
   * Fetch alerts for all linked stops and deduplicate by alert id.
   * Cached 60 seconds.
   */
  async function getMergedAlerts(place: PlaceQuery): Promise<MobilityResult<ServiceAlert[]>> {
    const link = await linkFor(place);
    interface CachedAlerts {
      alerts: ServiceAlert[];
      attributions: Attribution[];
      freshness: Freshness;
    }
    const cacheId = link.cacheId;
    const key = hashKey("transit:place-alerts", { id: cacheId });
    const cached = await cache.get<CachedAlerts>(key);
    if (cached) {
      return {
        data: cached.alerts,
        attributions: cached.attributions,
        freshness: cached.freshness,
      };
    }

    const writer = await captureCacheWriter(cache);
    const stopsRes = await linkedStops(link);
    const stops = stopsRes.data;
    if (stops.length === 0) {
      const envelope: CachedAlerts = {
        alerts: [],
        attributions: [],
        freshness: stopsRes.freshness,
      };
      await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeAlerts));
      return { data: [], attributions: [], freshness: stopsRes.freshness };
    }

    const alertResults = await Promise.allSettled(
      boardStops(stops, "getAlertsForStop").map((s) =>
        orchestrator.getStopAlerts(s.id, DERIVED_IDS),
      ),
    );
    const partialAlerts = partialLookups(alertResults, "alert");
    const byId = new Map<string, ServiceAlert>();
    // Attribute only providers that returned alerts, not the stop-search fan-out.
    const allFresh: Freshness[] = [stopsRes.freshness];

    for (const result of alertResults) {
      if (result.status !== "fulfilled") continue;
      allFresh.push(result.value.freshness);
      for (const alert of captureTransitContributors(
        result.value.data,
        result.value.attributions,
      )) {
        const existing = byId.get(alert.id);
        if (!existing) {
          byId.set(alert.id, alert);
        } else {
          // A retained provider identity is a contribution; identical duplicates are not.
          let added = false;
          for (const p of alert.providers) {
            if (!existing.providers.includes(p)) {
              existing.providers.push(p);
              added = true;
            }
          }
          if (added)
            existing.contributors = snapshotContributors(
              existing.contributors ?? [],
              alert.contributors ?? [],
            );
        }
      }
    }

    const merged = Array.from(byId.values());
    const attributions = contributorsForRecords(merged);
    const freshness = withPartial(mergeFreshness(...allFresh), partialAlerts);
    const envelope: CachedAlerts = { alerts: merged, attributions, freshness };
    await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeAlerts));
    return { data: merged, attributions, freshness };
  }

  // Facility merging

  /**
   * Fetch facilities for all linked stops and deduplicate by facility id.
   * Cached 24 hours.
   */
  async function getMergedFacilities(place: PlaceQuery): Promise<MobilityResult<Facility[]>> {
    const link = await linkFor(place);
    interface CachedFacilities {
      facilities: Facility[];
      attributions: Attribution[];
      freshness: Freshness;
    }
    const cacheId = link.cacheId;
    const key = hashKey("transit:place-facilities", { id: cacheId });
    const cached = await cache.get<CachedFacilities>(key);
    if (cached) {
      return {
        data: cached.facilities,
        attributions: cached.attributions,
        freshness: cached.freshness,
      };
    }

    const writer = await captureCacheWriter(cache);
    const stopsRes = await linkedStops(link);
    const stops = stopsRes.data;
    if (stops.length === 0) {
      const envelope: CachedFacilities = {
        facilities: [],
        attributions: [],
        freshness: stopsRes.freshness,
      };
      await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeFacilities));
      return { data: [], attributions: [], freshness: stopsRes.freshness };
    }

    const facResults = await Promise.allSettled(
      stops.map((s) => orchestrator.getFacilities(s.id, DERIVED_IDS)),
    );
    const partialFacilities = partialLookups(facResults, "facility");
    const byId = new Map<string, Facility>();
    // Attribute only providers that returned facilities, not the stop-search fan-out.
    const allFresh: Freshness[] = [stopsRes.freshness];

    for (const result of facResults) {
      if (result.status !== "fulfilled") continue;
      allFresh.push(result.value.freshness);
      for (const fac of captureTransitContributors(result.value.data, result.value.attributions)) {
        if (!byId.has(fac.id)) byId.set(fac.id, fac);
      }
    }

    const merged = Array.from(byId.values());
    const attributions = contributorsForRecords(merged);
    const freshness = withPartial(mergeFreshness(...allFresh), partialFacilities);
    const envelope: CachedFacilities = { facilities: merged, attributions, freshness };
    await writer.set(key, envelope, cacheTtl(envelope.freshness, TTL.placeFacilities));
    return { data: merged, attributions, freshness };
  }

  return {
    getLinkedStops,
    getMergedRoutes,
    getMergedDepartures,
    getMergedArrivals,
    getMergedAlerts,
    getMergedFacilities,
  };
}
