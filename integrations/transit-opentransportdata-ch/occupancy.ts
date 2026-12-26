import type { Attribution } from "@openmapx/mobility-core/attribution";
import { contributorsForRecords, snapshotContributors } from "@openmapx/mobility-core/contributors";
import type {
  Departure,
  OccupancyLevel,
  TransitServiceInfo,
  TripLeg,
  TripPlan,
} from "@openmapx/mobility-core/transit";
import {
  mapSwissOccupancy,
  nestedFieldContributors,
  normalizeText,
  retainedFieldContributors,
  SWISS_TIMEZONE,
  type SwissProviderRuntime,
  stripProviderPrefix,
  uniqueStrings,
} from "./common.js";
import {
  resolveSwissStopIdentity,
  type SwissOccupancyForecastDataset,
  type SwissOccupancyForecastFareClassLevel,
  type SwissOccupancyForecastSection,
  type SwissOccupancyForecastTrain,
  type SwissStopDatasets,
} from "./datasets.js";
import { extractSwissTrainNumber } from "./formation.js";

const SWISS_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: SWISS_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function collectSwissStopRefs(rawRef: string, datasets: SwissStopDatasets): string[] {
  const identity = resolveSwissStopIdentity(rawRef, datasets);
  return uniqueStrings([
    rawRef,
    identity.didok,
    identity.servicePointSloid,
    identity.stopPointSloid,
  ]);
}

