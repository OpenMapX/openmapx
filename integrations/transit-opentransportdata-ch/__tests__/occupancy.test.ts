import type { OccupancyLevel, TransitServiceInfo } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import {
  mapSwissOccupancy,
  normalizeText,
  SWISS_TIMEZONE,
  type SwissProviderRuntime,
  stripProviderPrefix,
  uniqueStrings,
} from "../common.js";
import {
  resolveSwissStopIdentity,
  type SwissOccupancyForecastDataset,
  type SwissOccupancyForecastSection,
  type SwissOccupancyForecastTrain,
  type SwissStopDatasets,
} from "../datasets.js";
import { extractSwissTrainNumber } from "../formation.js";
import { resolveSwissOccupancyForecast } from "../occupancy.js";

const ORACLE_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: SWISS_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function createEmptyStopDatasets(): SwissStopDatasets {
  return {
    contactPointsByServicePoint: new Map(),
    didokToServicePointSloid: new Map([
      ["8503000", "ch:1:sloid:3000"],
      ["8507000", "ch:1:sloid:7000"],
    ]),
    parkingLotsByServicePoint: new Map(),
    platformAccessibilityBySloid: new Map(),
    referencePointsByServicePoint: new Map(),
    relationsByServicePoint: new Map(),
    servicePoints: [],
    servicePointsBySloid: new Map(),
    stopPointAccessibilityByServicePoint: new Map(),
    toiletsByServicePoint: new Map(),
    trafficPointsByParentSloid: new Map(),
    trafficPointsByServicePoint: new Map(),
    trafficPointsBySloid: new Map(),
  };
}

