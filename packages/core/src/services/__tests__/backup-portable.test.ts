import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENCRYPTED_PORTABLE_EXTENSION,
  extractPortable,
  openPortableSource,
  PORTABLE_EXTENSION,
  PortableDigestError,
  type PortableSource,
  portableLength,
  portableStream,
} from "../backup-portable";

const fixtures = join(import.meta.dirname, "fixtures", "portable");
const fixtureDir = join(fixtures, "fixture-backup");

// Frozen once released: every later release must read this portable file, and
// this writer must keep reproducing it byte for byte from `fixture-backup/`.
// Never regenerate or edit either; a change here is a new portable format.
const PORTABLE_FIXTURE_SHA256 = "9a3feb0af912f3606f2ef6bff790fd43e97b66e6f6a0da7282a680b8374e7dd0";

const BLOCK = 512;
const pad512 = (length: number) => Math.ceil(length / BLOCK) * BLOCK;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const fixtureBytes = () =>
  Buffer.from(
    readFileSync(join(fixtures, "fixture-backup.omxbackup.b64"), "utf8").replace(/\s+/g, ""),
    "base64",
  );

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    chunks.push(value);
  }
}

/** Splits the bytes into uneven chunks, so no read lines up with a block. */
function streamOf(bytes: Buffer, chunk = 700): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) controller.close();
      else {
        controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + chunk)));
        offset += chunk;
      }
    },
  });
}

interface Member {
  name: string;
  typeflag: string;
  size: number;
  start: number;
  dataStart: number;
  end: number;
}

function paxRecordsIn(data: Buffer): string[] {
  const records: string[] = [];
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.subarray(offset, space).toString("ascii"));
    records.push(data.subarray(space + 1, offset + length - 1).toString("utf8"));
    offset += length;
  }
  return records;
}

function field(block: Buffer, offset: number, width: number): string {
  const bytes = block.subarray(offset, offset + width);
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? width : end).toString("utf8");
}

function parseMembers(bytes: Buffer): Member[] {
  const members: Member[] = [];
  let offset = 0;
  while (offset + BLOCK <= bytes.length) {
    const start = offset;
    let block = bytes.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    let records: string[] = [];
    if (String.fromCharCode(block[156] ?? 0) === "x") {
      const size = Number.parseInt(field(block, 124, 12), 8);
      records = paxRecordsIn(bytes.subarray(offset + BLOCK, offset + BLOCK + size));
      offset += BLOCK + pad512(size);
      block = bytes.subarray(offset, offset + BLOCK);
    }
    const path = records.find((r) => r.startsWith("path="))?.slice(5);
    const size = records.find((r) => r.startsWith("size="))?.slice(5);
    const member = {
      name: path ?? field(block, 0, 100),
      typeflag: String.fromCharCode(block[156] ?? 0),
      size: size === undefined ? Number.parseInt(field(block, 124, 12) || "0", 8) : Number(size),
      start,
      dataStart: offset + BLOCK,
      end: 0,
    };
    member.end = member.dataStart + pad512(member.size);
    members.push(member);
    offset = member.end;
  }
  return members;
}

const tarMembers = (bytes: Buffer) => parseMembers(bytes).map((member) => member.name);

const rawManifestComponentFiles = (directory: string) =>
  (
    JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
      components: Array<{ file: string }>;
    }
  ).components.map((component) => component.file);

/** A plain ustar member, the way another tar writer might add one. */
function ustarMember(
  name: string,
  data: Buffer,
  typeflag = "0",
  linkname = "",
  declaredSize = data.length,
): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${declaredSize.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const body = Buffer.alloc(pad512(data.length));
  data.copy(body);
  return Buffer.concat([header, body]);
}

const slice = (bytes: Buffer, member: Member) => bytes.subarray(member.start, member.end);
const endOfMembers = (bytes: Buffer) => parseMembers(bytes).at(-1)?.end ?? 0;
const insertBeforeEnd = (bytes: Buffer, extra: Buffer) =>
  Buffer.concat([
    bytes.subarray(0, endOfMembers(bytes)),
    extra,
    bytes.subarray(endOfMembers(bytes)),
  ]);

