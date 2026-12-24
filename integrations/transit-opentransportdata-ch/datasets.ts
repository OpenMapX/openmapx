import { createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { haversineMeters, USER_AGENT } from "@openmapx/core";
import type { CacheClient, HttpClient } from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  type ContributingRecord,
  contributorsForFields,
  type FieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { type CsvRecord, streamCsvRecords } from "@openmapx/mobility-formats";
import { strFromU8, unzipSync } from "fflate";

const MASTER_DATA_URL = "https://data.opentransportdata.swiss/dataset";
/** The columns read from each master data set, whose files have many more. */
const MASTER_DATA_COLUMNS = {
  "service-point": [
    "sloid",
    "number",
    "designationOfficial",
    "designationLong",
    "meansOfTransport",
    "categories",
    "businessOrganisation",
    "businessOrganisationAbbreviationDe",
    "businessOrganisationDescriptionDe",
    "cantonName",
    "isoCountryCode",
    "localityName",
    "municipalityName",
    "stopPointType",
    "uicCountryCode",
    "wgs84East",
    "wgs84North",
  ],
  "traffic-point": [
    "sloid",
    "designation",
    "designationOfficial",
    "parentSloid",
    "parentSloidServicePoint",
    "trafficPointElementType",
    "wgs84East",
    "wgs84North",
  ],
  "stop-point": [
    "sloid",
    "alternativeTransport",
    "assistanceAvailability",
    "audioTicketMachine",
    "dynamicAudioSystem",
    "dynamicOpticSystem",
    "interoperable",
    "ticketMachine",
    "url",
    "visualInfo",
    "wheelchairTicketMachine",
  ],
  platform: [
    "sloid",
    "contrastingAreas",
    "dynamicAudio",
    "dynamicVisual",
    "levelAccessWheelchair",
    "tactileSystems",
    "vehicleAccess",
  ],
  "reference-point": ["parentSloidServicePoint"],
  "contact-point": ["parentSloidServicePoint", "inductionLoop"],
  toilet: ["parentSloidServicePoint", "wheelchairToilet"],
  "parking-lot": ["parentSloidServicePoint", "sloid", "designation", "additionalInformation"],
  relation: ["parentSloidServicePoint", "stepFreeAccess"],
} as const;
const GO_REALTIME_URL =
  "https://data.opentransportdata.swiss/dataset/27aba9bd-59ed-4d7c-bc71-a3813d1d1799/resource/83b8b8d0-e345-453b-857e-1192d48c4c64/download/go-realtime.csv";
const GO_SIRI_SX_URL =
  "https://data.opentransportdata.swiss/dataset/b3ac097b-ff72-4a1f-9d69-76e72962d769/resource/a8312f3a-18a6-4e92-9906-bbb623a24369/download/go-siri-sx.csv";
const OCCUPANCY_FORECAST_JSON_PERMALINK =
  "https://data.opentransportdata.swiss/en/dataset/occupancy-forecast-json-dataset/permalink";

const REFRESH_MS = 12 * 60 * 60 * 1000;
const OCCUPANCY_FORECAST_REFRESH_MS = 6 * 60 * 60 * 1000;
const SWISS_REDIRECT_HOSTS = [
  "opentransportdata.swiss",
  "*.opentransportdata.swiss",
  "83025b28472d6aa2bf5ae59f3724aa78.eu.r2.cloudflarestorage.com",
];
const SWISS_ARCHIVE_TOKEN_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/;
const MAX_OCCUPANCY_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_OCCUPANCY_ENTRY_BYTES = 32 * 1024 * 1024;

const MAX_DATASET_DOWNLOAD_BYTES = 64 * 1024 * 1024;

export interface SwissServicePoint {
  abbreviation?: string;
  businessOrganisation?: string;
  businessOrganisationDescription?: string;
  cantonName?: string;
  categories: string[];
  didok?: string;
  isoCountryCode?: string;
  lat: number;
  lng: number;
  localityName?: string;
  meansOfTransport: string[];
  municipalityName?: string;
  name: string;
  servicePointSloid: string;
  stopPointType?: string;
  uicCountryCode?: string;
}

export interface SwissTrafficPoint {
  designation?: string;
  designationOfficial?: string;
  lat: number;
  lng: number;
  parentSloid?: string;
  parentSloidServicePoint: string;
  sloid: string;
  trafficPointElementType?: string;
}

type SwissMasterData = typeof MASTER_DATA_COLUMNS;
/** A row of a master data set, with the columns read from it. */
export type SwissRecord<D extends keyof SwissMasterData> = Record<
  SwissMasterData[D][number],
  string
>;

export interface SwissStopDatasets {
  contactPointsByServicePoint: Map<string, SwissRecord<"contact-point">[]>;
  didokToServicePointSloid: Map<string, string>;
  parkingLotsByServicePoint: Map<string, SwissRecord<"parking-lot">[]>;
  platformAccessibilityBySloid: Map<string, SwissRecord<"platform">>;
  referencePointsByServicePoint: Map<string, SwissRecord<"reference-point">[]>;
  relationsByServicePoint: Map<string, SwissRecord<"relation">[]>;
  servicePoints: SwissServicePoint[];
  servicePointsBySloid: Map<string, SwissServicePoint>;
  stopPointAccessibilityByServicePoint: Map<string, SwissRecord<"stop-point">[]>;
  toiletsByServicePoint: Map<string, SwissRecord<"toilet">[]>;
  trafficPointsByParentSloid: Map<string, SwissTrafficPoint[]>;
  trafficPointsByServicePoint: Map<string, SwissTrafficPoint[]>;
  trafficPointsBySloid: Map<string, SwissTrafficPoint>;
}

export interface SwissBusinessOrganisation extends ContributingRecord {
  fieldContributors?: FieldContributors;
  abbreviation?: string;
  comment?: string;
  description?: string;
  hasRealtimeData: boolean;
  hasSituationExchangeData: boolean;
  organisationNumber?: string;
  participantRef?: string;
  sboid?: string;
  sboidOwnerRef?: string;
  source?: string;
}

export interface SwissBusinessOrganisationDatasets {
  byAbbreviation: Map<string, SwissBusinessOrganisation>;
  byOrganisationNumber: Map<string, SwissBusinessOrganisation>;
  byParticipantRef: Map<string, SwissBusinessOrganisation>;
  bySboid: Map<string, SwissBusinessOrganisation>;
  entries: SwissBusinessOrganisation[];
}

export interface SwissOccupancyForecastFareClassLevel {
  fareClass?: string;
  occupancyLevel?: string;
}

export interface SwissOccupancyForecastSection {
  arrivalDayShift?: number;
  arrivalStationId?: string;
  arrivalStationName?: string;
  arrivalTime?: string;
  departureDayShift?: number;
  departureStationId?: string;
  departureStationName?: string;
  departureTime?: string;
  destinationStationId?: string;
  destinationStationName?: string;
  expectedArrivalOccupancies?: SwissOccupancyForecastFareClassLevel[];
  expectedDepartureOccupancies?: SwissOccupancyForecastFareClassLevel[];
}

export interface SwissOccupancyForecastTrain {
  journeyRef?: string;
  lineRef?: string;
  sections?: SwissOccupancyForecastSection[];
  trainNumber?: string;
}

export interface SwissOccupancyForecastDataset extends ContributingRecord {
  dataSource?: string;
  lastUpdated?: string;
  opDate?: string;
  operatorRef?: string;
  timeToLive?: number;
  trains?: SwissOccupancyForecastTrain[];
  version?: string;
}

interface SwissOccupancyArchive {
  readonly path: string;
  readonly contributors: readonly Attribution[];
  readonly ephemeral?: boolean;
}

function normalizeWhitespace(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function normalizeLookupKey(value: string | undefined): string | null {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  return normalized || null;
}

function pushGrouped<T>(map: Map<string, T[]>, key: string | undefined, value: T): void {
  if (!key) return;
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

function parseBooleanFlag(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  if (value === "YES" || value === "true" || value === "TRUE") return true;
  if (value === "NO" || value === "false" || value === "FALSE") return false;
  return undefined;
}

function splitCsvList(value: string | undefined): string[] {
  return String(value ?? "")
    .split(/[;,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function extractOrganisationNumber(value: string | undefined): string | undefined {
  const match = String(value ?? "").match(/^85:(\d+)(?::\d+)?$/);
  return match?.[1];
}

function extractServicePointSloid(ref: string | undefined): string | null {
  if (!ref) return null;
  if (/^\d+$/.test(ref)) return null;
  const parts = ref.split(":");
  if (parts.length < 4) return null;
  if (parts[0] !== "ch" || parts[1] !== "1" || parts[2] !== "sloid") return null;
  return parts.slice(0, 4).join(":");
}

function extractDidok(ref: string | undefined): string | null {
  if (!ref) return null;
  if (/^\d+$/.test(ref)) return ref;
  if (ref.startsWith("ch:") && /^\d+$/.test(ref.slice(3))) return ref.slice(3);
  return null;
}

export async function extractZipEntryText(
  zipPath: string,
  entryName: string,
): Promise<string | null> {
  let archive: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // Bind the size limit and bytes to one generation even if refresh removes
    // or replaces the archive path while an existing reader is using it.
    archive = await open(zipPath, "r");
    const { size } = await archive.stat();
    if (size > MAX_OCCUPANCY_ZIP_BYTES) return null;
    const files = unzipSync(new Uint8Array(await archive.readFile()), {
      filter: (file) => file.name === entryName && file.originalSize <= MAX_OCCUPANCY_ENTRY_BYTES,
    });
    const entry = files[entryName];
    if (!entry || entry.length > MAX_OCCUPANCY_ENTRY_BYTES) return null;
    return strFromU8(entry).replace(/^\uFEFF/, "") || null;
  } catch {
    return null;
  } finally {
    // Archive lookup is best-effort; cleanup must not replace its result.
    await archive?.close().catch(() => {});
  }
}

function buildServicePoints(records: SwissRecord<"service-point">[]): {
  servicePoints: SwissServicePoint[];
  servicePointsBySloid: Map<string, SwissServicePoint>;
  didokToServicePointSloid: Map<string, string>;
} {
  const bySloid = new Map<string, SwissServicePoint>();
  const didokMap = new Map<string, string>();
  for (const record of records) {
    const servicePointSloid = record.sloid;
    if (!servicePointSloid) continue;
    const lat = Number(record.wgs84North);
    const lng = Number(record.wgs84East);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const existing = bySloid.get(servicePointSloid);
    const means = splitCsvList(record.meansOfTransport);
    if (existing) {
      const mergedModes = new Set([...existing.meansOfTransport, ...means]);
      existing.meansOfTransport = [...mergedModes];
      if (!existing.name && record.designationOfficial) existing.name = record.designationOfficial;
      continue;
    }

    bySloid.set(servicePointSloid, {
      abbreviation: record.businessOrganisationAbbreviationDe || undefined,
      businessOrganisation: record.businessOrganisation || undefined,
      businessOrganisationDescription: record.businessOrganisationDescriptionDe || undefined,
      cantonName: record.cantonName || undefined,
      categories: splitCsvList(record.categories),
      didok: record.number || undefined,
      isoCountryCode: record.isoCountryCode || undefined,
      lat,
      lng,
      localityName: record.localityName || undefined,
      meansOfTransport: means,
      municipalityName: record.municipalityName || undefined,
      name: record.designationOfficial || record.designationLong || servicePointSloid,
      servicePointSloid,
      stopPointType: record.stopPointType || undefined,
      uicCountryCode: record.uicCountryCode || undefined,
    });
    if (record.number) {
      didokMap.set(record.number, servicePointSloid);
    }
  }
  return {
    didokToServicePointSloid: didokMap,
    servicePoints: [...bySloid.values()],
    servicePointsBySloid: bySloid,
  };
}

function buildTrafficPoints(records: SwissRecord<"traffic-point">[]) {
  const bySloid = new Map<string, SwissTrafficPoint>();
  const byParentSloid = new Map<string, SwissTrafficPoint[]>();
  const byServicePoint = new Map<string, SwissTrafficPoint[]>();

  for (const record of records) {
    const sloid = record.sloid;
    const parentSloidServicePoint = record.parentSloidServicePoint;
    const lat = Number(record.wgs84North);
    const lng = Number(record.wgs84East);
    if (!sloid || !parentSloidServicePoint || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }
    const trafficPoint: SwissTrafficPoint = {
      designation: record.designation || undefined,
      designationOfficial: record.designationOfficial || undefined,
      lat,
      lng,
      parentSloid: record.parentSloid || undefined,
      parentSloidServicePoint,
      sloid,
      trafficPointElementType: record.trafficPointElementType || undefined,
    };
    bySloid.set(sloid, trafficPoint);
    pushGrouped(byParentSloid, trafficPoint.parentSloid, trafficPoint);
    pushGrouped(byServicePoint, parentSloidServicePoint, trafficPoint);
  }

  return {
    trafficPointsByParentSloid: byParentSloid,
    trafficPointsByServicePoint: byServicePoint,
    trafficPointsBySloid: bySloid,
  };
}

export function resolveSwissStopIdentity(
  rawRef: string,
  datasets: SwissStopDatasets,
): {
  didok?: string;
  servicePointSloid?: string;
  stopPointSloid?: string;
} {
  const extractedDidok = extractDidok(rawRef) ?? undefined;
  const servicePointFromDidok = extractedDidok
    ? datasets.didokToServicePointSloid.get(extractedDidok)
    : undefined;
  const servicePointFromSloid = extractServicePointSloid(rawRef) ?? undefined;
  const servicePointSloid = servicePointFromDidok ?? servicePointFromSloid;
  const derivedDidok = servicePointSloid
    ? datasets.servicePointsBySloid.get(servicePointSloid)?.didok
    : undefined;
  const stopPointSloid =
    rawRef.startsWith("ch:1:sloid:") && rawRef !== servicePointFromSloid ? rawRef : undefined;
  return {
    ...((extractedDidok ?? derivedDidok) ? { didok: extractedDidok ?? derivedDidok } : {}),
    servicePointSloid,
    ...(stopPointSloid ? { stopPointSloid } : {}),
  };
}

function registerBusinessOrganisationLookup(
  map: Map<string, SwissBusinessOrganisation>,
  key: string | undefined,
  value: SwissBusinessOrganisation,
): void {
  const normalized = normalizeLookupKey(key);
  if (!normalized || map.has(normalized)) return;
  map.set(normalized, value);
}

function mergeBusinessOrganisationRecords(
  base: SwissBusinessOrganisation | undefined,
  next: Partial<SwissBusinessOrganisation>,
): SwissBusinessOrganisation {
  const fields = Object.fromEntries(
    [
      "abbreviation",
      "comment",
      "description",
      "organisationNumber",
      "participantRef",
      "sboid",
      "sboidOwnerRef",
      "source",
      "hasRealtimeData",
      "hasSituationExchangeData",
    ].map((field) => {
      const value = next[field as keyof SwissBusinessOrganisation];
      const supplied = Boolean(value) && value !== base?.[field as keyof SwissBusinessOrganisation];
      return [
        field,
        snapshotContributors(
          (supplied ? next.fieldContributors : base?.fieldContributors)?.[field] ?? [],
        ),
      ];
    }),
  );
  return {
    fieldContributors: fields,
    contributors: contributorsForFields(fields, Object.keys(fields)),
    abbreviation: next.abbreviation || base?.abbreviation,
    comment: next.comment || base?.comment,
    description: next.description || base?.description,
    hasRealtimeData: base?.hasRealtimeData === true || next.hasRealtimeData === true,
    hasSituationExchangeData:
      base?.hasSituationExchangeData === true || next.hasSituationExchangeData === true,
    organisationNumber: next.organisationNumber || base?.organisationNumber,
    participantRef: next.participantRef || base?.participantRef,
    sboid: next.sboid || base?.sboid,
    sboidOwnerRef: next.sboidOwnerRef || base?.sboidOwnerRef,
    source: next.source || base?.source,
  };
}

function canonicalBusinessOrganisationKey(
  record: Partial<SwissBusinessOrganisation>,
): string | null {
  return (
    normalizeLookupKey(record.sboid) ??
    normalizeLookupKey(record.organisationNumber) ??
    normalizeLookupKey(record.participantRef) ??
    normalizeLookupKey(record.abbreviation) ??
    normalizeLookupKey(record.description)
  );
}

export interface SwissDatasetsOptions {
  http: HttpClient;
  cache: CacheClient;
  contributors: Readonly<Record<string, readonly Attribution[]>>;
  signal?: AbortSignal;
  isSourceAllowed?: (sourceId: string) => Promise<boolean>;
}

export type SwissDatasets = ReturnType<typeof createSwissDatasets>;

/** Owns static datasets, archive files and receipt snapshots for one loaded generation. */
export function createSwissDatasets(options: SwissDatasetsOptions) {
  const businessContributorReceipts = Object.fromEntries(
    Object.entries(options.contributors).map(([id, value]) => [id, snapshotContributors(value)]),
  );
  const lifetime = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;
  let epoch = 0;
  let available = true;
  let disposed = false;
  const archiveDirectories = new Set<string>();
  const cleanup = new Set<Promise<void>>();
  const jobs = new Set<Promise<unknown>>();
  let stopDatasetsCache: { expiresAt: number; value: SwissStopDatasets } | null = null;
  let businessOrganisationCache: {
    expiresAt: number;
    value: SwissBusinessOrganisationDatasets;
  } | null = null;
  const occupancyDatasetCache = new Map<
    string,
    { expiresAt: number; value: SwissOccupancyForecastDataset | null }
  >();
  let occupancyZipCache: { expiresAt: number; archive: SwissOccupancyArchive } | null = null;
  let occupancyZipLoading: Promise<SwissOccupancyArchive | null> | null = null;

  let stopLoading: Promise<SwissStopDatasets> | null = null;
  let businessLoading: {
    mask: string;
    promise: Promise<SwissBusinessOrganisationDatasets>;
  } | null = null;
  let businessCacheMask = "";
  const occupancyLoading = new Map<string, Promise<SwissOccupancyForecastDataset | null>>();
  const valid = (at: number) => !disposed && !signal.aborted && available && at === epoch;
  const track = <T>(promise: Promise<T>): Promise<T> => {
    jobs.add(promise);
    void promise.finally(() => jobs.delete(promise)).catch(() => {});
    return promise;
  };
  function removeArchive(path: string): Promise<void> {
    const directory = dirname(path);
    const promise = rm(directory, { force: true, recursive: true }).then(() => {
      archiveDirectories.delete(directory);
    });
    cleanup.add(promise);
    void promise.finally(() => cleanup.delete(promise)).catch(() => {});
    return promise;
  }
  function reset(): void {
    epoch++;
    stopDatasetsCache = null;
    businessOrganisationCache = null;
    occupancyDatasetCache.clear();
    stopLoading = null;
    businessLoading = null;
    occupancyLoading.clear();
    occupancyZipLoading = null;
    if (occupancyZipCache) void removeArchive(occupancyZipCache.archive.path).catch(() => {});
    occupancyZipCache = null;
  }
  const unsubscribe = options.cache.onInvalidate?.((event) => {
    available = event.available;
    reset();
  });
  async function allowed(sourceId: string): Promise<boolean> {
    signal.throwIfAborted();
    return options.isSourceAllowed ? options.isSourceAllowed(sourceId) : true;
  }
  async function requireSource(sourceId: string): Promise<void> {
    if (!(await allowed(sourceId)))
      throw new Error(`Swiss dataset source is disabled: ${sourceId}`);
  }
  const transportOptions = {
    signal,
    headers: { "Accept-Encoding": "gzip, br, deflate", "User-Agent": USER_AGENT },
    redirect: { allowedHosts: SWISS_REDIRECT_HOSTS, follow203: true },
  } as const;
  async function fetchCsv(
    url: string,
    sourceId: string,
    columns?: readonly string[],
  ): Promise<CsvRecord[]> {
    await requireSource(sourceId);
    const response = await options.http.getStream(url, {
      ...transportOptions,
      timeoutMs: 120_000,
      maxBytes: MAX_DATASET_DOWNLOAD_BYTES,
      contentTypes: ["text/csv", "text/plain", "application/csv", "application/octet-stream"],
      fallbackContentType: "text/plain",
    });
    if (response.status < 200 || response.status >= 300) {
      await response.stream.cancel();
      throw new Error(`Swiss dataset request failed (${response.status}) for ${url}`);
    }
    const rows: CsvRecord[] = [];
    // The platform leaves quotation marks inside a value as they are.
    const parsing = { columns, delimiter: ";", relaxQuotes: true };
    const body = Readable.fromWeb(response.stream as WebReadableStream);
    for await (const row of streamCsvRecords(body, parsing)) rows.push(row);
    return rows;
  }
  async function downloadToTempFile(url: string, prefix: string): Promise<string> {
    await requireSource("opentransportdata-ch-occupancy-forecast");
    const response = await options.http.getStream(url, {
      ...transportOptions,
      timeoutMs: 120_000,
      maxBytes: MAX_OCCUPANCY_ZIP_BYTES,
      contentTypes: ["application/zip", "application/octet-stream", "application/x-zip-compressed"],
      fallbackContentType: "application/zip",
    });
    if (response.status < 200 || response.status >= 300) {
      await response.stream.cancel();
      throw new Error(`Swiss dataset request failed (${response.status}) for ${url}`);
    }
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), `${prefix}-`));
      archiveDirectories.add(directory);
      const path = join(directory, "dataset.zip");
      await pipeline(
        Readable.fromWeb(response.stream as WebReadableStream),
        createWriteStream(path),
        { signal },
      );
      return path;
    } catch (error) {
      await response.stream.cancel().catch(() => {});
      if (directory) await removeArchive(join(directory, "dataset.zip")).catch(() => {});
      throw error;
    }
  }
  async function ensureSwissOccupancyArchive(): Promise<SwissOccupancyArchive | null> {
    if (available && occupancyZipCache && occupancyZipCache.expiresAt > Date.now())
      return occupancyZipCache.archive;
    if (available && occupancyZipLoading) return occupancyZipLoading;
    const at = epoch;
    const contributors =
      businessContributorReceipts["opentransportdata-ch-occupancy-forecast"] ?? [];
    const pending = track(
      (async () => {
        const path = await downloadToTempFile(OCCUPANCY_FORECAST_JSON_PERMALINK, "swiss-occupancy");
        if (!valid(at)) {
          if (!disposed && !signal.aborted && at === epoch && !available) {
            return Object.freeze({ path, contributors, ephemeral: true });
          }
          await removeArchive(path);
          return null;
        }
        const previous = occupancyZipCache?.archive;
        const archive: SwissOccupancyArchive = Object.freeze({ path, contributors });
        occupancyDatasetCache.clear();
        occupancyZipCache = { expiresAt: Date.now() + OCCUPANCY_FORECAST_REFRESH_MS, archive };
        if (previous?.path && previous.path !== path) await removeArchive(previous.path);
        return archive;
      })(),
    );
    if (available) occupancyZipLoading = pending;
    void pending
      .finally(() => {
        if (occupancyZipLoading === pending) occupancyZipLoading = null;
      })
      .catch(() => {});
    return pending;
  }

  /** The latest nightly export of a master data set, to which its permanent link redirects. */
  async function fetchMasterData<D extends keyof SwissMasterData>(
    dataset: D,
    file: string = dataset,
  ): Promise<SwissRecord<D>[]> {
    const rows = await fetchCsv(
      `${MASTER_DATA_URL}/${dataset}-v2/resource_permalink/actual-date-${file}.csv`,
      "opentransportdata-ch-master-data",
      MASTER_DATA_COLUMNS[dataset],
    );
    return rows as SwissRecord<D>[];
  }

  async function loadSwissStopDatasets(): Promise<SwissStopDatasets> {
    await requireSource("opentransportdata-ch-master-data");
    if (available && stopDatasetsCache && stopDatasetsCache.expiresAt > Date.now())
      return stopDatasetsCache.value;
    if (stopLoading) return stopLoading;
    const at = epoch;
    const pending = track(buildStopDatasets(at));
    stopLoading = pending;
    void pending
      .finally(() => {
        if (stopLoading === pending) stopLoading = null;
      })
      .catch(() => {});
    return pending;
  }

  async function buildStopDatasets(at: number): Promise<SwissStopDatasets> {
    const [
      servicePointRecords,
      trafficPointRecords,
      stopPointRecords,
      platformRecords,
      referencePointRecords,
      contactPointRecords,
      toiletRecords,
      parkingLotRecords,
      relationRecords,
    ] = await Promise.all([
      fetchMasterData("service-point", "swiss-service-point"),
      fetchMasterData("traffic-point", "world-traffic-point"),
      fetchMasterData("stop-point"),
      fetchMasterData("platform"),
      fetchMasterData("reference-point"),
      fetchMasterData("contact-point"),
      fetchMasterData("toilet"),
      fetchMasterData("parking-lot"),
      fetchMasterData("relation"),
    ]);

    const { servicePoints, servicePointsBySloid, didokToServicePointSloid } =
      buildServicePoints(servicePointRecords);
    // An error page or a changed export must not count as "no stops" until the next refresh.
    if (servicePoints.length === 0) throw new Error("Swiss service points unavailable");
    const { trafficPointsByParentSloid, trafficPointsByServicePoint, trafficPointsBySloid } =
      buildTrafficPoints(trafficPointRecords);

    const stopPointAccessibilityByServicePoint = new Map<string, SwissRecord<"stop-point">[]>();
    for (const record of stopPointRecords) {
      const servicePointSloid = extractServicePointSloid(record.sloid);
      pushGrouped(stopPointAccessibilityByServicePoint, servicePointSloid ?? undefined, record);
    }

    const platformAccessibilityBySloid = new Map<string, SwissRecord<"platform">>();
    for (const record of platformRecords) {
      if (record.sloid) {
        platformAccessibilityBySloid.set(record.sloid, record);
      }
    }

    const referencePointsByServicePoint = new Map<string, SwissRecord<"reference-point">[]>();
    for (const record of referencePointRecords) {
      pushGrouped(referencePointsByServicePoint, record.parentSloidServicePoint, record);
    }

    const contactPointsByServicePoint = new Map<string, SwissRecord<"contact-point">[]>();
    for (const record of contactPointRecords) {
      pushGrouped(contactPointsByServicePoint, record.parentSloidServicePoint, record);
    }

    const toiletsByServicePoint = new Map<string, SwissRecord<"toilet">[]>();
    for (const record of toiletRecords) {
      pushGrouped(toiletsByServicePoint, record.parentSloidServicePoint, record);
    }

    const parkingLotsByServicePoint = new Map<string, SwissRecord<"parking-lot">[]>();
    for (const record of parkingLotRecords) {
      pushGrouped(parkingLotsByServicePoint, record.parentSloidServicePoint, record);
    }

    const relationsByServicePoint = new Map<string, SwissRecord<"relation">[]>();
    for (const record of relationRecords) {
      pushGrouped(relationsByServicePoint, record.parentSloidServicePoint, record);
    }

    const datasets: SwissStopDatasets = {
      contactPointsByServicePoint,
      didokToServicePointSloid,
      parkingLotsByServicePoint,
      platformAccessibilityBySloid,
      referencePointsByServicePoint,
      relationsByServicePoint,
      servicePoints,
      servicePointsBySloid,
      stopPointAccessibilityByServicePoint,
      toiletsByServicePoint,
      trafficPointsByParentSloid,
      trafficPointsByServicePoint,
      trafficPointsBySloid,
    };

    if (valid(at))
      stopDatasetsCache = {
        expiresAt: Date.now() + REFRESH_MS,
        value: datasets,
      };
    return datasets;
  }

  function businessFieldReceipts(
    record: Partial<SwissBusinessOrganisation>,
    sourceId: string,
  ): FieldContributors {
    return Object.fromEntries(
      Object.entries(record)
        .filter(([, value]) => Boolean(value))
        .map(([field]) => [
          field,
          snapshotContributors(businessContributorReceipts[sourceId] ?? []),
        ]),
    );
  }

  async function loadSwissBusinessOrganisationDatasets(): Promise<SwissBusinessOrganisationDatasets> {
    const sources = [
      "opentransportdata-ch-go-realtime",
      "opentransportdata-ch-go-siri-sx",
    ] as const;
    const permissions = await Promise.all(sources.map(allowed));
    const mask = permissions.map(Number).join("");
    if (
      available &&
      businessOrganisationCache &&
      businessCacheMask === mask &&
      businessOrganisationCache.expiresAt > Date.now()
    )
      return businessOrganisationCache.value;
    if (businessLoading?.mask === mask) return businessLoading.promise;
    const at = epoch;
    const promise = track(buildBusinessDatasets(at, mask, permissions));
    businessLoading = { mask, promise };
    void promise
      .finally(() => {
        if (businessLoading?.promise === promise) businessLoading = null;
      })
      .catch(() => {});
    return promise;
  }

  async function buildBusinessDatasets(
    at: number,
    mask: string,
    permissions: readonly boolean[],
  ): Promise<SwissBusinessOrganisationDatasets> {
    const results = await Promise.allSettled([
      permissions[0]
        ? fetchCsv(GO_REALTIME_URL, "opentransportdata-ch-go-realtime")
        : Promise.resolve([]),
      permissions[1]
        ? fetchCsv(GO_SIRI_SX_URL, "opentransportdata-ch-go-siri-sx")
        : Promise.resolve([]),
    ]);
    signal.throwIfAborted();
    const realtimeRecords = results[0].status === "fulfilled" ? results[0].value : [];
    const situationExchangeRecords = results[1].status === "fulfilled" ? results[1].value : [];
    const complete = results.every((result) => result.status === "fulfilled");

    const merged = new Map<string, SwissBusinessOrganisation>();
    for (const record of realtimeRecords) {
      const partial: Partial<SwissBusinessOrganisation> = {
        abbreviation: record.abbreviationEn || undefined,
        comment: record.comment || undefined,
        description: record.descriptionEn || undefined,
        hasRealtimeData: parseBooleanFlag(record.complete) !== false,
        organisationNumber: extractOrganisationNumber(record.vdvBetreiberId),
        sboid: record.sboid || undefined,
        source: record.source || undefined,
      };
      const key = canonicalBusinessOrganisationKey(partial);
      if (!key) continue;
      partial.fieldContributors = businessFieldReceipts(
        partial,
        "opentransportdata-ch-go-realtime",
      );
      merged.set(key, mergeBusinessOrganisationRecords(merged.get(key), partial));
    }
    for (const record of situationExchangeRecords) {
      const partial: Partial<SwissBusinessOrganisation> = {
        abbreviation: record.abbreviationEn || undefined,
        comment: record.comment || undefined,
        description: record.descriptionEn || undefined,
        hasSituationExchangeData: true,
        organisationNumber: extractOrganisationNumber(record.vdvBetreiberId),
        participantRef: record.participantRef || undefined,
        sboid: record.sboid || undefined,
        sboidOwnerRef: record.sboidOwnerRef || undefined,
      };
      const key = canonicalBusinessOrganisationKey(partial);
      if (!key) continue;
      partial.fieldContributors = businessFieldReceipts(partial, "opentransportdata-ch-go-siri-sx");
      merged.set(key, mergeBusinessOrganisationRecords(merged.get(key), partial));
    }

    const datasets: SwissBusinessOrganisationDatasets = {
      byAbbreviation: new Map<string, SwissBusinessOrganisation>(),
      byOrganisationNumber: new Map<string, SwissBusinessOrganisation>(),
      byParticipantRef: new Map<string, SwissBusinessOrganisation>(),
      bySboid: new Map<string, SwissBusinessOrganisation>(),
      entries: [...merged.values()],
    };

    for (const entry of datasets.entries) {
      registerBusinessOrganisationLookup(datasets.byAbbreviation, entry.abbreviation, entry);
      const abbreviationRoot = entry.abbreviation?.split("-")[0];
      registerBusinessOrganisationLookup(datasets.byAbbreviation, abbreviationRoot, entry);
      registerBusinessOrganisationLookup(
        datasets.byOrganisationNumber,
        entry.organisationNumber,
        entry,
      );
      registerBusinessOrganisationLookup(datasets.byParticipantRef, entry.participantRef, entry);
      registerBusinessOrganisationLookup(datasets.bySboid, entry.sboid, entry);
      registerBusinessOrganisationLookup(datasets.bySboid, entry.sboidOwnerRef, entry);
    }

    if (complete && valid(at)) {
      businessCacheMask = mask;
      businessOrganisationCache = { expiresAt: Date.now() + REFRESH_MS, value: datasets };
    }
    return datasets;
  }

  async function loadSwissOccupancyForecastDataset(
    opDate: string,
    operatorRef: string,
  ): Promise<SwissOccupancyForecastDataset | null> {
    const normalizedDate = String(opDate).trim();
    const normalizedOperator = String(operatorRef).trim();
    if (!normalizedDate || !normalizedOperator) return null;
    if (
      !SWISS_ARCHIVE_TOKEN_RE.test(normalizedDate) ||
      !SWISS_ARCHIVE_TOKEN_RE.test(normalizedOperator)
    ) {
      return null;
    }

    if (!(await allowed("opentransportdata-ch-occupancy-forecast"))) return null;
    const cacheKey = `${normalizedDate}:${normalizedOperator}`;
    const cached = available ? occupancyDatasetCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const loading = occupancyLoading.get(cacheKey);
    if (loading) return loading;
    const at = epoch;
    const pending = track(readOccupancyDataset(normalizedDate, normalizedOperator, cacheKey, at));
    occupancyLoading.set(cacheKey, pending);
    void pending
      .finally(() => {
        if (occupancyLoading.get(cacheKey) === pending) occupancyLoading.delete(cacheKey);
      })
      .catch(() => {});
    return pending;
  }

  async function readOccupancyDataset(
    normalizedDate: string,
    normalizedOperator: string,
    cacheKey: string,
    at: number,
  ): Promise<SwissOccupancyForecastDataset | null> {
    const archive = await ensureSwissOccupancyArchive().catch(() => null);
    if (!archive) return null;
    const entryName = `${normalizedDate}/operator-${normalizedOperator}.json`;
    const text = await extractZipEntryText(archive.path, entryName).finally(async () => {
      if (archive.ephemeral) await removeArchive(archive.path);
    });
    let raw: SwissOccupancyForecastDataset | null = null;
    try {
      raw = text ? (JSON.parse(text) as SwissOccupancyForecastDataset) : null;
    } catch {
      return null;
    }
    const parsed = raw
      ? {
          ...raw,
          contributors: snapshotContributors(archive.contributors),
        }
      : null;

    if (valid(at) && occupancyZipCache?.archive === archive)
      occupancyDatasetCache.set(cacheKey, {
        expiresAt: occupancyZipCache.expiresAt,
        value: parsed,
      });
    return parsed;
  }

  async function searchSwissServicePoints(
    query: string,
    limit: number,
  ): Promise<SwissServicePoint[]> {
    const datasets = await loadSwissStopDatasets();
    const normalizedQuery = normalizeWhitespace(query);
    if (!normalizedQuery) return [];

    const scored = datasets.servicePoints
      .map((servicePoint) => {
        const haystack = normalizeWhitespace(
          [
            servicePoint.name,
            servicePoint.localityName,
            servicePoint.municipalityName,
            servicePoint.didok,
          ]
            .filter(Boolean)
            .join(" "),
        );
        let score = 0;
        if (haystack.startsWith(normalizedQuery)) score += 100;
        if (haystack.includes(normalizedQuery)) score += 50;
        if (servicePoint.name.toLowerCase() === query.toLowerCase()) score += 25;
        return { score, servicePoint };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.servicePoint.name.localeCompare(b.servicePoint.name))
      .slice(0, limit);

    return scored.map((entry) => entry.servicePoint);
  }

  async function findSwissNearbyServicePoints(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit = 80,
  ): Promise<SwissServicePoint[]> {
    const datasets = await loadSwissStopDatasets();
    return datasets.servicePoints
      .map((servicePoint) => ({
        distance: haversineMeters(lat, lng, servicePoint.lat, servicePoint.lng),
        servicePoint,
      }))
      .filter((entry) => entry.distance <= radiusMeters)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit)
      .map((entry) => entry.servicePoint);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    unsubscribe?.();
    lifetime.abort(new Error("Swiss datasets disposed"));
    reset();
    await Promise.allSettled([...jobs]);
    await Promise.allSettled([...cleanup]);
    await Promise.allSettled(
      [...archiveDirectories].map((directory) => removeArchive(join(directory, "dataset.zip"))),
    );
  }
  return {
    loadSwissStopDatasets,
    loadSwissBusinessOrganisationDatasets,
    loadSwissOccupancyForecastDataset,
    searchSwissServicePoints,
    findSwissNearbyServicePoints,
    dispose,
  };
}