function naiveResolveSwissOccupancyForecast(
  dataset: SwissOccupancyForecastDataset,
  stopDatasets: SwissStopDatasets,
  serviceInfo: TransitServiceInfo,
  options: { scheduledAt?: string; stopId?: string; stopName?: string } = {},
) {
  if (!serviceInfo.operatorOrganisationNumber || !serviceInfo.operatingDayRef) return null;
  if (!dataset.trains?.length) return null;

  const trainKeys = new Set<string>();
  for (const candidate of uniqueStrings([
    serviceInfo.trainNumber,
    ...(serviceInfo.formation ?? []).map((ref) => ref.trainNumber),
  ])) {
    const normalized = normalizeText(candidate);
    if (normalized) trainKeys.add(normalized);
    const extracted = extractSwissTrainNumber(candidate);
    if (extracted) trainKeys.add(extracted);
  }
  const journeyRef = normalizeText(serviceInfo.journeyRef);
  const lineRef = normalizeText(serviceInfo.lineRef);
  if (trainKeys.size === 0 && !journeyRef && !lineRef) return null;

  const forecastKeys = (train: SwissOccupancyForecastTrain) => {
    const keys = new Set<string>();
    const normalized = normalizeText(train.trainNumber);
    if (normalized) keys.add(normalized);
    const extracted = extractSwissTrainNumber(train.trainNumber);
    if (extracted) keys.add(extracted);
    return keys;
  };

  const trains = dataset.trains.filter((train) => {
    if ([...forecastKeys(train)].some((key) => trainKeys.has(key))) return true;
    if (journeyRef && normalizeText(train.journeyRef) === journeyRef) return true;
    if (lineRef && normalizeText(train.lineRef) === lineRef) return true;
    return false;
  });
  if (!trains.length) return null;

  const stopRefs = new Set<string>(
    options.stopId
      ? (() => {
          const raw = stripProviderPrefix(options.stopId);
          const id = resolveSwissStopIdentity(raw, stopDatasets);
          return uniqueStrings([raw, id.didok, id.servicePointSloid, id.stopPointSloid]);
        })()
      : [],
  );
  const stopName = normalizeText(options.stopName);
  const dateParts = (() => {
    if (!options.scheduledAt) return null;
    const d = new Date(options.scheduledAt);
    if (Number.isNaN(d.getTime())) return null;
    const values = Object.fromEntries(
      ORACLE_DATE_TIME_FORMATTER.formatToParts(d).map((p) => [p.type, p.value]),
    );
    return {
      date: `${values.year}-${values.month}-${values.day}`,
      time: `${values.hour}:${values.minute}:${values.second}`,
    };
  })();
  const parseDay = (value: string) => {
    const [y, m, d] = value.split("-").map((s) => Number.parseInt(s, 10));
    if (y === undefined || m === undefined || d === undefined) return null;
    return Date.UTC(y, m - 1, d) / 86_400_000;
  };
  const dayShift =
    dateParts && serviceInfo.operatingDayRef
      ? (() => {
          const a = parseDay(dateParts.date);
          const b = parseDay(serviceInfo.operatingDayRef);
          return a != null && b != null ? a - b : undefined;
        })()
      : undefined;

  let bestSection: SwissOccupancyForecastSection | null = null;
  let bestTrainScore = -1;
  let bestSectionScore = -1;

  for (const train of trains) {
    let trainScore = 0;
    if ([...forecastKeys(train)].some((key) => trainKeys.has(key))) trainScore += 6;
    if (journeyRef && normalizeText(train.journeyRef) === journeyRef) trainScore += 4;
    if (lineRef && normalizeText(train.lineRef) === lineRef) trainScore += 2;
    const sections = train.sections ?? [];
    if (!sections.length) continue;
    const scored = sections
      .map((section) => {
        let score = 0;
        if (dayShift != null && section.departureDayShift === dayShift) score += 8;
        if (section.departureStationId && stopRefs.has(section.departureStationId)) score += 10;
        if (
          stopName &&
          normalizeText(section.departureStationName).toLowerCase() === stopName.toLowerCase()
        ) {
          score += 4;
        }
        if (dateParts?.time && section.departureTime === dateParts.time) score += 6;
        return { score, section };
      })
      .sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (!best) continue;
    if (
      trainScore > bestTrainScore ||
      (trainScore === bestTrainScore && best.score > bestSectionScore)
    ) {
      bestTrainScore = trainScore;
      bestSectionScore = best.score;
      bestSection = best.section;
    }
  }

  const levels =
    bestSection?.expectedDepartureOccupancies ?? bestSection?.expectedArrivalOccupancies;
  if (!levels?.length) return null;
  const classes: { firstClass?: OccupancyLevel; secondClass?: OccupancyLevel } = {};
  for (const level of levels) {
    const mapped = mapSwissOccupancy(level.occupancyLevel);
    if (!mapped) continue;
    if (normalizeText(level.fareClass).toLowerCase() === "firstclass") classes.firstClass = mapped;
    if (normalizeText(level.fareClass).toLowerCase() === "secondclass")
      classes.secondClass = mapped;
  }
  const occupancy = classes.secondClass ?? classes.firstClass;
  if (!occupancy) return null;
  return {
    occupancy,
    occupancyClasses: classes,
    occupancyRaw:
      levels.find((l) => normalizeText(l.fareClass).toLowerCase() === "secondclass")
        ?.occupancyLevel ||
      levels[0]?.occupancyLevel ||
      occupancy,
    occupancyUpdatedAt: dataset.lastUpdated,
    source: "opentransportdata.swiss/occupancy-forecast",
  };
}

