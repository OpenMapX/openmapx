import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CanonicalOfflinePackageRequest, OfflinePackageBbox } from "@openmapx/core";

const PMTILES_HEADER_LENGTH = 127;
const PMTILES_ROOT_MAX_COMPRESSED_LENGTH = 16_257;
const PMTILES_MAGIC = "PMTiles";
const PMTILES_VERSION = 3;
const INTERNAL_COMPRESSION_GZIP = 2;
const TILE_COMPRESSION_NONE = 1;
const TILE_COMPRESSION_GZIP = 2;
const TILE_TYPE_MVT = 1;

export function pmtilesIdentity(stat: import("node:fs").Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":");
}

export type PmtilesPackageOptions = (
  | { sourceMbtilesPath: string; sourcePmtilesPath?: never }
  | { sourcePmtilesPath: string; sourceMbtilesPath?: never }
) & {
  sourceIdentity?: string;
  maxPackageBytes?: number;
  destinationPath: string;
  request: CanonicalOfflinePackageRequest;
};

export interface PmtilesPackageMetadata {
  byteLength: number;
  sha256: string;
  etag: string;
  bounds: OfflinePackageBbox;
  minZoom: number;
  maxZoom: number;
  tileCount: number;
  tileCompression: "none" | "gzip";
  attribution: string[];
  sourceBytesRead: number;
  destinationBytesWritten: number;
  temporaryBytesPeak: number;
}

interface PmtilesHeader {
  rootOffset: bigint;
  rootLength: bigint;
  metadataOffset: bigint;
  metadataLength: bigint;
  leafOffset: bigint;
  leafLength: bigint;
  tileDataOffset: bigint;
  tileDataLength: bigint;
  addressedTiles: bigint;
  tileEntries: bigint;
  tileContents: bigint;
  clustered: boolean;
  internalCompression: number;
  tileCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  bounds: OfflinePackageBbox;
  centerZoom: number;
  center: { longitude: number; latitude: number };
}

interface TileEntry {
  tileId: bigint;
  offset: bigint;
  length: number;
  runLength: number;
  sourceOffset?: bigint;
}

interface DirectorySections {
  root: Buffer;
  leaves: Buffer;
  leafCount: number;
}

function writeVarint(value: bigint): Buffer {
  if (value < 0n) throw new Error("PMTiles varint cannot encode a negative value");
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function readVarint(buffer: Buffer, offset: number): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  let cursor = offset;
  while (cursor < buffer.length) {
    const byte = buffer.readUInt8(cursor++);
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: cursor };
    shift += 7n;
    if (shift > 70n) throw new Error("invalid PMTiles varint");
  }
  throw new Error("truncated PMTiles varint");
}

