import { createWriteStream } from "node:fs";
import { type FileHandle, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { crc32, createInflateRaw } from "node:zlib";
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

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_EOCD_MAX_READ = 65_557;
const ZIP_LOCAL_HEADER_SIZE = 30;
const ZIP_CENTRAL_DIR_HEADER_SIZE = 46;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const SERVICE_POINT_NAME_COLLATOR = new Intl.Collator();
const SPATIAL_GRID_CELL_DEG = 0.05;
const SPATIAL_GRID_LAT_OFFSET = 2000;
const SPATIAL_GRID_LNG_OFFSET = 4000;
const SPATIAL_GRID_LNG_STRIDE = 8000;
const SPATIAL_GRID_MAX_RADIUS_METERS = 100_000;
const SPATIAL_GRID_MAX_CELLS = 2500;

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

interface ZipCentralDirEntry {
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly crc32: number;
  readonly generalPurposeBitFlag: number;
}

interface ZipCentralDirCache {
  readonly size: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly entries: Map<string, ZipCentralDirEntry>;
}

interface ServicePointSearchIndex {
  readonly servicePointsRef: SwissServicePoint[];
  readonly length: number;
  readonly orderedPoints: SwissServicePoint[];
  readonly haystacks: string[];
  readonly namesLower: string[];
  readonly byNameLower: Map<string, number[]>;
  readonly trigrams: Map<string, number[]>;
  bigrams: Map<string, number[]> | null;
}

interface ServicePointSpatialIndex {
  readonly servicePointsRef: SwissServicePoint[];
  readonly length: number;
  readonly cells: Map<number, number[]>;
  readonly overflow: number[];
}

const servicePointSearchIndexCache = new WeakMap<SwissStopDatasets, ServicePointSearchIndex>();
const servicePointSpatialIndexCache = new WeakMap<SwissStopDatasets, ServicePointSpatialIndex>();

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

async function readExact(
  file: FileHandle,
  position: number,
  length: number,
  fileSize: number,
): Promise<Buffer | null> {
  if (position < 0 || length < 0 || position + length > fileSize) return null;
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await file.read(
      buffer,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead <= 0) return null;
    totalRead += bytesRead;
  }
  return buffer;
}

async function parseZipCentralDirectory(
  archive: FileHandle,
  fileSize: number,
): Promise<
  | { status: "ok"; entries: Map<string, ZipCentralDirEntry> }
  | { status: "fallback" }
  | { status: "invalid" }