function swissDateTimeParts(iso: string | undefined): { date: string; time: string } | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const parts = SWISS_DATE_TIME_FORMATTER.formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (
    !values.year ||
    !values.month ||
    !values.day ||
    !values.hour ||
    !values.minute ||
    !values.second
  ) {
    return null;
  }
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}:${values.second}`,
  };
}

function swissDayShiftFromDate(
  actualDate: string | undefined,
  operatingDayRef: string | undefined,
): number | undefined {
  if (!actualDate || !operatingDayRef) return undefined;
  const parseDay = (value: string) => {
    const [year, month, day] = value.split("-").map((segment) => Number.parseInt(segment, 10));
    if (
      year === undefined ||
      month === undefined ||
      day === undefined ||
      !Number.isFinite(year) ||
      !Number.isFinite(month) ||
      !Number.isFinite(day)
    )
      return null;
    return Date.UTC(year, month - 1, day) / 86_400_000;
  };
  const actual = parseDay(actualDate);
  const scheduled = parseDay(operatingDayRef);
  if (actual == null || scheduled == null) return undefined;
  return actual - scheduled;
}

function mapSwissForecastOccupancyClasses(
  levels: SwissOccupancyForecastFareClassLevel[] | undefined,
): TransitServiceInfo["occupancyClasses"] | undefined {
  if (!levels?.length) return undefined;
  const classes: NonNullable<TransitServiceInfo["occupancyClasses"]> = {};
  for (const level of levels) {
    const mapped = mapSwissOccupancy(level.occupancyLevel);
    if (!mapped) continue;
    if (normalizeText(level.fareClass).toLowerCase() === "firstclass") {
      classes.firstClass = mapped;
      continue;
    }
    if (normalizeText(level.fareClass).toLowerCase() === "secondclass") {
      classes.secondClass = mapped;
    }
  }
  return classes.firstClass || classes.secondClass ? classes : undefined;
}

function pickSwissForecastOccupancy(
  classes: TransitServiceInfo["occupancyClasses"] | undefined,
): OccupancyLevel | undefined {
  if (!classes) return undefined;
  if (classes.secondClass) return classes.secondClass;
  if (classes.firstClass) return classes.firstClass;
  return undefined;
}

function scoreSwissOccupancySection(
  section: SwissOccupancyForecastSection,
  options: {
    dayShift?: number;
    stopRefs: Set<string>;
    stopNameLower?: string;
    time?: string;
  },
): number {
  let score = 0;
  if (options.dayShift != null && section.departureDayShift === options.dayShift) score += 8;
  if (section.departureStationId && options.stopRefs.has(section.departureStationId)) score += 10;
  if (
    options.stopNameLower &&
    normalizeText(section.departureStationName).toLowerCase() === options.stopNameLower
  ) {
    score += 4;
  }
  if (options.time && section.departureTime === options.time) score += 6;
  return score;
}

function swissOccupancyTrainKeys(serviceInfo: TransitServiceInfo): Set<string> {
  const keys = new Set<string>();
  for (const candidate of uniqueStrings([
    serviceInfo.trainNumber,
    ...(serviceInfo.formation ?? []).map((ref) => ref.trainNumber),
  ])) {
    const normalized = normalizeText(candidate);
    if (normalized) keys.add(normalized);
    const extracted = extractSwissTrainNumber(candidate);
    if (extracted) keys.add(extracted);
  }
  return keys;
}

function swissForecastTrainKeyList(train: SwissOccupancyForecastTrain): readonly string[] {
  const normalized = normalizeText(train.trainNumber);
  const extracted = extractSwissTrainNumber(train.trainNumber);
  if (normalized && extracted && extracted !== normalized) return [normalized, extracted];
  if (normalized) return [normalized];
  if (extracted) return [extracted];
  return [];
}

interface IndexedOccupancyTrain {
  readonly train: SwissOccupancyForecastTrain;
  readonly trainKeys: readonly string[];
  readonly journeyRef: string;
  readonly lineRef: string;
}

interface OccupancyTrainIndex {
  readonly trainsRef: SwissOccupancyForecastTrain[];
  readonly length: number;
  readonly firstTrain: SwissOccupancyForecastTrain | undefined;
  readonly lastTrain: SwissOccupancyForecastTrain | undefined;
  readonly entries: IndexedOccupancyTrain[];
  readonly byTrainKey: Map<string, number[]>;
  readonly byJourneyRef: Map<string, number[]>;
  readonly byLineRef: Map<string, number[]>;
}

const occupancyTrainIndexCache = new WeakMap<SwissOccupancyForecastDataset, OccupancyTrainIndex>();

function pushIndexEntry(map: Map<string, number[]>, key: string, idx: number): void {
  const list = map.get(key);
  if (list) list.push(idx);
  else map.set(key, [idx]);
}

function getOccupancyTrainIndex(
  dataset: SwissOccupancyForecastDataset,
  trains: SwissOccupancyForecastTrain[],
): OccupancyTrainIndex {
  const cached = occupancyTrainIndexCache.get(dataset);
  if (
    cached &&
    cached.trainsRef === trains &&
    cached.length === trains.length &&
    cached.firstTrain === trains[0] &&
    cached.lastTrain === trains[trains.length - 1]
  ) {
    return cached;
  }

  const entries = new Array<IndexedOccupancyTrain>(trains.length);
  const byTrainKey = new Map<string, number[]>();
  const byJourneyRef = new Map<string, number[]>();
  const byLineRef = new Map<string, number[]>();

  for (let idx = 0; idx < trains.length; idx++) {
    const train = trains[idx];
    if (!train) continue;
    const trainKeys = swissForecastTrainKeyList(train);
    const journeyRef = normalizeText(train.journeyRef);
    const lineRef = normalizeText(train.lineRef);
    entries[idx] = { train, trainKeys, journeyRef, lineRef };

    for (const key of trainKeys) {
      pushIndexEntry(byTrainKey, key, idx);
    }
    if (journeyRef) pushIndexEntry(byJourneyRef, journeyRef, idx);
    if (lineRef) pushIndexEntry(byLineRef, lineRef, idx);
  }

  const index: OccupancyTrainIndex = {
    trainsRef: trains,
    length: trains.length,
    firstTrain: trains[0],
    lastTrain: trains[trains.length - 1],
    entries,
    byTrainKey,
    byJourneyRef,
    byLineRef,
  };
  occupancyTrainIndexCache.set(dataset, index);
  return index;
}

function collectSortedCandidateIndices(lists: readonly (readonly number[])[]): readonly number[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0] ?? [];
  const unique = new Set<number>();
  for (const list of lists) {
    for (const idx of list) {
      unique.add(idx);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

function matchesAnyTrainKey(
  trainKeys: readonly string[],
  queryTrainKeys: ReadonlySet<string>,
): boolean {
  for (const key of trainKeys) {
    if (queryTrainKeys.has(key)) return true;
  }
  return false;
}

export async function resolveSwissOccupancyForecast(
  runtime: SwissProviderRuntime,
  serviceInfo: TransitServiceInfo | undefined,
  options: {
    scheduledAt?: string;
    stopId?: string;
    stopName?: string;
  } = {},
): Promise<{
  contributors: readonly Attribution[];
  occupancy: OccupancyLevel;
  occupancyClasses?: TransitServiceInfo["occupancyClasses"];
  occupancyRaw: string;
  occupancyUpdatedAt?: string;
  source: string;
} | null> {
  if (!serviceInfo?.operatorOrganisationNumber || !serviceInfo.operatingDayRef) {
    return null;
  }

  const dataset = await runtime.datasets
    .loadSwissOccupancyForecastDataset(
      serviceInfo.operatingDayRef,
      serviceInfo.operatorOrganisationNumber,
    )
    .catch(() => null);
  if (!dataset?.trains?.length) return null;

  const trainKeys = swissOccupancyTrainKeys(serviceInfo);
  const journeyRef = normalizeText(serviceInfo.journeyRef);
  const lineRef = normalizeText(serviceInfo.lineRef);
  if (trainKeys.size === 0 && !journeyRef && !lineRef) {
    return null;
  }

  const index = getOccupancyTrainIndex(dataset, dataset.trains);

  // Train-key (+6) and journeyRef (+4) matches always outscore lineRef-only (+2)
  // matches whenever any high-priority match has sections.
  const highPriorityLists: Array<readonly number[]> = [];
  for (const key of trainKeys) {
    const list = index.byTrainKey.get(key);
    if (list) highPriorityLists.push(list);
  }
  if (journeyRef) {
    const list = index.byJourneyRef.get(journeyRef);
    if (list) highPriorityLists.push(list);
  }
  const lineRefList = lineRef ? index.byLineRef.get(lineRef) : undefined;
  if (highPriorityLists.length === 0 && !lineRefList?.length) {
    return null;
  }

  const datasets = options.stopId
    ? await runtime.datasets.loadSwissStopDatasets().catch(() => null)
    : null;
  const stopRefs = new Set<string>(
    options.stopId && datasets
      ? collectSwissStopRefs(stripProviderPrefix(options.stopId), datasets)
      : [],
  );
  const stopNameLower = normalizeText(options.stopName).toLowerCase() || undefined;
  const dateTimeParts = swissDateTimeParts(options.scheduledAt);
  const time = dateTimeParts?.time;
  const dayShift = swissDayShiftFromDate(dateTimeParts?.date, serviceInfo.operatingDayRef);
  const sectionOptions = { dayShift, stopNameLower, stopRefs, time };

  const best: {
    section: SwissOccupancyForecastSection | null;
    trainScore: number;
    sectionScore: number;
  } = {
    section: null,
    trainScore: -1,
    sectionScore: -1,
  };

  const evaluateCandidates = (candidateIndices: readonly number[], scoreFixed?: number) => {
    for (const candidateIdx of candidateIndices) {
      const entry = index.entries[candidateIdx];
      if (!entry) continue;
      const sections = entry.train.sections;
      if (!sections?.length) continue;

      let trainScore: number;
      if (scoreFixed !== undefined) {
        trainScore = scoreFixed;
      } else {
        trainScore = 0;
        if (matchesAnyTrainKey(entry.trainKeys, trainKeys)) {
          trainScore += 6;
        }
        if (journeyRef && entry.journeyRef === journeyRef) {
          trainScore += 4;
        }
        if (lineRef && entry.lineRef === lineRef) {
          trainScore += 2;
        }
      }

      if (trainScore < best.trainScore) continue;

      let bestForTrainSection: SwissOccupancyForecastSection | null = null;
      let bestForTrainScore = -1;
      for (const section of sections) {
        const score = scoreSwissOccupancySection(section, sectionOptions);
        if (score > bestForTrainScore) {
          bestForTrainScore = score;
          bestForTrainSection = section;
        }
      }
      if (!bestForTrainSection) continue;
      if (
        trainScore > best.trainScore ||
        (trainScore === best.trainScore && bestForTrainScore > best.sectionScore)
      ) {
        best.trainScore = trainScore;
        best.sectionScore = bestForTrainScore;
        best.section = bestForTrainSection;
      }
    }
  };

  if (highPriorityLists.length > 0) {
    evaluateCandidates(collectSortedCandidateIndices(highPriorityLists));
  }
  if (best.section === null && lineRefList?.length) {
    evaluateCandidates(lineRefList, 2);
  }

  const bestSection = best.section;

  const levels =
    bestSection?.expectedDepartureOccupancies ?? bestSection?.expectedArrivalOccupancies;
  const classes = mapSwissForecastOccupancyClasses(levels);
  const occupancy = pickSwissForecastOccupancy(classes);
  if (!occupancy) return null;

  return {
    contributors: snapshotContributors(dataset.contributors ?? []),
    occupancy,
    occupancyClasses: classes,
    occupancyRaw:
      levels?.find((level) => normalizeText(level.fareClass).toLowerCase() === "secondclass")
        ?.occupancyLevel ||
      levels?.[0]?.occupancyLevel ||
      occupancy,
    occupancyUpdatedAt: dataset.lastUpdated,
    source: "opentransportdata.swiss/occupancy-forecast",
  };
}

export function applySwissOccupancyForecastToServiceInfo(
  serviceInfo: TransitServiceInfo | undefined,
  forecast: {
    contributors: readonly Attribution[];
    occupancy: OccupancyLevel;
    occupancyClasses?: TransitServiceInfo["occupancyClasses"];
    occupancyRaw: string;
    occupancyUpdatedAt?: string;
    source: string;
  } | null,
): TransitServiceInfo | undefined {
  if (!serviceInfo || !forecast) return serviceInfo;
  const candidate = {
    occupancy: forecast.occupancy,
    occupancyClasses: forecast.occupancyClasses,
    occupancyRaw: forecast.occupancyRaw,
    occupancySource: forecast.source,
    occupancyUpdatedAt: forecast.occupancyUpdatedAt,
  };
  const retained = Object.entries(candidate).filter(
    ([field, value]) => value != null && serviceInfo[field as keyof TransitServiceInfo] == null,
  );
  if (!retained.length) return serviceInfo;
  const receipts = snapshotContributors(forecast.contributors);
  return {
    ...serviceInfo,
    ...Object.fromEntries(retained),
    contributors: snapshotContributors(serviceInfo.contributors ?? [], receipts),
    fieldContributors: {
      ...retainedFieldContributors(serviceInfo),
      ...Object.fromEntries(retained.map(([field]) => [field, snapshotContributors(receipts)])),
    },
  };
}

export function applySwissOccupancyForecast<T extends Departure | TripLeg>(
  record: T,
  forecast: NonNullable<Awaited<ReturnType<typeof resolveSwissOccupancyForecast>>>,
): T {
  const serviceInfo = applySwissOccupancyForecastToServiceInfo(record.serviceInfo, forecast);
  const changedOccupancy = record.occupancy == null;
  if (!changedOccupancy && serviceInfo === record.serviceInfo) return record;
  return {
    ...record,
    contributors: snapshotContributors(record.contributors ?? [], forecast.contributors),
    occupancy: record.occupancy ?? forecast.occupancy,
    serviceInfo,
    fieldContributors: {
      ...retainedFieldContributors(record),
      ...(changedOccupancy ? { occupancy: snapshotContributors(forecast.contributors) } : {}),
      ...(serviceInfo && serviceInfo !== record.serviceInfo
        ? nestedFieldContributors(serviceInfo, "serviceInfo")
        : {}),
    },
  };
}

export async function enrichSwissTripPlanOccupancy(
  runtime: SwissProviderRuntime,
  plan: TripPlan | null,
): Promise<TripPlan | null> {
  if (!plan) return null;
  const itineraries = await Promise.all(
    plan.itineraries.map(async (itinerary) => {
      const legs = await Promise.all(
        itinerary.legs.map(async (leg) => {
          if (leg.mode === "walking" || leg.occupancy || !leg.serviceInfo) return leg;
          const forecast = await resolveSwissOccupancyForecast(runtime, leg.serviceInfo, {
            scheduledAt: leg.startTime,
            stopId: leg.from.stopId,
            stopName: leg.from.name,
          });
          if (!forecast) return leg;
          return applySwissOccupancyForecast(leg, forecast);
        }),
      );
      return {
        ...itinerary,
        contributors: snapshotContributors(
          contributorsForRecords(legs),
          itinerary.fare?.contributors ?? [],
        ),
        legs,
      };
    }),
  );
  return {
    ...plan,
    contributors: contributorsForRecords(itineraries),
    itineraries,
  };
}
