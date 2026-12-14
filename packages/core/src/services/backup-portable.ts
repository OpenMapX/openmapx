/**
 * The portable form of a backup: one uncompressed POSIX tar whose first member
 * is `manifest.json`, followed by every component file in manifest order, all
 * at the top level, then two zero blocks. Extracting it yields exactly a local
 * backup directory. The layout is frozen: a later release must read every file
 * this one writes, and this writer must keep producing the same bytes for the
 * same backup, so each header is written here field by field rather than by a
 * general tar packer.
 */

import { createHash, type Hash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  AnchoredDirectory,
  type FileIdentity,
  identity,
  sameInode,
} from "../build-artifacts/filesystem";
import { fsyncTrustedDirectory } from "../release-files";
import {
  BACKUP_MANIFEST_MAX_BYTES,
  type BackupManifest,
  parseBackupManifest,
} from "./backup-manifest";

export const PORTABLE_EXTENSION = ".omxbackup";
export const ENCRYPTED_PORTABLE_EXTENSION = ".omxbackup.age";

const MANIFEST_FILE = "manifest.json";
const BLOCK = 512;
const READ_CHUNK = 1024 * 1024;
// The ustar size field holds 11 octal digits; larger sizes travel only in the
// PAX record, and the field then reads 0.
const USTAR_MAX_SIZE = 0o77777777777;
const MEMBER_MODE = 0o400;
// GNU tar and bsdtar pad an archive to a 20-block record; the reader accepts
// that much zero padding, counted from the start of the end blocks, and no more.
const TAR_RECORD = 20 * BLOCK;
// The directory each source's manifest was read from, so the stream opens its
// members from that same directory and not from whatever now has its path.
const sourceDirectories = new WeakMap<PortableSource, FileIdentity>();

/**
 * A backup directory opened for streaming. Only the object `openPortableSource`
 * returned can be streamed: a copy, a spread or a hand-built source is refused.
 */
export interface PortableSource {
  directory: string;
  manifestBytes: Buffer;
  manifestSha256: string;
  manifest: BackupManifest;
  /** `file` and recorded `sha256`/`sizeBytes` of every entry of the raw manifest's `components`, known and unknown kinds, in that order. */
  members: Array<{ file: string; sizeBytes: number; sha256: string }>;
}

export class PortableDigestError extends Error {
  constructor(readonly file: string) {
    super(`Component ${file} does not match its manifest digest`);
    this.name = "PortableDigestError";
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pad512(length: number): number {
  return Math.ceil(length / BLOCK) * BLOCK;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body, "utf8");
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return `${length}${body}`;
}

function paxRecords(file: string, size: number): Buffer {
  return Buffer.from(`${paxRecord("path", file)}${paxRecord("size", String(size))}`, "utf8");
}

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, width, "ascii");
}

function ustarHeader(name: string, size: number, typeflag: "0" | "x", mtime: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  const nameBytes = Buffer.from(name, "utf8").subarray(0, 100);
  nameBytes.copy(header, 0);
  writeOctal(header, 100, 8, MEMBER_MODE);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size > USTAR_MAX_SIZE ? 0 : size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** The PAX extended header, its padded records and the ustar header of one member. */
function memberHeaders(file: string, size: number, mtime: number): Buffer {
  const records = paxRecords(file, size);
  const paddedRecords = Buffer.alloc(pad512(records.length));
  records.copy(paddedRecords);
  return Buffer.concat([
    ustarHeader(`PaxHeader/${file}`, records.length, "x", mtime),
    paddedRecords,
    ustarHeader(file, size, "0", mtime),
  ]);
}

function memberLength(file: string, size: number): number {
  return BLOCK + pad512(paxRecords(file, size).length) + BLOCK + pad512(size);
}

function mtimeOf(manifest: BackupManifest): number {
  return Math.floor(Date.parse(manifest.createdAt) / 1000);
}

/** Reads manifest.json from a backup directory without following links; the bytes are streamed unchanged. */
export function openPortableSource(directory: string): PortableSource {
  const absolute = resolve(directory);
  const anchored = new AnchoredDirectory(absolute);
  let manifestBytes: Buffer;
  try {
    manifestBytes = anchored.read(MANIFEST_FILE, BACKUP_MANIFEST_MAX_BYTES, false);
  } finally {
    anchored.close();
  }
  const manifest = parseBackupManifest(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)),
    `backup ${absolute}`,
  );
  const recorded = new Map<string, { sizeBytes: number; sha256: string }>();
  for (const component of [...manifest.components, ...manifest.foreignComponents])
    recorded.set(component.file, { sizeBytes: component.sizeBytes, sha256: component.sha256 });
  const members = manifest.componentOrder.map((file) => {
    const entry = recorded.get(file);
    if (!entry) throw new Error(`Component ${file} has no recorded digest`);
    return { file, ...entry };
  });
  const source: PortableSource = {
    directory: absolute,
    manifestBytes,
    manifestSha256: sha256(manifestBytes),
    manifest,
    members,
  };
  sourceDirectories.set(source, identity(anchored.stat));
  return source;
}