> {
  if (fileSize < ZIP_EOCD_MIN_SIZE) return { status: "invalid" };
  const tailLength = Math.min(fileSize, ZIP_EOCD_MAX_READ);
  const tailOffset = fileSize - tailLength;
  const tail = await readExact(archive, tailOffset, tailLength, fileSize);
  if (!tail) return { status: "invalid" };

  let eocdOffset = -1;
  for (let i = tailLength - ZIP_EOCD_MIN_SIZE; i >= 0; i--) {
    if (
      tail.readUInt32LE(i) === ZIP_EOCD_SIG &&
      i + ZIP_EOCD_MIN_SIZE + tail.readUInt16LE(i + 20) === tailLength
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return { status: "invalid" };

  const diskNumber = tail.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = tail.readUInt16LE(eocdOffset + 6);
  const diskEntries = tail.readUInt16LE(eocdOffset + 8);
  const totalEntries = tail.readUInt16LE(eocdOffset + 10);
  const cdSize = tail.readUInt32LE(eocdOffset + 12);
  const cdOffset = tail.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    return { status: "fallback" };
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    return { status: "fallback" };
  }
  if (cdOffset + cdSize > tailOffset + eocdOffset) {
    return { status: "invalid" };
  }

  let cdBuffer: Buffer | null;
  if (cdOffset >= tailOffset && cdOffset + cdSize <= fileSize) {
    cdBuffer = tail.subarray(cdOffset - tailOffset, cdOffset - tailOffset + cdSize);
  } else {
    cdBuffer = await readExact(archive, cdOffset, cdSize, fileSize);
  }
  if (!cdBuffer) return { status: "invalid" };

  const entries = new Map<string, ZipCentralDirEntry>();
  let offset = 0;
  let parsedCount = 0;
  while (offset + ZIP_CENTRAL_DIR_HEADER_SIZE <= cdBuffer.length) {
    if (cdBuffer.readUInt32LE(offset) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      return { status: "invalid" };
    }
    const generalPurposeBitFlag = cdBuffer.readUInt16LE(offset + 8);
    const compressionMethod = cdBuffer.readUInt16LE(offset + 10);
    const entryCrc32 = cdBuffer.readUInt32LE(offset + 16);
    const compressedSize = cdBuffer.readUInt32LE(offset + 20);
    const uncompressedSize = cdBuffer.readUInt32LE(offset + 24);
    const fileNameLength = cdBuffer.readUInt16LE(offset + 28);
    const extraFieldLength = cdBuffer.readUInt16LE(offset + 30);
    const commentLength = cdBuffer.readUInt16LE(offset + 32);
    const localHeaderOffset = cdBuffer.readUInt32LE(offset + 42);

    const nameStart = offset + ZIP_CENTRAL_DIR_HEADER_SIZE;
    const nameEnd = nameStart + fileNameLength;
    const nextOffset = nameEnd + extraFieldLength + commentLength;
    if (nextOffset > cdBuffer.length) return { status: "invalid" };

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return { status: "fallback" };
    }

    const name = cdBuffer.toString("utf8", nameStart, nameEnd);
    entries.set(name, {
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      crc32: entryCrc32,
      generalPurposeBitFlag,
    });
    parsedCount++;
    offset = nextOffset;
  }

  if (parsedCount !== totalEntries || offset !== cdBuffer.length) {
    return { status: "invalid" };
  }

  return { status: "ok", entries };
}

function inflateRawBounded(compressed: Buffer, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const inflater = createInflateRaw({ maxOutputLength: maxBytes });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    inflater.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        inflater.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    inflater.on("end", () => {
      const single = chunks.length === 1 ? chunks[0] : undefined;
      finish(single ?? Buffer.concat(chunks, totalBytes));
    });
    inflater.on("error", () => {
      finish(null);
    });
    inflater.end(compressed);
  });
}

async function extractZipEntryTextFallback(
  archive: FileHandle,
  entryName: string,
): Promise<string | null> {
  const files = unzipSync(new Uint8Array(await archive.readFile()), {
    filter: (file) => file.name === entryName && file.originalSize <= MAX_OCCUPANCY_ENTRY_BYTES,
  });
  const entry = files[entryName];
  if (!entry || entry.length > MAX_OCCUPANCY_ENTRY_BYTES) return null;
  return strFromU8(entry).replace(/^\uFEFF/, "") || null;
}