function encodeDirectory(entries: TileEntry[]): Buffer {
  if (entries.length === 0) throw new Error("PMTiles directory cannot be empty");
  const parts: Buffer[] = [writeVarint(BigInt(entries.length))];
  let previousTileId = 0n;
  for (const entry of entries) {
    parts.push(writeVarint(entry.tileId - previousTileId));
    previousTileId = entry.tileId;
  }
  for (const entry of entries) parts.push(writeVarint(BigInt(entry.runLength)));
  for (const entry of entries) parts.push(writeVarint(BigInt(entry.length)));
  let nextByte = 0n;
  entries.forEach((entry, index) => {
    parts.push(writeVarint(index > 0 && entry.offset === nextByte ? 0n : entry.offset + 1n));
    nextByte = entry.offset + BigInt(entry.length);
  });
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

function decodeDirectory(encoded: Buffer, compression: number): TileEntry[] {
  if (compression !== INTERNAL_COMPRESSION_GZIP) {
    throw new Error(`unsupported PMTiles internal compression ${compression}`);
  }
  const buffer = gunzipSync(encoded, { maxOutputLength: 8 * 1024 * 1024 });
  let cursor = 0;
  const countResult = readVarint(buffer, cursor);
  cursor = countResult.next;
  const count = Number(countResult.value);
  if (!Number.isSafeInteger(count) || count <= 0 || count > Math.min(buffer.length / 4, 250000))
    throw new Error("invalid PMTiles directory count");

  const entries: TileEntry[] = Array.from({ length: count }, () => ({
    tileId: 0n,
    offset: 0n,
    length: 0,
    runLength: 0,
  }));
  let previousTileId = 0n;
  for (const entry of entries) {
    const result = readVarint(buffer, cursor);
    cursor = result.next;
    previousTileId += result.value;
    entry.tileId = previousTileId;
  }
  for (const entry of entries) {
    const result = readVarint(buffer, cursor);
    cursor = result.next;
    entry.runLength = Number(result.value);
  }
  for (const entry of entries) {
    const result = readVarint(buffer, cursor);
    cursor = result.next;
    entry.length = Number(result.value);
  }
  let previousOffset = 0n;
  let previousLength = 0;
  entries.forEach((entry, index) => {
    const result = readVarint(buffer, cursor);
    cursor = result.next;
    entry.offset =
      result.value === 0n && index > 0
        ? previousOffset + BigInt(previousLength)
        : result.value - 1n;
    if (
      entry.offset < 0n ||
      !Number.isSafeInteger(entry.length) ||
      entry.length <= 0 ||
      !Number.isSafeInteger(entry.runLength) ||
      (index && entry.tileId <= previousTileId)
    )
      throw Error("Invalid PMTiles directory entry");
    previousTileId = entry.tileId;
    previousOffset = entry.offset;
    previousLength = entry.length;
  });
  return entries;
}

function rotateHilbert(n: number, x: number, y: number, rx: number, ry: number): [number, number] {
  if (ry === 0) {
    if (rx === 1) {
      x = n - 1 - x;
      y = n - 1 - y;
    }
    return [y, x];
  }
  return [x, y];
}

function zxyToTileId(z: number, x: number, y: number): bigint {
  const n = 2 ** z;
  let d = 0;
  let currentX = x;
  let currentY = y;
  for (let size = n / 2; size > 0; size = Math.floor(size / 2)) {
    const rx = (currentX & size) > 0 ? 1 : 0;
    const ry = (currentY & size) > 0 ? 1 : 0;
    d += size * size * ((3 * rx) ^ ry);
    [currentX, currentY] = rotateHilbert(size, currentX, currentY, rx, ry);
  }
  return (4n ** BigInt(z) - 1n) / 3n + BigInt(d);
}

function lonToTileX(longitude: number, zoom: number): number {
  return Math.max(0, Math.min(2 ** zoom - 1, Math.floor(((longitude + 180) / 360) * 2 ** zoom)));
}

function latToTileY(latitude: number, zoom: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  const sin = Math.sin((clamped * Math.PI) / 180);
  return Math.max(
    0,
    Math.min(
      2 ** zoom - 1,
      Math.floor(((1 - Math.log((1 + sin) / (1 - sin)) / (2 * Math.PI)) / 2) * 2 ** zoom),
    ),
  );
}

function readMbtilesMetadata(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT name, value FROM metadata").all() as Array<{
    name: string;
    value: string;
  }>;
  return new Map(rows.map((row) => [row.name, String(row.value)]));
}

function declaredTileCompression(metadata: Map<string, string>): number | undefined {
  const compression = metadata.get("compression")?.toLowerCase();
  if (compression === "gzip" || compression === "gz") return TILE_COMPRESSION_GZIP;
  if (compression === "none" || compression === "") return TILE_COMPRESSION_NONE;
  if (compression === undefined) return undefined;
  throw new Error(`unsupported MBTiles tile compression ${compression}`);
}

function detectedTileCompression(tile: Buffer): number {
  return tile.length >= 2 && tile[0] === 0x1f && tile[1] === 0x8b
    ? TILE_COMPRESSION_GZIP
    : TILE_COMPRESSION_NONE;
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Error("failed to write PMTiles archive");
    offset += written;
  }
}

function copyRange(
  sourceFd: number,
  destinationFd: number,
  sourceOffset: number,
  length: number,
): void {
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, length));
  let copied = 0;
  while (copied < length) {
    const chunkLength = Math.min(buffer.length, length - copied);
    const bytesRead = readSync(sourceFd, buffer, 0, chunkLength, sourceOffset + copied);
    if (bytesRead !== chunkLength) throw new Error("truncated PMTiles tile spool");
    writeAll(destinationFd, buffer.subarray(0, bytesRead));
    copied += bytesRead;
  }
}