describe("Swiss occupancy forecast indexing parity", () => {
  it("matches linear-scan oracle across randomized train/journey/line matches, ties, empty sections, and missing fields", async () => {
    let seed = 0x5eed1234;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const occupancyLevels = ["low", "medium", "high", "veryHighOccupancy"];
    const stationIds = ["8503000", "8507000", "ch:1:sloid:3000", "8500010", "8505000"];
    const stationNames = ["Zürich HB", "Bern", "Basel SBB", "Luzern", "Genève"];
    const prefixes = ["IC", "IR15", "S", "RE", ""];

    const trains: SwissOccupancyForecastTrain[] = [];
    for (let i = 0; i < 400; i++) {
      const r = nextRand();
      const num = 100 + (r % 120); // intentional collisions to exercise ties
      const prefix = prefixes[r % prefixes.length] ?? "";
      const trainNumber = r % 11 === 0 ? undefined : prefix ? `${prefix} ${num}` : String(num);
      const journeyRef = r % 9 === 0 ? undefined : `ch:1:sjyid:11:${r % 90}`;
      const lineRef = r % 7 === 0 ? undefined : `S${(r % 12) + 1}`;
      const sectionCount = r % 13 === 0 ? 0 : (r % 4) + 1;
      const sections: SwissOccupancyForecastSection[] = [];
      for (let s = 0; s < sectionCount; s++) {
        const sr = nextRand();
        const hasLevels = sr % 10 !== 0;
        sections.push({
          departureDayShift: sr % 3 === 0 ? 1 : 0,
          departureStationId: stationIds[sr % stationIds.length],
          departureStationName: stationNames[sr % stationNames.length],
          departureTime: `${String(6 + (sr % 16)).padStart(2, "0")}:${String((sr % 6) * 10).padStart(2, "0")}:00`,
          ...(hasLevels
            ? {
                expectedDepartureOccupancies: [
                  {
                    fareClass: "firstClass",
                    occupancyLevel: occupancyLevels[sr % occupancyLevels.length],
                  },
                  {
                    fareClass: "secondClass",
                    occupancyLevel: occupancyLevels[(sr >>> 3) % occupancyLevels.length],
                  },
                ],
              }
            : {}),
        });
      }
      trains.push({ trainNumber, journeyRef, lineRef, sections });
    }

    // Add explicit edge-case trains:
    // 1. High-priority train with empty sections followed by lineRef-only match
    trains.push({
      trainNumber: "IC 9901",
      journeyRef: "ch:1:sjyid:11:empty-sections",
      lineRef: "LINE_FALLBACK",
      sections: [],
    });
    trains.push({
      trainNumber: "IC 8888",
      lineRef: "LINE_FALLBACK",
      sections: [
        {
          departureDayShift: 0,
          departureStationId: "8503000",
          departureTime: "08:00:00",
          expectedDepartureOccupancies: [{ fareClass: "secondClass", occupancyLevel: "high" }],
        },
      ],
    });
    // 2. High-priority train with section that has NO occupancy levels + lower-priority lineRef match
    trains.push({
      trainNumber: "IC 9902",
      lineRef: "LINE_NO_OCC",
      sections: [{ departureDayShift: 0, departureStationId: "8503000" }],
    });
    trains.push({
      trainNumber: "IC 7777",
      lineRef: "LINE_NO_OCC",
      sections: [
        {
          departureDayShift: 0,
          departureStationId: "8503000",
          expectedDepartureOccupancies: [{ fareClass: "secondClass", occupancyLevel: "low" }],
        },
      ],
    });

    const dataset: SwissOccupancyForecastDataset = {
      opDate: "2025-05-01",
      operatorRef: "11",
      lastUpdated: "2025-05-01T04:00:00Z",
      trains,
      contributors: [{ sourceId: "opentransportdata-ch-occupancy-forecast", name: "SBB" }],
    };
    const stopDatasets = createEmptyStopDatasets();
    const runtime = {
      datasets: {
        loadSwissOccupancyForecastDataset: async () => dataset,
        loadSwissStopDatasets: async () => stopDatasets,
      },
    } as unknown as SwissProviderRuntime;

    const queries: Array<{
      info: TransitServiceInfo;
      options: { scheduledAt?: string; stopId?: string; stopName?: string };
    }> = [
      // Explicit edge cases
      {
        info: {
          operatorOrganisationNumber: "11",
          operatingDayRef: "2025-05-01",
          trainNumber: "IC 9901",
          lineRef: "LINE_FALLBACK",
        },
        options: { stopId: "otdch:8503000", scheduledAt: "2025-05-01T08:00:00+02:00" },
      },
      {
        info: {
          operatorOrganisationNumber: "11",
          operatingDayRef: "2025-05-01",
          trainNumber: "IC 9902",
          lineRef: "LINE_NO_OCC",
        },
        options: { stopId: "otdch:8503000" },
      },
      {
        info: {
          operatorOrganisationNumber: "11",
          operatingDayRef: "2025-05-01",
          trainNumber: "NO-MATCH-99999",
          journeyRef: "ch:1:sjyid:11:none",
          lineRef: "S999",
        },
        options: {},
      },
      {
        info: {
          operatorOrganisationNumber: "11",
          operatingDayRef: "2025-05-01",
          formation: [{ trainNumber: "145" }],
        },
        options: { stopId: "otdch:8507000", stopName: "Bern" },
      },
    ];

    // 200 randomized queries
    for (let q = 0; q < 200; q++) {
      const r = nextRand();
      const info: TransitServiceInfo = {
        operatorOrganisationNumber: "11",
        operatingDayRef: "2025-05-01",
        ...(r % 3 !== 0 ? { trainNumber: `IC ${100 + (r % 130)}` } : {}),
        ...(r % 4 === 0 ? { formation: [{ trainNumber: String(100 + ((r >>> 4) % 130)) }] } : {}),
        ...(r % 3 !== 1 ? { journeyRef: `ch:1:sjyid:11:${(r >>> 2) % 100}` } : {}),
        ...(r % 2 === 0 ? { lineRef: `S${((r >>> 5) % 14) + 1}` } : {}),
      };
      queries.push({
        info,
        options: {
          ...(r % 2 === 0 ? { stopId: `otdch:${stationIds[r % stationIds.length]}` } : {}),
          ...(r % 3 === 0 ? { stopName: stationNames[(r >>> 3) % stationNames.length] } : {}),
          scheduledAt: `2025-05-0${(r % 2) + 1}T${String(6 + (r % 16)).padStart(2, "0")}:${String((r % 6) * 10).padStart(2, "0")}:00+02:00`,
        },
      });
    }

    for (const [idx, query] of queries.entries()) {
      const actual = await resolveSwissOccupancyForecast(runtime, query.info, query.options);
      const expected = naiveResolveSwissOccupancyForecast(
        dataset,
        stopDatasets,
        query.info,
        query.options,
      );
      if (expected === null) {
        expect(actual, `query #${idx} expected null`).toBeNull();
      } else {
        expect(actual, `query #${idx} expected non-null`).toMatchObject(expected);
      }
    }
  });

  it("rebuilds the index safely when dataset.trains is mutated", async () => {
    const dataset: SwissOccupancyForecastDataset = {
      opDate: "2025-05-01",
      operatorRef: "11",
      trains: [
        {
          trainNumber: "IC 100",
          sections: [
            {
              departureStationId: "8503000",
              expectedDepartureOccupancies: [{ fareClass: "secondClass", occupancyLevel: "low" }],
            },
          ],
        },
      ],
    };
    const runtime = {
      datasets: {
        loadSwissOccupancyForecastDataset: async () => dataset,
        loadSwissStopDatasets: async () => createEmptyStopDatasets(),
      },
    } as unknown as SwissProviderRuntime;

    expect(
      await resolveSwissOccupancyForecast(runtime, {
        operatorOrganisationNumber: "11",
        operatingDayRef: "2025-05-01",
        trainNumber: "IC 200",
      }),
    ).toBeNull();

    // Mutate dataset.trains in place
    dataset.trains?.push({
      trainNumber: "IC 200",
      sections: [
        {
          departureStationId: "8503000",
          expectedDepartureOccupancies: [{ fareClass: "secondClass", occupancyLevel: "high" }],
        },
      ],
    });

    expect(
      await resolveSwissOccupancyForecast(runtime, {
        operatorOrganisationNumber: "11",
        operatingDayRef: "2025-05-01",
        trainNumber: "IC 200",
      }),
    ).toMatchObject({ occupancy: "high" });
  });
});