async function extractZipEntryTextInternal(
  zipPath: string,
  entryName: string,
  cachedCd?: ZipCentralDirCache | null,
  onCdParsed?: (cd: ZipCentralDirCache) => void,
): Promise<string | null> {
  let archive: FileHandle | undefined;
  try {
    // Bind the size limit and bytes to one generation even if refresh removes
    // or replaces the archive path while an existing reader is using it.
    archive = await open(zipPath, "r");
    const stats = await archive.stat();
    const { size } = stats;
    if (size > MAX_OCCUPANCY_ZIP_BYTES) return null;

    let entries: Map<string, ZipCentralDirEntry>;
    if (
      cachedCd &&
      cachedCd.size === size &&
      cachedCd.ino === stats.ino &&
      cachedCd.mtimeMs === stats.mtimeMs
    ) {
      entries = cachedCd.entries;
    } else {
      const parsed = await parseZipCentralDirectory(archive, size);
      if (parsed.status === "fallback") {
        return await extractZipEntryTextFallback(archive, entryName);
      }
      if (parsed.status === "invalid") return null;
      entries = parsed.entries;
      onCdParsed?.({
        size,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        entries,
      });
    }

    const entry = entries.get(entryName);
    if (!entry) return null;
    if ((entry.generalPurposeBitFlag & 0x0001) !== 0) return null;
    if (
      entry.compressionMethod !== ZIP_METHOD_STORED &&
      entry.compressionMethod !== ZIP_METHOD_DEFLATE
    ) {
      return await extractZipEntryTextFallback(archive, entryName);
    }
    if (entry.uncompressedSize > MAX_OCCUPANCY_ENTRY_BYTES) return null;
    if (
      entry.compressionMethod === ZIP_METHOD_STORED &&
      entry.compressedSize !== entry.uncompressedSize
    ) {
      return null;
    }
    if (entry.localHeaderOffset + ZIP_LOCAL_HEADER_SIZE > size) return null;

    const probeExtra = Buffer.byteLength(entryName, "utf8") + 64;
    const probeLength = Math.min(
      size - entry.localHeaderOffset,
      ZIP_LOCAL_HEADER_SIZE + probeExtra + entry.compressedSize,
    );
    const probe = await readExact(archive, entry.localHeaderOffset, probeLength, size);
    if (!probe || probe.length < ZIP_LOCAL_HEADER_SIZE) return null;
    if (probe.readUInt32LE(0) !== ZIP_LOCAL_FILE_HEADER_SIG) return null;

    const localFileNameLength = probe.readUInt16LE(26);
    const localExtraFieldLength = probe.readUInt16LE(28);
    const relativeDataOffset = ZIP_LOCAL_HEADER_SIZE + localFileNameLength + localExtraFieldLength;
    const dataOffset = entry.localHeaderOffset + relativeDataOffset;
    if (dataOffset + entry.compressedSize > size) return null;

    let compressed: Buffer | null;
    if (relativeDataOffset + entry.compressedSize <= probe.length) {
      compressed = probe.subarray(relativeDataOffset, relativeDataOffset + entry.compressedSize);
    } else {
      compressed = await readExact(archive, dataOffset, entry.compressedSize, size);
    }
    if (!compressed) return null;

    let uncompressed: Buffer | null;
    if (entry.compressionMethod === ZIP_METHOD_STORED) {
      uncompressed = compressed;
    } else {
      uncompressed = await inflateRawBounded(compressed, MAX_OCCUPANCY_ENTRY_BYTES);
    }
    if (!uncompressed) return null;
    if (
      uncompressed.length > MAX_OCCUPANCY_ENTRY_BYTES ||
      uncompressed.length !== entry.uncompressedSize ||
      crc32(uncompressed) !== entry.crc32
    ) {
      return null;
    }

    return uncompressed.toString("utf8").replace(/^\uFEFF/, "") || null;
  } catch {
    return null;
  } finally {
    // Archive lookup is best-effort; cleanup must not replace its result.
    await archive?.close().catch(() => {});
  }
}

export async function extractZipEntryText(
  zipPath: string,
  entryName: string,
): Promise<string | null> {
  return extractZipEntryTextInternal(zipPath, entryName);
}

function pushSortedUniqueIndex(map: Map<string, number[]>, key: string, index: number): void {
  const existing = map.get(key);
  if (existing) {
    if (existing[existing.length - 1] !== index) existing.push(index);
  } else {
    map.set(key, [index]);
  }
}

function getServicePointSearchIndex(datasets: SwissStopDatasets): ServicePointSearchIndex {
  const servicePoints = datasets.servicePoints;
  const cached = servicePointSearchIndexCache.get(datasets);
  if (
    cached &&
    cached.servicePointsRef === servicePoints &&
    cached.length === servicePoints.length
  ) {
    return cached;
  }

  const count = servicePoints.length;
  const order = Array.from({ length: count }, (_, idx) => idx);
  order.sort((a, b) => {
    const left = servicePoints[a];
    const right = servicePoints[b];
    if (!left || !right) return a - b;
    return SERVICE_POINT_NAME_COLLATOR.compare(left.name, right.name) || a - b;
  });

  const orderedPoints = new Array<SwissServicePoint>(count);
  const haystacks = new Array<string>(count);
  const namesLower = new Array<string>(count);
  const byNameLower = new Map<string, number[]>();
  const trigrams = new Map<string, number[]>();

  for (let i = 0; i < count; i++) {
    const originalIndex = order[i];
    if (originalIndex === undefined) continue;
    const sp = servicePoints[originalIndex];
    if (!sp) continue;
    orderedPoints[i] = sp;
    const haystack = normalizeWhitespace(
      [sp.name, sp.localityName, sp.municipalityName, sp.didok].filter(Boolean).join(" "),
    );
    haystacks[i] = haystack;
    const nameLower = sp.name.toLowerCase();
    namesLower[i] = nameLower;
    pushSortedUniqueIndex(byNameLower, nameLower, i);

    for (let pos = 0; pos <= haystack.length - 3; pos++) {
      pushSortedUniqueIndex(trigrams, haystack.slice(pos, pos + 3), i);
    }
  }

  const index: ServicePointSearchIndex = {
    servicePointsRef: servicePoints,
    length: count,
    orderedPoints,
    haystacks,
    namesLower,
    byNameLower,
    trigrams,
    bigrams: null,
  };
  servicePointSearchIndexCache.set(datasets, index);
  return index;
}