function metadataJson(
  metadata: Map<string, string>,
  request: CanonicalOfflinePackageRequest,
): Buffer {
  let parsed: Record<string, unknown> = {};
  const rawJson = metadata.get("json");
  if (rawJson) {
    try {
      const candidate = JSON.parse(rawJson) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      throw new Error("MBTiles json metadata is invalid");
    }
  }
  parsed.format = "pbf";
  parsed.type = "baselayer";
  parsed.version = request.source.datasetVersion;
  parsed.bounds = [
    request.effective.bbox.west,
    request.effective.bbox.south,
    request.effective.bbox.east,
    request.effective.bbox.north,
  ].join(",");
  parsed.minzoom = request.effective.minZoom;
  parsed.maxzoom = request.effective.maxZoom;
  parsed.attribution = request.source.attribution.join(" ");
  return gzipSync(Buffer.from(JSON.stringify(parsed)), { level: 9 });
}

function decodeInternal(buffer: Buffer, compression: number): Buffer {
  if (compression === TILE_COMPRESSION_NONE) return buffer;
  if (compression === INTERNAL_COMPRESSION_GZIP) return gunzipSync(buffer);
  throw new Error(`unsupported PMTiles internal compression ${compression}`);
}

function writeHeader(header: PmtilesHeader): Buffer {
  const buffer = Buffer.alloc(PMTILES_HEADER_LENGTH);
  buffer.write(PMTILES_MAGIC, 0, "ascii");
  buffer.writeUInt8(PMTILES_VERSION, 7);
  buffer.writeBigUInt64LE(header.rootOffset, 8);
  buffer.writeBigUInt64LE(header.rootLength, 16);
  buffer.writeBigUInt64LE(header.metadataOffset, 24);
  buffer.writeBigUInt64LE(header.metadataLength, 32);
  buffer.writeBigUInt64LE(header.leafOffset, 40);
  buffer.writeBigUInt64LE(header.leafLength, 48);
  buffer.writeBigUInt64LE(header.tileDataOffset, 56);
  buffer.writeBigUInt64LE(header.tileDataLength, 64);
  buffer.writeBigUInt64LE(header.addressedTiles, 72);
  buffer.writeBigUInt64LE(header.tileEntries, 80);
  buffer.writeBigUInt64LE(header.tileContents, 88);
  buffer.writeUInt8(header.clustered ? 1 : 0, 96);
  buffer.writeUInt8(header.internalCompression, 97);
  buffer.writeUInt8(header.tileCompression, 98);
  buffer.writeUInt8(header.tileType, 99);
  buffer.writeUInt8(header.minZoom, 100);
  buffer.writeUInt8(header.maxZoom, 101);
  buffer.writeInt32LE(Math.round(header.bounds.west * 10_000_000), 102);
  buffer.writeInt32LE(Math.round(header.bounds.south * 10_000_000), 106);
  buffer.writeInt32LE(Math.round(header.bounds.east * 10_000_000), 110);
  buffer.writeInt32LE(Math.round(header.bounds.north * 10_000_000), 114);
  buffer.writeUInt8(header.centerZoom, 118);
  buffer.writeInt32LE(Math.round(header.center.longitude * 10_000_000), 119);
  buffer.writeInt32LE(Math.round(header.center.latitude * 10_000_000), 123);
  return buffer;
}