function member(bytes: Buffer, index: number): Member {
  const found = parseMembers(bytes)[index];
  if (!found) throw Error(`No member ${index}`);
  return found;
}

const reorder = (bytes: Buffer) => {
  const [first, second] = [member(bytes, 0), member(bytes, 1)];
  return Buffer.concat([slice(bytes, second), slice(bytes, first), bytes.subarray(second.end)]);
};
const addMember = (name: string) => (bytes: Buffer) =>
  insertBeforeEnd(bytes, ustarMember(name, Buffer.from("not part of the backup\n")));
const addLink = (name: string, target: string) => (bytes: Buffer) =>
  insertBeforeEnd(bytes, ustarMember(name, Buffer.alloc(0), "2", target));
const flipByte = (index: number) => (bytes: Buffer) => {
  const copy = Buffer.from(bytes);
  const at = member(copy, index).dataStart + 1;
  copy[at] = (copy[at] ?? 0) ^ 0xff;
  return copy;
};
const dropMember = (index: number) => (bytes: Buffer) => {
  const dropped = member(bytes, index);
  return Buffer.concat([bytes.subarray(0, dropped.start), bytes.subarray(dropped.end)]);
};
const duplicateMember = (index: number) => (bytes: Buffer) =>
  insertBeforeEnd(bytes, Buffer.from(slice(bytes, member(bytes, index))));
const replaceLast = (replacement: (name: string) => Buffer) => (bytes: Buffer) => {
  const last = parseMembers(bytes).at(-1);
  if (!last) throw Error("No member");
  return Buffer.concat([
    bytes.subarray(0, last.start),
    replacement(last.name),
    bytes.subarray(last.end),
  ]);
};

function directoryDigest(directory: string): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(directory).sort()) {
    hash.update(`${name}\0${sha256(readFileSync(join(directory, name)))}\n`);
  }
  return hash.digest("hex");
}

function paxRecordLength(key: string, value: string): number {
  const body = Buffer.byteLength(` ${key}=${value}\n`);
  let length = body + 1;
  while (String(length).length + body !== length) length = String(length).length + body;
  return length;
}

function expectedLengthFor(source: PortableSource): number {
  const entry = (file: string, size: number) =>
    BLOCK +
    pad512(paxRecordLength("path", file) + paxRecordLength("size", String(size))) +
    BLOCK +
    pad512(size);
  return (
    entry("manifest.json", source.manifestBytes.length) +
    source.members.reduce((sum, m) => sum + entry(m.file, m.sizeBytes), 0) +
    2 * BLOCK
  );
}

let tmp: string;
let target: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "omx-portable-"));
  target = join(tmp, "imported");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function copyFixture(): string {
  const directory = join(tmp, "source");
  cpSync(fixtureDir, directory, { recursive: true });
  return directory;
}

function flipByteIn(directory: string, file: string, at: number): void {
  const bytes = readFileSync(join(directory, file));
  bytes[at] = (bytes[at] ?? 0) ^ 0xff;
  writeFileSync(join(directory, file), bytes);
}

/** A backup directory whose one database component is a sparse file of `sizeBytes`. */
function syntheticSource(components: Array<{ file: string; sizeBytes: number }>): PortableSource {
  const directory = join(tmp, "synthetic");
  // Owner-only, as the backup store creates its directories whatever the umask.
  mkdirSync(directory, { mode: 0o700 });
  const manifest = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
  manifest.components = components.map(({ file, sizeBytes }) => ({
    kind: "database",
    service: "postgis",
    volume: "openmapx-pgdata",
    file,
    sizeBytes,
    sha256: "0".repeat(64),
    postgresUser: "postgres",
    postgresDb: "openmapx",
  }));
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2), {
    mode: 0o600,
  });
  for (const { file, sizeBytes } of components) {
    writeFileSync(join(directory, file), "", { mode: 0o600 });
    truncateSync(join(directory, file), sizeBytes);
  }
  return openPortableSource(directory);
}

/** The headers of the first component, read without reading its data. */
async function firstComponentHeader(source: PortableSource): Promise<Buffer> {
  const reader = portableStream(source).getReader();
  await reader.read();
  const { value } = await reader.read();
  await reader.cancel();
  if (!value) throw Error("No component header");
  return Buffer.from(value);
}