function getServicePointBigrams(index: ServicePointSearchIndex): Map<string, number[]> {
  if (index.bigrams) return index.bigrams;
  const bigrams = new Map<string, number[]>();
  const { haystacks } = index;
  for (let i = 0; i < haystacks.length; i++) {
    const haystack = haystacks[i];
    if (!haystack) continue;
    for (let pos = 0; pos <= haystack.length - 2; pos++) {
      pushSortedUniqueIndex(bigrams, haystack.slice(pos, pos + 2), i);
    }
  }
  index.bigrams = bigrams;
  return bigrams;
}

function binarySearchNumber(sorted: readonly number[], target: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = sorted[mid];
    if (value === undefined) return false;
    if (value === target) return true;
    if (value < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function intersectSortedIndices(a: readonly number[], b: readonly number[]): number[] {
  const smaller = a.length <= b.length ? a : b;
  const larger = a.length <= b.length ? b : a;
  const result: number[] = [];
  if (larger.length > smaller.length * 8) {
    for (const value of smaller) {
      if (binarySearchNumber(larger, value)) result.push(value);
    }
    return result;
  }
  let i = 0;
  let j = 0;
  while (i < smaller.length && j < larger.length) {
    const av = smaller[i];
    const bv = larger[j];
    if (av === undefined || bv === undefined) break;
    if (av === bv) {
      result.push(av);
      i++;
      j++;
    } else if (av < bv) {
      i++;
    } else {
      j++;
    }
  }
  return result;
}

function searchIndexedServicePoints(
  datasets: SwissStopDatasets,
  query: string,
  limit: number,
): SwissServicePoint[] {
  const normalizedQuery = normalizeWhitespace(query);
  if (!normalizedQuery || limit === 0) return [];

  const index = getServicePointSearchIndex(datasets);
  const { orderedPoints, haystacks, byNameLower, trigrams } = index;
  const queryLower = query.toLowerCase();
  const canEarlyExit = Number.isFinite(limit) && limit > 0;

  let candidates: readonly number[] | null = null;
  if (normalizedQuery.length >= 3) {
    const lists: number[][] = [];
    const seenLists = new Set<number[]>();
    for (let pos = 0; pos <= normalizedQuery.length - 3; pos++) {
      const list = trigrams.get(normalizedQuery.slice(pos, pos + 3));
      if (!list) {
        candidates = [];
        break;
      }
      if (!seenLists.has(list)) {
        seenLists.add(list);
        lists.push(list);
      }
    }
    if (candidates === null) {
      lists.sort((a, b) => a.length - b.length);
      let current: readonly number[] = lists[0] ?? [];
      const maxIntersections = Math.min(lists.length, 3);
      for (let k = 1; k < maxIntersections && current.length > 32; k++) {
        const nextList = lists[k];
        if (!nextList) break;
        current = intersectSortedIndices(current, nextList);
        if (current.length === 0) break;
      }
      candidates = current;
    }
  } else if (normalizedQuery.length === 2) {
    candidates = getServicePointBigrams(index).get(normalizedQuery) ?? [];
  }

  const exactMatches = byNameLower.get(queryLower);
  const bucket175: SwissServicePoint[] = [];
  const bucket150: SwissServicePoint[] = [];
  const bucket75: SwissServicePoint[] = [];
  const bucket50: SwissServicePoint[] = [];
  const bucket25: SwissServicePoint[] = [];
  const exactSet = exactMatches ? new Set<number>(exactMatches) : null;

  if (exactMatches) {
    for (const idx of exactMatches) {
      const haystack = haystacks[idx];
      const sp = orderedPoints[idx];
      if (haystack === undefined || !sp) continue;
      let score = 25;
      if (haystack.startsWith(normalizedQuery)) score += 100;
      if (haystack.includes(normalizedQuery)) score += 50;
      if (score === 175) bucket175.push(sp);
      else if (score === 75) bucket75.push(sp);
      else bucket25.push(sp);
    }
    if (canEarlyExit && bucket175.length >= limit) {
      return bucket175.slice(0, limit);
    }
  }

  const candidateCount = candidates ? candidates.length : orderedPoints.length;
  for (let i = 0; i < candidateCount; i++) {
    const idx = candidates ? candidates[i] : i;
    if (idx === undefined || exactSet?.has(idx)) continue;
    const haystack = haystacks[idx];
    const sp = orderedPoints[idx];
    if (haystack === undefined || !sp || !haystack.includes(normalizedQuery)) continue;
    if (haystack.startsWith(normalizedQuery)) {
      bucket150.push(sp);
      if (canEarlyExit && bucket175.length + bucket150.length >= limit) break;
    } else if (
      !canEarlyExit ||
      bucket175.length + bucket150.length + bucket75.length + bucket50.length < limit
    ) {
      bucket50.push(sp);
    }
  }

  const combined: SwissServicePoint[] = [];
  const pushBucket = (bucket: SwissServicePoint[]) => {
    for (const sp of bucket) {
      if (canEarlyExit && combined.length >= limit) return;
      combined.push(sp);
    }
  };
  pushBucket(bucket175);
  pushBucket(bucket150);
  pushBucket(bucket75);
  pushBucket(bucket50);
  pushBucket(bucket25);
  return canEarlyExit ? combined : combined.slice(0, limit);
}

function spatialGridKey(cellLat: number, cellLng: number): number {
  return (
    (cellLat + SPATIAL_GRID_LAT_OFFSET) * SPATIAL_GRID_LNG_STRIDE +
    (cellLng + SPATIAL_GRID_LNG_OFFSET)
  );
}

function getServicePointSpatialIndex(datasets: SwissStopDatasets): ServicePointSpatialIndex {
  const servicePoints = datasets.servicePoints;
  const cached = servicePointSpatialIndexCache.get(datasets);
  if (
    cached &&
    cached.servicePointsRef === servicePoints &&
    cached.length === servicePoints.length
  ) {
    return cached;
  }

  const cells = new Map<number, number[]>();
  const overflow: number[] = [];
  for (let i = 0; i < servicePoints.length; i++) {
    const sp = servicePoints[i];
    if (!sp) continue;
    if (
      !Number.isFinite(sp.lat) ||
      !Number.isFinite(sp.lng) ||
      Math.abs(sp.lat) > 90 ||
      Math.abs(sp.lng) > 180
    ) {
      overflow.push(i);
      continue;
    }
    const cellLat = Math.floor(sp.lat / SPATIAL_GRID_CELL_DEG);
    const cellLng = Math.floor(sp.lng / SPATIAL_GRID_CELL_DEG);
    const key = spatialGridKey(cellLat, cellLng);
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }

  const index: ServicePointSpatialIndex = {
    servicePointsRef: servicePoints,
    length: servicePoints.length,
    cells,
    overflow,
  };
  servicePointSpatialIndexCache.set(datasets, index);
  return index;
}

function findIndexedNearbyServicePoints(
  datasets: SwissStopDatasets,
  lat: number,
  lng: number,
  radiusMeters: number,
  limit: number,
): SwissServicePoint[] {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Number.isNaN(radiusMeters) ||
    radiusMeters < 0 ||
    limit === 0
  ) {
    return [];
  }

  const servicePoints = datasets.servicePoints;
  const useGrid =
    Number.isFinite(radiusMeters) &&
    radiusMeters <= SPATIAL_GRID_MAX_RADIUS_METERS &&
    Math.abs(lat) < 85 &&
    Math.abs(lng) <= 180;

  if (useGrid) {
    const latDeg = radiusMeters / 110_574 + 1e-4;
    const maxAbsLatRad = (Math.min(89.9, Math.abs(lat) + latDeg) * Math.PI) / 180;
    const lngDeg = radiusMeters / (110_574 * Math.max(Math.cos(maxAbsLatRad), 0.01)) + 1e-4;
    if (lng - lngDeg >= -180 && lng + lngDeg <= 180) {
      const minLatCell = Math.floor((lat - latDeg) / SPATIAL_GRID_CELL_DEG);
      const maxLatCell = Math.floor((lat + latDeg) / SPATIAL_GRID_CELL_DEG);
      const minLngCell = Math.floor((lng - lngDeg) / SPATIAL_GRID_CELL_DEG);
      const maxLngCell = Math.floor((lng + lngDeg) / SPATIAL_GRID_CELL_DEG);
      const cellCount = (maxLatCell - minLatCell + 1) * (maxLngCell - minLngCell + 1);

      if (cellCount <= SPATIAL_GRID_MAX_CELLS) {
        const index = getServicePointSpatialIndex(datasets);
        const matches: Array<{ distance: number; index: number; servicePoint: SwissServicePoint }> =
          [];
        for (let cellLat = minLatCell; cellLat <= maxLatCell; cellLat++) {
          for (let cellLng = minLngCell; cellLng <= maxLngCell; cellLng++) {
            const bucket = index.cells.get(spatialGridKey(cellLat, cellLng));
            if (!bucket) continue;
            for (const spIndex of bucket) {
              const servicePoint = servicePoints[spIndex];
              if (!servicePoint) continue;
              const distance = haversineMeters(lat, lng, servicePoint.lat, servicePoint.lng);
              if (distance <= radiusMeters) {
                matches.push({ distance, index: spIndex, servicePoint });
              }
            }
          }
        }
        for (const spIndex of index.overflow) {
          const servicePoint = servicePoints[spIndex];
          if (!servicePoint) continue;
          const distance = haversineMeters(lat, lng, servicePoint.lat, servicePoint.lng);
          if (distance <= radiusMeters) {
            matches.push({ distance, index: spIndex, servicePoint });
          }
        }
        matches.sort((a, b) => a.distance - b.distance || a.index - b.index);
        return matches.slice(0, limit).map((entry) => entry.servicePoint);
      }
    }
  }

  const matches: Array<{ distance: number; servicePoint: SwissServicePoint }> = [];
  for (const servicePoint of servicePoints) {
    const distance = haversineMeters(lat, lng, servicePoint.lat, servicePoint.lng);
    if (distance <= radiusMeters) {
      matches.push({ distance, servicePoint });
    }
  }
  matches.sort((a, b) => a.distance - b.distance);
  return matches.slice(0, limit).map((entry) => entry.servicePoint);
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
  const occupancyZipCdCache = new WeakMap<SwissOccupancyArchive, ZipCentralDirCache>();
  // Keep the download queue across invalidations, even when archives cannot be shared.
  let archiveDownloadTail = Promise.resolve();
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
      archiveDownloadTail.then(async () => {
        if (at !== epoch || disposed || signal.aborted) return null;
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
      }),
    );
    archiveDownloadTail = pending.then(
      () => {},
      () => {},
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
    const text = await extractZipEntryTextInternal(
      archive.path,
      entryName,
      occupancyZipCdCache.get(archive),
      (cd) => occupancyZipCdCache.set(archive, cd),
    ).finally(async () => {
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
    return searchIndexedServicePoints(datasets, query, limit);
  }

  async function findSwissNearbyServicePoints(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit = 80,
  ): Promise<SwissServicePoint[]> {
    const datasets = await loadSwissStopDatasets();
    return findIndexedNearbyServicePoints(datasets, lat, lng, radiusMeters, limit);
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