function parseHeader(buffer: Buffer): PmtilesHeader {
  if (buffer.length < PMTILES_HEADER_LENGTH || buffer.toString("ascii", 0, 7) !== PMTILES_MAGIC) {
    throw new Error("invalid PMTiles magic or truncated header");
  }
  if (buffer.readUInt8(7) !== PMTILES_VERSION) throw new Error("unsupported PMTiles version");
  const readPosition = (offset: number): number => buffer.readInt32LE(offset) / 10_000_000;
  return {
    rootOffset: buffer.readBigUInt64LE(8),
    rootLength: buffer.readBigUInt64LE(16),
    metadataOffset: buffer.readBigUInt64LE(24),
    metadataLength: buffer.readBigUInt64LE(32),
    leafOffset: buffer.readBigUInt64LE(40),
    leafLength: buffer.readBigUInt64LE(48),
    tileDataOffset: buffer.readBigUInt64LE(56),
    tileDataLength: buffer.readBigUInt64LE(64),
    addressedTiles: buffer.readBigUInt64LE(72),
    tileEntries: buffer.readBigUInt64LE(80),
    tileContents: buffer.readBigUInt64LE(88),
    clustered: buffer.readUInt8(96) === 1,
    internalCompression: buffer.readUInt8(97),
    tileCompression: buffer.readUInt8(98),
    tileType: buffer.readUInt8(99),
    minZoom: buffer.readUInt8(100),
    maxZoom: buffer.readUInt8(101),
    bounds: {
      west: readPosition(102),
      south: readPosition(106),
      east: readPosition(110),
      north: readPosition(114),
    },
    centerZoom: buffer.readUInt8(118),
    center: { longitude: readPosition(119), latitude: readPosition(123) },
  };
}

function readRange(path: string, offset: bigint, length: bigint): Buffer {
  if (length > BigInt(Number.MAX_SAFE_INTEGER) || offset > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("PMTiles range exceeds JavaScript safe integer limits");
  }
  const size = Number(length);
  const buffer = Buffer.alloc(size);
  const fd = openSync(path, "r");
  try {
    const bytesRead = readSync(fd, buffer, 0, size, Number(offset));
    if (bytesRead !== size) throw new Error("truncated PMTiles range");
  } finally {
    closeSync(fd);
  }
  return buffer;
}

function readHeader(path: string): PmtilesHeader {
  return parseHeader(readRange(path, 0n, BigInt(PMTILES_HEADER_LENGTH)));
}

function buildDirectorySections(entries: TileEntry[]): DirectorySections {
  const direct = encodeDirectory(entries);
  if (direct.length <= PMTILES_ROOT_MAX_COMPRESSED_LENGTH) {
    return { root: direct, leaves: Buffer.alloc(0), leafCount: 0 };
  }

  let chunkSize = Math.max(1, Math.ceil(entries.length / 256));
  for (;;) {
    const leafDirectories: Buffer[] = [];
    const rootEntries: TileEntry[] = [];
    for (let start = 0; start < entries.length; start += chunkSize) {
      const leafEntries = entries.slice(start, start + chunkSize);
      const [firstEntry] = leafEntries;
      if (!firstEntry) break;
      const leaf = encodeDirectory(leafEntries);
      rootEntries.push({
        tileId: firstEntry.tileId,
        offset: BigInt(leafDirectories.reduce((total, current) => total + current.length, 0)),
        length: leaf.length,
        runLength: 0,
      });
      leafDirectories.push(leaf);
    }
    const root = encodeDirectory(rootEntries);
    if (root.length <= PMTILES_ROOT_MAX_COMPRESSED_LENGTH) {
      return { root, leaves: Buffer.concat(leafDirectories), leafCount: leafDirectories.length };
    }
    if (chunkSize >= entries.length) throw new Error("PMTiles root directory cannot fit in 16 KiB");
    chunkSize = Math.min(entries.length, Math.ceil(chunkSize * 1.75));
  }
}

function readDirectoryEntry(entries: TileEntry[], tileId: bigint): TileEntry | undefined {
  let low = 0,
    high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((entries[mid]?.tileId ?? -1n) <= tileId) low = mid + 1;
    else high = mid;
  }
  const entry = entries[low - 1];
  if (entry && (!entry.runLength || tileId < entry.tileId + BigInt(entry.runLength))) return entry;
  return undefined;
}

function tilePayload(tile: Buffer, compression: number): Buffer {
  if (compression === TILE_COMPRESSION_NONE) return tile;
  if (compression === TILE_COMPRESSION_GZIP) return gunzipSync(tile);
  throw new Error(`unsupported PMTiles tile compression ${compression}`);
}