function paxRecordsOf(headers: Buffer): string[] {
  const size = Number.parseInt(field(headers, 124, 12), 8);
  return paxRecordsIn(headers.subarray(BLOCK, BLOCK + size));
}

describe("the portable backup file", () => {
  it("names its extensions", () => {
    expect(PORTABLE_EXTENSION).toBe(".omxbackup");
    expect(ENCRYPTED_PORTABLE_EXTENSION).toBe(".omxbackup.age");
  });

  it("keeps the committed portable fixture byte for byte", () => {
    expect(sha256(fixtureBytes())).toBe(PORTABLE_FIXTURE_SHA256);
  });

  it("predicts the exact length and writes members in raw manifest order", async () => {
    const source = openPortableSource(fixtureDir);
    const bytes = await collect(portableStream(source));
    expect(bytes.length).toBe(portableLength(source));
    expect(bytes.length).toBe(expectedLengthFor(source));
    expect(tarMembers(bytes)).toEqual(["manifest.json", ...rawManifestComponentFiles(fixtureDir)]);
    expect(rawManifestComponentFiles(fixtureDir)[1]).toBe("search__index.bin");
  });

  it("matches the committed portable fixture byte for byte", async () => {
    expect(await collect(portableStream(openPortableSource(fixtureDir)))).toEqual(fixtureBytes());
  });

  it("writes a PAX header with exactly path and size, then a fixed ustar header", () => {
    const bytes = fixtureBytes();
    const manifestTime = Math.floor(Date.parse("2026-12-01T04:23:00.000Z") / 1000);
    for (const entry of parseMembers(bytes)) {
      const pax = bytes.subarray(entry.start, entry.start + BLOCK);
      expect(field(pax, 0, 100)).toBe(`PaxHeader/${entry.name}`.slice(0, 100));
      expect(String.fromCharCode(pax[156] ?? 0)).toBe("x");
      expect(paxRecordsOf(bytes.subarray(entry.start))).toEqual([
        `path=${entry.name}`,
        `size=${entry.size}`,
      ]);
      const ustar = bytes.subarray(entry.dataStart - BLOCK, entry.dataStart);
      expect(field(ustar, 0, 100)).toBe(entry.name);
      expect(entry.typeflag).toBe("0");
      expect(field(ustar, 100, 8)).toBe("0000400");
      expect(field(ustar, 108, 8)).toBe("0000000");
      expect(field(ustar, 116, 8)).toBe("0000000");
      expect(Number.parseInt(field(ustar, 136, 12), 8)).toBe(manifestTime);
      expect(field(ustar, 257, 6)).toBe("ustar");
      expect(field(ustar, 265, 32)).toBe("");
      expect(field(ustar, 297, 32)).toBe("");
    }
    expect(bytes.subarray(endOfMembers(bytes)).equals(Buffer.alloc(2 * BLOCK))).toBe(true);
  });

  const tarAvailable = spawnSync("tar", ["--version"]).status === 0;
  it.runIf(tarAvailable)(
    "stock tar lists and extracts it (skipped when no tar binary is on PATH)",
    () => {
      const file = join(tmp, `fixture-backup${PORTABLE_EXTENSION}`);
      writeFileSync(file, fixtureBytes());
      const listing = execFileSync("tar", ["-tf", file], { encoding: "utf8" });
      expect(listing.trim().split("\n")).toEqual([
        "manifest.json",
        ...rawManifestComponentFiles(fixtureDir),
      ]);
      const out = join(tmp, "stock");
      mkdirSync(out);
      execFileSync("tar", ["-xf", file, "-C", out]);
      expect(directoryDigest(out)).toBe(directoryDigest(fixtureDir));
    },
  );

  it("carries sizes above 8 GiB in the PAX header", async () => {
    const size = 9 * 1024 ** 3;
    const source = syntheticSource([{ file: "postgis__openmapx-pgdata.dump", sizeBytes: size }]);
    expect(portableLength(source)).toBe(expectedLengthFor(source));
    const headers = await firstComponentHeader(source);
    expect(paxRecordsOf(headers)).toContain(`size=${size}`);
    const ustar = headers.subarray(headers.length - BLOCK);
    expect(field(ustar, 124, 12)).toBe("00000000000");
  });

  it("errors before the last block of a component whose digest changed", async () => {
    const dir = copyFixture();
    const file = "postgis__openmapx-pgdata.dump";
    flipByteIn(dir, file, 3);
    const reader = portableStream(openPortableSource(dir)).getReader();
    let emitted = 0;
    let failure: unknown;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        emitted += value.length;
      }
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(PortableDigestError);
    expect((failure as PortableDigestError).file).toBe(file);
    expect((failure as Error).message).toBe(`Component ${file} does not match its manifest digest`);
    const size = statSync(join(dir, file)).size;
    const emittedForFile = emitted - member(fixtureBytes(), 1).dataStart;
    expect(emittedForFile).toBeLessThan(size);
    expect(emittedForFile).toBe(Math.floor(size / BLOCK) * BLOCK);
  });

  it("errors on a component longer or shorter than recorded", async () => {
    const longer = copyFixture();
    writeFileSync(join(longer, "recovery-kit.tar"), "x".repeat(4096));
    await expect(collect(portableStream(openPortableSource(longer)))).rejects.toThrow(
      "Component recovery-kit.tar does not match its manifest digest",
    );
    rmSync(longer, { recursive: true });
    const shorter = copyFixture();
    writeFileSync(join(shorter, "recovery-kit.tar"), "x");
    await expect(collect(portableStream(openPortableSource(shorter)))).rejects.toThrow(
      "Component recovery-kit.tar does not match its manifest digest",
    );
  });

  it("reads nothing before the first pull", async () => {
    const dir = copyFixture();
    const stream = portableStream(openPortableSource(dir));
    rmSync(join(dir, "recovery-kit.tar"));
    await expect(collect(stream)).rejects.toThrow(/ENOENT/);
  });

  it("refuses a component that is a symbolic link", async () => {
    const dir = copyFixture();
    rmSync(join(dir, "recovery-kit.tar"));
    symlinkSync(join(fixtureDir, "recovery-kit.tar"), join(dir, "recovery-kit.tar"));
    await expect(collect(portableStream(openPortableSource(dir)))).rejects.toThrow();
  });

  it("refuses a manifest that is a symbolic link or larger than 1 MiB", () => {
    const linked = copyFixture();
    rmSync(join(linked, "manifest.json"));
    symlinkSync(join(fixtureDir, "manifest.json"), join(linked, "manifest.json"));
    expect(() => openPortableSource(linked)).toThrow();
    rmSync(linked, { recursive: true });
    const large = copyFixture();
    writeFileSync(join(large, "manifest.json"), " ".repeat(1024 * 1024 + 1));
    expect(() => openPortableSource(large)).toThrow("Unsafe or oversized regular file");
  });

  it("refuses a directory replaced at the same path after it was opened", async () => {
    const dir = copyFixture();
    const source = openPortableSource(dir);
    renameSync(dir, join(tmp, "moved"));
    cpSync(fixtureDir, dir, { recursive: true });
    await expect(collect(portableStream(source))).rejects.toThrow(
      "The backup changed after it was opened",
    );
  });

  it("refuses a source openPortableSource did not open", async () => {
    const source = { ...openPortableSource(fixtureDir) };
    await expect(collect(portableStream(source))).rejects.toThrow(
      "A portable source must come from openPortableSource",
    );
  });

  it("stops with the signal's reason when aborted", async () => {
    const controller = new AbortController();
    const reader = portableStream(openPortableSource(fixtureDir), controller.signal).getReader();
    await reader.read();
    controller.abort(new Error("download cancelled"));
    await expect(reader.read()).rejects.toThrow("download cancelled");
  });
});