// A portable archive needs a nonempty manifest and two end blocks. Even
// empty components have PAX and file headers. A finished instance includes
// the platform database, recovery kit and extension state.
const MIN_ARCHIVE_BYTES = memberLength(MANIFEST_FILE, 1) + 2 * BLOCK;
const MIN_INSTANCE_BYTES = MIN_ARCHIVE_BYTES + 3 * memberLength("component", 0);

/** A conservative floor, independent of how many other components were backed up. */
export function minimumEncryptedPortableLength(scope: string): number {
  // The smallest supported age v1 envelope has one X25519 stanza (168 bytes
  // including the header MAC), a 16-byte nonce and at least one 16-byte tag.
  return (scope === "instance" ? MIN_INSTANCE_BYTES : MIN_ARCHIVE_BYTES) + 168 + 16 + 16;
}

/** Exact byte length of the plain portable file. */
export function portableLength(source: PortableSource): number {
  let length = memberLength(MANIFEST_FILE, source.manifestBytes.length) + 2 * BLOCK;
  for (const member of source.members) length += memberLength(member.file, member.sizeBytes);
  return length;
}

async function openMember(directory: AnchoredDirectory, file: string): Promise<FileHandle> {
  const handle = await open(
    directory.name(file),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Component ${file} is not a regular file`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Streams one component's data. The block holding its last byte is kept back
 * until the whole file has matched its recorded size and digest, so a
 * consumer never receives a complete copy of a corrupt component.
 */
async function* memberData(
  handle: FileHandle,
  member: PortableSource["members"][number],
): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let count = 0;
  let held: Buffer = Buffer.alloc(0);
  for (;;) {
    const buffer = Buffer.allocUnsafe(READ_CHUNK);
    const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK, null);
    if (bytesRead === 0) break;
    count += bytesRead;
    if (count > member.sizeBytes) throw new PortableDigestError(member.file);
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    const pending = held.length ? Buffer.concat([held, chunk]) : chunk;
    const keep = count % BLOCK === 0 ? BLOCK : count % BLOCK;
    const emit = pending.length - keep;
    held = Buffer.from(pending.subarray(emit));
    if (emit > 0) yield pending.subarray(0, emit);
  }
  if (count !== member.sizeBytes || hash.digest("hex") !== member.sha256)
    throw new PortableDigestError(member.file);
  const tail = Buffer.alloc(pad512(held.length));
  held.copy(tail);
  if (tail.length) yield tail;
}

async function* portableChunks(source: PortableSource): AsyncGenerator<Uint8Array> {
  const opened = sourceDirectories.get(source);
  if (!opened) throw new Error("A portable source must come from openPortableSource");
  const mtime = mtimeOf(source.manifest);
  const directory = new AnchoredDirectory(source.directory);
  try {
    if (!sameInode(opened, identity(directory.stat)))
      throw new Error("The backup changed after it was opened");
    const manifestData = Buffer.alloc(pad512(source.manifestBytes.length));
    source.manifestBytes.copy(manifestData);
    yield Buffer.concat([
      memberHeaders(MANIFEST_FILE, source.manifestBytes.length, mtime),
      manifestData,
    ]);
    for (const member of source.members) {
      const handle = await openMember(directory, member.file);
      try {
        yield memberHeaders(member.file, member.sizeBytes, mtime);
        yield* memberData(handle, member);
      } finally {
        await handle.close();
      }
    }
  } finally {
    directory.close();
  }
  yield Buffer.alloc(2 * BLOCK);
}

/**
 * manifest.json first, then each member in `members` order; nothing is read before the first pull.
 * Accepts only the object `openPortableSource` returned, not a copy of it.
 */
export function portableStream(
  source: PortableSource,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  let chunks: AsyncGenerator<Uint8Array> | undefined;
  let onAbort: (() => void) | undefined;
  const release = () => {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    onAbort = undefined;
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (!signal) return;
        onAbort = () => {
          controller.error(signal.reason);
          release();
          void chunks?.return(undefined).catch(() => undefined);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        signal?.throwIfAborted();
        chunks ??= portableChunks(source);
        try {
          const next = await chunks.next();
          if (signal?.aborted) return;
          if (next.done) {
            release();
            controller.close();
          } else controller.enqueue(next.value);
        } catch (error) {
          release();
          throw error;
        }
      },
      async cancel() {
        release();
        await chunks?.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

class TarInput {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(input: ReadableStream<Uint8Array>) {
    this.reader = input.getReader();
  }

  private async fill(minimum: number): Promise<boolean> {
    while (this.buffer.length < minimum && !this.ended) {
      const { done, value } = await this.reader.read();
      if (done) this.ended = true;
      else if (value.length)
        this.buffer = this.buffer.length
          ? Buffer.concat([this.buffer, value])
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    return this.buffer.length >= minimum;
  }

  /** Exactly `length` bytes, or a refusal when the input ends first. */
  async take(length: number): Promise<Buffer> {
    if (!(await this.fill(length))) throw new Error("The portable backup file is truncated");
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  /** Up to `maximum` bytes as they arrive, or a refusal when the input ends first. */
  async some(maximum: number): Promise<Buffer> {
    if (!(await this.fill(1))) throw new Error("The portable backup file is truncated");
    const length = Math.min(maximum, this.buffer.length);
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  /** Whether everything left is at most `maximum` zero bytes; reads no further than that. */
  async restIsZero(maximum: number): Promise<boolean> {
    let seen = 0;
    for (;;) {
      seen += this.buffer.length;
      if (seen > maximum || this.buffer.some((byte) => byte !== 0)) return false;
      this.buffer = Buffer.alloc(0);
      if (!(await this.fill(1))) return true;
    }
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // The source already failed; there is nothing left to release.
    }
  }
}

interface TarHeader {
  name: string;
  size: number;
  typeflag: string;
}

function isZeroBlock(block: Buffer): boolean {
  return block.every((byte) => byte === 0);
}

function headerString(block: Buffer, offset: number, width: number): string {
  const field = block.subarray(offset, offset + width);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? width : end).toString("utf8");
}

function headerNumber(block: Buffer, offset: number, width: number): number {
  const field = block.subarray(offset, offset + width);
  if ((field[0] ?? 0) & 0x80) {
    let value = (field[0] ?? 0) & 0x7f;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    if (!Number.isSafeInteger(value))
      throw new Error("The portable backup file has an invalid header");
    return value;
  }
  const text = field
    .toString("ascii")
    .replace(/[\0 ]+$/, "")
    .replace(/^ +/, "");
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("The portable backup file has an invalid header");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value))
    throw new Error("The portable backup file has an invalid header");
  return value;
}

function parseUstar(block: Buffer): TarHeader {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++)
    sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
  if (headerNumber(block, 148, 8) !== sum || headerString(block, 257, 6).slice(0, 5) !== "ustar")
    throw new Error("The portable backup file has an invalid header");
  const name = headerString(block, 0, 100);
  const prefix = headerString(block, 345, 155);
  return {
    name: prefix ? `${prefix}/${name}` : name,
    size: headerNumber(block, 124, 12),
    typeflag: String.fromCharCode(block[156] ?? 0),
  };
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw new Error("The portable backup file has an invalid extended header");
    const lengthText = data.subarray(offset, space).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(lengthText))
      throw new Error("The portable backup file has an invalid extended header");
    const length = Number(lengthText);
    const record = data.subarray(space + 1, offset + length);
    if (offset + length > data.length || data[offset + length - 1] !== 0x0a)
      throw new Error("The portable backup file has an invalid extended header");
    const text = record.subarray(0, record.length - 1).toString("utf8");
    const equals = text.indexOf("=");
    if (equals <= 0) throw new Error("The portable backup file has an invalid extended header");
    records.set(text.slice(0, equals), text.slice(equals + 1));
    offset += length;
  }
  return records;
}

/** The next member's header, with PAX `path` and `size` applied, or null at the end blocks. */
async function nextMember(input: TarInput): Promise<TarHeader | null> {
  let block = await input.take(BLOCK);
  if (isZeroBlock(block)) {
    if (!isZeroBlock(await input.take(BLOCK)))
      throw new Error("The portable backup file has data after an end block");
    return null;
  }
  let header = parseUstar(block);
  if (header.typeflag !== "x") return header;
  if (header.size > 64 * 1024)
    throw new Error("The portable backup file has an oversized extended header");
  const records = parsePaxRecords((await input.take(pad512(header.size))).subarray(0, header.size));
  block = await input.take(BLOCK);
  if (isZeroBlock(block)) throw new Error("The portable backup file ends inside a member");
  header = parseUstar(block);
  if (header.typeflag === "x")
    throw new Error("The portable backup file has two extended headers for one member");
  const path = records.get("path");
  const size = records.get("size");
  if (size !== undefined) {
    if (!/^(0|[1-9][0-9]*)$/.test(size) || !Number.isSafeInteger(Number(size)))
      throw new Error("The portable backup file has an invalid extended header");
    header.size = Number(size);
  }
  if (path !== undefined) header.name = path;
  return header;
}

function assertRegular(header: TarHeader): void {
  if (header.typeflag !== "0" && header.typeflag !== "\0")
    throw new Error(`The portable backup file holds ${header.name}, which is not a regular file`);
}

async function writeMember(
  input: TarInput,
  path: string,
  size: number,
  hash?: Hash,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    let remaining = size;
    while (remaining > 0) {
      const chunk = await input.some(Math.min(remaining, READ_CHUNK));
      hash?.update(chunk);
      await handle.write(chunk);
      remaining -= chunk.length;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (pad512(size) > size) await input.take(pad512(size) - size);
}

/** Extracts into `targetDirectory` (must not exist), checks every member against the manifest; returns the parsed manifest and the SHA-256 of its bytes. */
export async function extractPortable(
  input: ReadableStream<Uint8Array>,
  targetDirectory: string,
  options: { maxManifestBytes?: number } = {},
): Promise<{ manifest: BackupManifest; manifestSha256: string }> {
  if (!isAbsolute(targetDirectory))
    throw new Error("The import directory must be an absolute path");
  const requested = options.maxManifestBytes ?? BACKUP_MANIFEST_MAX_BYTES;
  if (!Number.isSafeInteger(requested) || requested < 0)
    throw new Error("The manifest bound must be a non-negative whole number of bytes");
  const maxManifestBytes = Math.min(requested, BACKUP_MANIFEST_MAX_BYTES);
  const tar = new TarInput(input);
  try {
    mkdirSync(targetDirectory, { mode: 0o700 });
  } catch (error) {
    await tar.cancel();
    throw error;
  }
  try {
    const first = await nextMember(tar);
    if (first === null || first.name !== MANIFEST_FILE)
      throw new Error(`The portable backup file must begin with ${MANIFEST_FILE}`);
    assertRegular(first);
    if (first.size > maxManifestBytes)
      throw new Error(`The backup manifest is larger than ${maxManifestBytes} bytes`);
    const manifestBytes = Buffer.from(await tar.take(first.size));
    await tar.take(pad512(first.size) - first.size);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
    } catch {
      throw new Error("The backup manifest in the portable file is not JSON");
    }
    const manifest = parseBackupManifest(raw, "the portable backup file");
    const expected = new Map<string, { sizeBytes: number; sha256: string }>();
    for (const component of [...manifest.components, ...manifest.foreignComponents])
      expected.set(component.file, { sizeBytes: component.sizeBytes, sha256: component.sha256 });
    const manifestPath = join(targetDirectory, MANIFEST_FILE);
    const manifestHandle = openSync(
      manifestPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      let written = 0;
      while (written < manifestBytes.length) {
        written += writeSync(manifestHandle, manifestBytes, written);
      }
      fsyncSync(manifestHandle);
    } finally {
      closeSync(manifestHandle);
    }
    const seen = new Set<string>();
    for (;;) {
      const header = await nextMember(tar);
      if (header === null) break;
      const recorded = expected.get(header.name);
      if (!recorded)
        throw new Error(
          `The portable backup file holds ${header.name}, which its manifest does not list`,
        );
      if (seen.has(header.name))
        throw new Error(`The portable backup file holds ${header.name} twice`);
      seen.add(header.name);
      assertRegular(header);
      if (header.size !== recorded.sizeBytes)
        throw new Error(`Component ${header.name} does not match its manifest size`);
      const hash = createHash("sha256");
      await writeMember(tar, join(targetDirectory, header.name), header.size, hash);
      if (hash.digest("hex") !== recorded.sha256) throw new PortableDigestError(header.name);
    }
    for (const file of manifest.componentOrder)
      if (!seen.has(file)) throw new Error(`The portable backup file lacks component ${file}`);
    if (!(await tar.restIsZero(TAR_RECORD - 2 * BLOCK)))
      throw new Error("The portable backup file has data after its end blocks");
    chmodSync(targetDirectory, 0o700);
    fsyncTrustedDirectory(targetDirectory);
    return { manifest, manifestSha256: sha256(manifestBytes) };
  } catch (error) {
    await tar.cancel();
    rmSync(targetDirectory, { recursive: true, force: true });
    throw error;
  }
}