export async function hashFile(path: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk: string | Buffer) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function inspectPmtiles(path: string): Promise<PmtilesPackageMetadata> {
  const header = readHeader(path);
  const metadata = JSON.parse(
    decodeInternal(
      readRange(path, header.metadataOffset, header.metadataLength),
      header.internalCompression,
    ).toString("utf8"),
  ) as { attribution?: string };
  const byteLength = statSync(path).size;
  const sha256 = await hashFile(path);
  return {
    byteLength,
    sha256,
    etag: `sha256-${sha256}`,
    bounds: header.bounds,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    tileCount: Number(header.addressedTiles),
    tileCompression: header.tileCompression === TILE_COMPRESSION_GZIP ? "gzip" : "none",
    attribution: metadata.attribution ? [metadata.attribution] : [],
    sourceBytesRead: 0,
    destinationBytesWritten: byteLength,
    temporaryBytesPeak: 0,
  };
}

export async function validatePmtilesPackage(
  path: string,
  expected: Pick<
    PmtilesPackageMetadata,
    "byteLength" | "sha256" | "bounds" | "minZoom" | "maxZoom"
  >,
): Promise<PmtilesPackageMetadata> {
  const metadata = await inspectPmtiles(path);
  if (metadata.byteLength !== expected.byteLength) throw new Error("PMTiles byte length mismatch");
  if (metadata.sha256 !== expected.sha256) throw new Error("PMTiles checksum mismatch");
  if (metadata.minZoom !== expected.minZoom || metadata.maxZoom !== expected.maxZoom) {
    throw new Error("PMTiles zoom range mismatch");
  }
  if (JSON.stringify(metadata.bounds) !== JSON.stringify(expected.bounds)) {
    throw new Error("PMTiles bounds mismatch");
  }
  return metadata;
}

// Feed the same TMS rows into the bounded offline archive writer as SQLite.
function* pmRows(
  source: ReturnType<typeof openLocalPmtiles>,
  zoom: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
) {
  for (let x = xMin; x <= xMax; x++)
    for (let y = yMin; y <= yMax; y++) {
      const data = source.readCompressed(zoom, x, y);
      if (data) yield { tile_column: x, tile_row: 2 ** zoom - 1 - y, tile_data: data };
    }
}