describe("extractPortable", () => {
  it.each<[string, (bytes: Buffer) => Buffer, string]>([
    ["a member before the manifest", reorder, "must begin with manifest.json"],
    [
      "an extra member",
      addMember("notes.txt"),
      "holds notes.txt, which its manifest does not list",
    ],
    [
      "an unlisted symbolic link",
      addLink("env", "/etc/passwd"),
      "holds env, which its manifest does not list",
    ],
    [
      "a changed byte in a component",
      flipByte(2),
      "Component search__index.bin does not match its manifest digest",
    ],
    ["a missing component", dropMember(1), "lacks component postgis__openmapx-pgdata.dump"],
    ["a duplicate component", duplicateMember(1), "holds postgis__openmapx-pgdata.dump twice"],
    [
      "a listed component stored as a link",
      replaceLast((name) => ustarMember(name, Buffer.alloc(0), "2", "/etc/passwd")),
      "holds extension-state.tar.gz, which is not a regular file",
    ],
    [
      "a listed component stored as a directory",
      replaceLast((name) => ustarMember(name, Buffer.alloc(0), "5")),
      "holds extension-state.tar.gz, which is not a regular file",
    ],
    [
      "bytes after the end blocks",
      (bytes: Buffer) => Buffer.concat([bytes, Buffer.from("x")]),
      "has data after its end blocks",
    ],
    [
      "zero padding beyond one tar record",
      (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(18 * BLOCK + 1)]),
      "has data after its end blocks",
    ],
    [
      "a file cut before its end blocks",
      (bytes: Buffer) => bytes.subarray(0, bytes.length - 2 * BLOCK),
      "The portable backup file is truncated",
    ],
  ])("refuses %s and leaves no directory", async (_name, change, message) => {
    await expect(extractPortable(streamOf(change(fixtureBytes())), target)).rejects.toThrow(
      message,
    );
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a manifest above 1 MiB with default options before reading its body", async () => {
    const header = ustarMember("manifest.json", Buffer.alloc(0), "0", "", 1024 * 1024 + 1);
    await expect(extractPortable(streamOf(header), target)).rejects.toThrow(
      "The backup manifest is larger than 1048576 bytes",
    );
    expect(existsSync(target)).toBe(false);
  });

  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])(
    "refuses the manifest bound %s and creates no directory",
    async (maxManifestBytes) => {
      await expect(
        extractPortable(streamOf(fixtureBytes()), target, { maxManifestBytes }),
      ).rejects.toThrow("The manifest bound must be a non-negative whole number of bytes");
      expect(existsSync(target)).toBe(false);
    },
  );

  it("refuses a changed component with its digest error", async () => {
    await expect(extractPortable(streamOf(flipByte(1)(fixtureBytes())), target)).rejects.toThrow(
      "Component postgis__openmapx-pgdata.dump does not match its manifest digest",
    );
  });

  it("refuses a manifest above the bound before parsing it", async () => {
    await expect(
      extractPortable(streamOf(fixtureBytes()), target, { maxManifestBytes: 100 }),
    ).rejects.toThrow("The backup manifest is larger than 100 bytes");
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a target that exists and leaves it as it was", async () => {
    mkdirSync(target);
    writeFileSync(join(target, "kept"), "kept");
    await expect(extractPortable(streamOf(fixtureBytes()), target)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(join(target, "kept"), "utf8")).toBe("kept");
  });

  it("round-trips into a directory equal to the source and returns the manifest digest", async () => {
    const { manifest, manifestSha256 } = await extractPortable(streamOf(fixtureBytes()), target);
    expect(directoryDigest(target)).toBe(directoryDigest(fixtureDir));
    expect(manifestSha256).toBe(sha256(readFileSync(join(fixtureDir, "manifest.json"))));
    expect(manifest.componentOrder).toEqual(rawManifestComponentFiles(fixtureDir));
    expect(manifest.foreignComponents.map((c) => c.kind)).toEqual(["search-index"]);
    expect(statSync(target).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(target))
      expect(statSync(join(target, name)).mode & 0o777, name).toBe(0o600);
  });

  it("accepts zero padding up to one tar record, as tar's record size adds", async () => {
    const padded = Buffer.concat([fixtureBytes(), Buffer.alloc(18 * BLOCK)]);
    await extractPortable(streamOf(padded, 4096), target);
    expect(directoryDigest(target)).toBe(directoryDigest(fixtureDir));
  });

  it("reads what its own writer streams for a copied backup", async () => {
    const source = openPortableSource(copyFixture());
    await extractPortable(portableStream(source), target);
    expect(directoryDigest(target)).toBe(directoryDigest(fixtureDir));
  });
});