export async function extractPmtilesPackage(
  options: PmtilesPackageOptions,
): Promise<PmtilesPackageMetadata> {
  if (options.sourceMbtilesPath !== undefined && !existsSync(options.sourceMbtilesPath)) {
    throw new Error(`MBTiles source does not exist: ${options.sourceMbtilesPath}`);
  }
  const temporaryPath = `${options.destinationPath}.part-${randomUUID()}`;
  const tileSpoolPath = `${temporaryPath}.tiles`;
  mkdirSync(dirname(options.destinationPath), { recursive: true });
  if (existsSync(options.destinationPath)) {
    throw new Error(`PMTiles destination already exists: ${options.destinationPath}`);
  }
  let pm: ReturnType<typeof openLocalPmtiles> | undefined;
  let db: DatabaseSync | undefined;
  let tileSpoolFd: number | undefined;
  let archiveFd: number | undefined;
  try {
    let metadata: Map<string, string>;
    if (options.sourcePmtilesPath !== undefined) {
      pm = openLocalPmtiles(options.sourcePmtilesPath);
      if (options.sourceIdentity && pmtilesIdentity(pm.stat) !== options.sourceIdentity)
        throw Error("offline package source changed before extraction");
      metadata = new Map([
        ["json", JSON.stringify({ vector_layers: pm.metadata.vector_layers })],
        ["compression", pm.header.tileCompression === 2 ? "gzip" : "none"],
      ]);
    } else {
      db = new DatabaseSync(options.sourceMbtilesPath, { readOnly: true });
      metadata = readMbtilesMetadata(db);
    }
    const tileRows = db?.prepare(
      `SELECT zoom_level, tile_column, tile_row, tile_data
         FROM tiles
         WHERE zoom_level BETWEEN ? AND ?
           AND tile_column BETWEEN ? AND ?
           AND tile_row BETWEEN ? AND ?`,
    );
    const tileEntries: TileEntry[] = [];
    tileSpoolFd = openSync(tileSpoolPath, "wx+");
    let tileSpoolBytes = 0;
    let tileCompression = declaredTileCompression(metadata);
    for (
      let zoom = options.request.effective.minZoom;
      zoom <= options.request.effective.maxZoom;
      zoom++
    ) {
      const tileCount = 2 ** zoom;
      const xMin = lonToTileX(options.request.effective.bbox.west, zoom);
      const xMax = lonToTileX(options.request.effective.bbox.east, zoom);
      const yMin = latToTileY(options.request.effective.bbox.north, zoom);
      const yMax = latToTileY(options.request.effective.bbox.south, zoom);
      const tmsMin = tileCount - 1 - yMax;
      const tmsMax = tileCount - 1 - yMin;
      const rows = (
        pm
          ? pmRows(pm, zoom, xMin, xMax, yMin, yMax)
          : tileRows?.iterate(zoom, zoom, xMin, xMax, tmsMin, tmsMax)
      ) as Iterable<{
        tile_column: number;
        tile_row: number;
        tile_data: Uint8Array;
      }>;
      for (const row of rows) {
        const y = tileCount - 1 - row.tile_row;
        if (y < yMin || y > yMax) continue;
        const data = Buffer.from(row.tile_data);
        const detected = detectedTileCompression(data);
        if (tileCompression === undefined) tileCompression = detected;
        else if (tileCompression !== detected) {
          throw new Error("MBTiles contains mixed tile compression");
        }
        // Long runs of identical tiles can fit the byte quota yet consume
        // millions of directory objects before sorting. Bound both resources.
        if (
          (pm && tileEntries.length >= 1_000_000) ||
          (options.maxPackageBytes !== undefined &&
            tileSpoolBytes + data.length > options.maxPackageBytes)
        )
          throw Error("offline package extraction limit exceeded");
        tileEntries.push({
          tileId: zxyToTileId(zoom, row.tile_column, y),
          offset: 0n,
          sourceOffset: BigInt(tileSpoolBytes),
          length: data.length,
          runLength: 1,
        });
        writeAll(tileSpoolFd, data);
        tileSpoolBytes += data.length;
      }
    }
    if (tileEntries.length === 0 || tileCompression === undefined) {
      throw new Error("no tiles found for requested package coverage");
    }
    tileEntries.sort((a, b) => (a.tileId < b.tileId ? -1 : a.tileId > b.tileId ? 1 : 0));

    let tileOffset = 0n;
    for (const entry of tileEntries) {
      entry.offset = tileOffset;
      tileOffset += BigInt(entry.length);
    }
    const directories = buildDirectorySections(tileEntries);
    const metadataBuffer = metadataJson(metadata, options.request);
    const rootOffset = BigInt(PMTILES_HEADER_LENGTH);
    const metadataOffset = rootOffset + BigInt(directories.root.length);
    const leafOffset = metadataOffset + BigInt(metadataBuffer.length);
    const tileDataOffset = leafOffset + BigInt(directories.leaves.length);
    const bounds = options.request.effective.bbox;
    const header = writeHeader({
      rootOffset,
      rootLength: BigInt(directories.root.length),
      metadataOffset,
      metadataLength: BigInt(metadataBuffer.length),
      leafOffset,
      leafLength: BigInt(directories.leaves.length),
      tileDataOffset,
      tileDataLength: tileOffset,
      addressedTiles: BigInt(tileEntries.length),
      tileEntries: BigInt(tileEntries.length),
      tileContents: BigInt(tileEntries.length),
      clustered: true,
      internalCompression: INTERNAL_COMPRESSION_GZIP,
      tileCompression,
      tileType: TILE_TYPE_MVT,
      minZoom: options.request.effective.minZoom,
      maxZoom: options.request.effective.maxZoom,
      bounds,
      centerZoom: options.request.effective.minZoom,
      center: {
        longitude: (bounds.west + bounds.east) / 2,
        latitude: (bounds.south + bounds.north) / 2,
      },
    });
    if (
      options.maxPackageBytes !== undefined &&
      tileOffset + tileDataOffset > BigInt(options.maxPackageBytes)
    )
      throw Error("offline package extraction limit exceeded");
    archiveFd = openSync(temporaryPath, "wx");
    for (const section of [header, directories.root, metadataBuffer, directories.leaves]) {
      writeAll(archiveFd, section);
    }
    for (const entry of tileEntries) {
      const sourceOffset = Number(entry.sourceOffset);
      if (!Number.isSafeInteger(sourceOffset)) throw new Error("tile spool exceeds browser limits");
      copyRange(tileSpoolFd, archiveFd, sourceOffset, entry.length);
    }
    closeSync(archiveFd);
    archiveFd = undefined;
    closeSync(tileSpoolFd);
    tileSpoolFd = undefined;
    const inspected = await inspectPmtiles(temporaryPath);
    renameSync(temporaryPath, options.destinationPath);
    rmSync(tileSpoolPath, { force: true });
    return {
      ...inspected,
      attribution: options.request.source.attribution,
      sourceBytesRead: pm?.bytesRead ?? statSync(options.sourceMbtilesPath ?? "").size,
      destinationBytesWritten: inspected.byteLength,
      temporaryBytesPeak: inspected.byteLength + tileSpoolBytes,
    };
  } catch (error) {
    if (archiveFd !== undefined) closeSync(archiveFd);
    if (tileSpoolFd !== undefined) closeSync(tileSpoolFd);
    rmSync(temporaryPath, { force: true });
    rmSync(tileSpoolPath, { force: true });
    throw error;
  } finally {
    pm?.close();
    db?.close();
  }
}

export async function readPmtilesTile(
  path: string,
  zoom: number,
  x: number,
  y: number,
): Promise<Buffer | undefined> {
  const source = openLocalPmtiles(path);
  try {
    const data = source.readCompressed(zoom, x, y);
    return data && tilePayload(data, source.header.tileCompression);
  } finally {
    source.close();
  }
}

/** Pin one generation throughout an extraction, including after a rename. */
export function openLocalPmtiles(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    let bytesRead = 0;
    function read(offset: bigint, length: bigint) {
      if (
        !stat.isFile() ||
        offset < 0n ||
        length <= 0n ||
        length > 16777216n ||
        offset + length > BigInt(stat.size)
      )
        throw Error("Invalid PMTiles range");
      const buf = Buffer.alloc(Number(length));
      if (readSync(fd, buf, 0, buf.length, Number(offset)) !== buf.length)
        throw Error("Truncated PMTiles range");
      bytesRead += buf.length;
      return buf;
    }
    const header = parseHeader(read(0n, 127n));
    if (
      header.tileType !== TILE_TYPE_MVT ||
      ![1, 2].includes(header.tileCompression) ||
      header.tileDataOffset + header.tileDataLength > BigInt(stat.size)
    )
      throw Error("Unsupported or truncated PMTiles data");
    const root = decodeDirectory(
      read(header.rootOffset, header.rootLength),
      header.internalCompression,
    );
    const metadata = JSON.parse(
      gunzipSync(read(header.metadataOffset, header.metadataLength), {
        maxOutputLength: 4194304,
      }).toString(),
    ) as Record<string, unknown>;
    const leaves = new Map<bigint, TileEntry[]>();
    function readCompressed(zoom: number, x: number, y: number) {
      if (
        zoom < header.minZoom ||
        zoom > header.maxZoom ||
        x < 0 ||
        y < 0 ||
        x >= 2 ** zoom ||
        y >= 2 ** zoom
      )
        return undefined;
      const id = zxyToTileId(zoom, x, y);
      let entry = readDirectoryEntry(root, id);
      if (entry?.runLength === 0) {
        if (entry.offset + BigInt(entry.length) > header.leafLength)
          throw Error("Invalid PMTiles leaf");
        let leaf = leaves.get(entry.offset);
        if (!leaf) {
          leaf = decodeDirectory(
            read(header.leafOffset + entry.offset, BigInt(entry.length)),
            header.internalCompression,
          );
          if (leaves.size >= 4) leaves.delete(leaves.keys().next().value ?? -1n);
          leaves.set(entry.offset, leaf);
        }
        entry = readDirectoryEntry(leaf, id);
      }
      if (!entry) return undefined;
      if (!entry.runLength || entry.offset + BigInt(entry.length) > header.tileDataLength)
        throw Error("Invalid PMTiles tile");
      return read(header.tileDataOffset + entry.offset, BigInt(entry.length));
    }
    return {
      stat,
      header,
      metadata,
      readCompressed,
      get bytesRead() {
        return bytesRead;
      },
      close: () => closeSync(fd),
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
