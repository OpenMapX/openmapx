import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  read,
  readSync,
  statSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const MAX_PATH_COMPONENTS = 16;
const MAX_COMPONENT_BYTES = 255;
const MAX_SUPPORTED_READ_BYTES = 16 * 1024 * 1024;
const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export interface DescriptorReadHooks {
  descriptorOpened?(descriptor: number): void;
  afterRootOpen?(): void;
  afterDirectoryOpen?(input: { index: number; name: string }): void;
  afterFileOpen?(): void;
  afterRead?(): void;
  afterDirectoryRead?(): void;
}

export interface DescriptorDirectoryEntry {
  name: string;
  type: "directory" | "file" | "symlink" | "other";
}

/**
 * Entries must still be this user's own, with one link for files, without
 * other write, and are opened without following links; only the group write
 * bit is not required to be clear.
 */
export interface DescriptorWriteModeOption {
  allowGroupWritable?: boolean;
}

export interface DescriptorReadOptions extends DescriptorWriteModeOption {
  maximumBytes: number;
  minimumBytes?: number;
  descriptorAnchorRoot?: string;
  hooks?: DescriptorReadHooks;
}

export interface DescriptorHashOptions {
  maximumBytes: number;
  expectedBytes?: number;
  expectedSha256?: string;
  descriptorAnchorRoot?: string;
  /** `afterRead` runs after each chunk. */
  hooks?: Pick<DescriptorReadHooks, "descriptorOpened" | "afterRead">;
}

const HASH_CHUNK_BYTES = 1024 * 1024;

interface OpenedEntry {
  descriptor: number;
  identity: BigIntStats;
  pathname: string;
  kind: "directory" | "file";
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/**
 * Whether an entry's write modes are acceptable: no group or other write, or,
 * under an anchor whose writers share this user's uid by design (the data
 * directory data-manager writes), no other write. A umask of 002 leaves only
 * the group bit; an entry anyone can write is still refused.
 */
function writeModeAllowed(stat: BigIntStats, allowGroupWritable: boolean): boolean {
  return (stat.mode & (allowGroupWritable ? 0o002n : 0o022n)) === 0n;
}

function safeDirectory(
  stat: BigIntStats,
  expectedUid: bigint,
  allowGroupWritable = false,
): boolean {
  return (
    stat.isDirectory() &&
    stat.uid === expectedUid &&
    stat.nlink >= 1n &&
    writeModeAllowed(stat, allowGroupWritable)
  );
}

/**
 * An anchor directory: this user's own, not merely consistent with itself, so
 * one another account put in its place is refused.
 */
function safeRoot(stat: BigIntStats, allowGroupWritable = false): boolean {
  const owner = process.geteuid?.();
  return safeDirectory(stat, owner === undefined ? stat.uid : BigInt(owner), allowGroupWritable);
}

function safeFile(
  stat: BigIntStats,
  expectedUid: bigint,
  minimumBytes: number,
  maximumBytes: number,
  allowGroupWritable = false,
): boolean {
  return (
    stat.isFile() &&
    stat.uid === expectedUid &&
    stat.nlink === 1n &&
    writeModeAllowed(stat, allowGroupWritable) &&
    stat.size >= BigInt(minimumBytes) &&
    stat.size <= BigInt(maximumBytes)
  );
}

function anchoredPath(anchorRoot: string, descriptor: number, name: string): string {
  return join(anchorRoot, String(descriptor), name);
}

function readExact(descriptor: number, size: number): Buffer {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(descriptor, buffer, offset, size - offset, offset);
    if (count < 1) throw new Error("short read");
    offset += count;
  }
  const extra = Buffer.alloc(1);
  if (readSync(descriptor, extra, 0, 1, size) !== 0) throw new Error("file grew");
  return buffer;
}

/**
 * Read a fixed relative file without ever reopening a caller-controlled path.
 * Linux production must expose `/proc/self/fd`; other platforms use their
 * equivalent `/dev/fd` only for development and tests.
 */
export function readDescriptorAnchoredUtf8(
  rootDir: string,
  components: readonly string[],
  options: DescriptorReadOptions,
): string {
  const opened: OpenedEntry[] = [];
  const descriptors: number[] = [];
  try {
    const shared = options.allowGroupWritable === true;
    const minimumBytes = options.minimumBytes ?? 0;
    const filename = components.at(-1);
    if (
      !isAbsolute(rootDir) ||
      filename === undefined ||
      components.length > MAX_PATH_COMPONENTS ||
      components.some(
        (component) =>
          !SAFE_COMPONENT.test(component) ||
          Buffer.byteLength(component, "utf8") > MAX_COMPONENT_BYTES,
      ) ||
      !Number.isInteger(minimumBytes) ||
      minimumBytes < 0 ||
      !Number.isInteger(options.maximumBytes) ||
      options.maximumBytes < minimumBytes ||
      options.maximumBytes > MAX_SUPPORTED_READ_BYTES
    ) {
      throw new Error("invalid descriptor read request");
    }
    const descriptorAnchorRoot = options.descriptorAnchorRoot ?? "/proc/self/fd";
    if (!statSync(descriptorAnchorRoot).isDirectory())
      throw new Error("descriptor anchor unavailable");

    const rootDescriptor = openSync(
      rootDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    descriptors.push(rootDescriptor);
    const rootIdentity = fstatSync(rootDescriptor, { bigint: true });
    if (!safeRoot(rootIdentity, shared)) throw new Error("unsafe root");
    opened.push({
      descriptor: rootDescriptor,
      identity: rootIdentity,
      pathname: rootDir,
      kind: "directory",
    });
    options.hooks?.descriptorOpened?.(rootDescriptor);
    options.hooks?.afterRootOpen?.();

    const expectedUid = rootIdentity.uid;
    let parentDescriptor = rootDescriptor;
    for (const [index, name] of components.slice(0, -1).entries()) {
      const pathname = anchoredPath(descriptorAnchorRoot, parentDescriptor, name);
      const descriptor = openSync(
        pathname,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      descriptors.push(descriptor);
      const identity = fstatSync(descriptor, { bigint: true });
      if (!safeDirectory(identity, expectedUid, shared)) throw new Error("unsafe directory");
      opened.push({ descriptor, identity, pathname, kind: "directory" });
      options.hooks?.descriptorOpened?.(descriptor);
      options.hooks?.afterDirectoryOpen?.({ index, name });
      parentDescriptor = descriptor;
    }

    const pathname = anchoredPath(descriptorAnchorRoot, parentDescriptor, filename);
    const descriptor = openSync(
      pathname,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    descriptors.push(descriptor);
    const identity = fstatSync(descriptor, { bigint: true });
    if (!safeFile(identity, expectedUid, minimumBytes, options.maximumBytes, shared)) {
      throw new Error("unsafe file");
    }
    opened.push({ descriptor, identity, pathname, kind: "file" });
    options.hooks?.descriptorOpened?.(descriptor);
    options.hooks?.afterFileOpen?.();

    const size = Number(identity.size);
    const first = readExact(descriptor, size);
    options.hooks?.afterRead?.();
    const second = readExact(descriptor, size);
    if (!first.equals(second)) throw new Error("unstable file contents");

    for (const entry of opened) {
      const descriptorIdentity = fstatSync(entry.descriptor, { bigint: true });
      const pathIdentity = lstatSync(entry.pathname, { bigint: true });
      if (
        !sameIdentity(entry.identity, descriptorIdentity) ||
        !sameIdentity(entry.identity, pathIdentity) ||
        (entry.kind === "directory"
          ? !safeDirectory(descriptorIdentity, expectedUid, shared)
          : !safeFile(descriptorIdentity, expectedUid, minimumBytes, options.maximumBytes, shared))
      ) {
        throw new Error("unstable file identity");
      }
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(first);
  } catch {
    throw new Error("Trusted file read rejected");
  } finally {
    for (const descriptor of descriptors.reverse()) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the redacted read failure while still attempting every close.
      }
    }
  }
}

/**
 * Hash one fixed relative file while it is held open.  This is intentionally
 * separate from the bounded UTF-8 reader: backup members can be multi-gigabyte
 * binary streams and must never be concatenated in memory.  The descriptor,
 * its parent chain and the directory entry are checked before and after the
 * read so a replacement/rename cannot make a previously trusted digest refer
 * to different bytes.
 */
export function hashDescriptorAnchoredFile(
  rootDir: string,
  components: readonly string[],
  options: DescriptorHashOptions,
): { sizeBytes: number; sha256: string } {
  const descriptors: number[] = [];
  try {
    const target = openHashTarget(rootDir, components, options, descriptors);
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    while (offset < target.sizeBytes) {
      const count = readSync(
        target.descriptor,
        chunk,
        0,
        Math.min(chunk.byteLength, target.sizeBytes - offset),
        offset,
      );
      if (count < 1) throw new Error("short read");
      hash.update(chunk.subarray(0, count));
      offset += count;
      options.hooks?.afterRead?.();
    }
    const extra = Buffer.alloc(1);
    if (readSync(target.descriptor, extra, 0, 1, target.sizeBytes) !== 0)
      throw new Error("file grew");
    return finishHash(target, hash.digest("hex"), options);
  } catch {
    throw new Error("Trusted file hash rejected");
  } finally {
    closeDescriptors(descriptors);
  }
}

function readAt(descriptor: number, buffer: Buffer, length: number, position: number) {
  return new Promise<number>((resolve, reject) => {
    read(descriptor, buffer, 0, length, position, (error, count) =>
      error ? reject(error) : resolve(count),
    );
  });
}

/**
 * The same anchored, identity-checked hash, read a chunk at a time off the
 * event loop, so the agent keeps answering while a large file is read. The
 * signal is checked before every chunk; once it is aborted the hash ends with
 * the signal's reason instead of a digest.
 */
export async function hashDescriptorAnchoredFileAsync(
  rootDir: string,
  components: readonly string[],
  options: DescriptorHashOptions & { signal?: AbortSignal },
): Promise<{ sizeBytes: number; sha256: string }> {
  const descriptors: number[] = [];
  try {
    options.signal?.throwIfAborted();
    const target = openHashTarget(rootDir, components, options, descriptors);
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    while (offset < target.sizeBytes) {
      options.signal?.throwIfAborted();
      const count = await readAt(
        target.descriptor,
        chunk,
        Math.min(chunk.byteLength, target.sizeBytes - offset),
        offset,
      );
      if (count < 1) throw new Error("short read");
      hash.update(chunk.subarray(0, count));
      offset += count;
      options.hooks?.afterRead?.();
    }
    options.signal?.throwIfAborted();
    const extra = Buffer.alloc(1);
    if ((await readAt(target.descriptor, extra, 1, target.sizeBytes)) !== 0)
      throw new Error("file grew");
    return finishHash(target, hash.digest("hex"), options);
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    throw new Error("Trusted file hash rejected");
  } finally {
    closeDescriptors(descriptors);
  }
}

function closeDescriptors(descriptors: number[]): void {
  for (const descriptor of descriptors.reverse()) {
    try {
      closeSync(descriptor);
    } catch {
      /* continue closing */
    }
  }
}

interface HashTarget {
  descriptor: number;
  sizeBytes: number;
  rootIdentity: BigIntStats;
  opened: OpenedEntry[];
}

/** Opens the file and its parents through descriptors and checks each; nothing is read. */
function openHashTarget(
  rootDir: string,
  components: readonly string[],
  options: DescriptorHashOptions,
  descriptors: number[],
): HashTarget {
  const opened: OpenedEntry[] = [];
  const filename = components.at(-1);
  if (
    !isAbsolute(rootDir) ||
    filename === undefined ||
    components.length > MAX_PATH_COMPONENTS ||
    components.some(
      (component) =>
        !SAFE_COMPONENT.test(component) ||
        Buffer.byteLength(component, "utf8") > MAX_COMPONENT_BYTES,
    ) ||
    !Number.isSafeInteger(options.maximumBytes) ||
    options.maximumBytes < 0 ||
    (options.expectedBytes !== undefined &&
      (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes < 0)) ||
    (options.expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(options.expectedSha256))
  ) {
    throw new Error("invalid descriptor hash request");
  }
  const anchor = options.descriptorAnchorRoot ?? "/proc/self/fd";
  if (!statSync(anchor).isDirectory()) throw new Error("descriptor anchor unavailable");
  const rootDescriptor = openSync(
    rootDir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  descriptors.push(rootDescriptor);
  const rootIdentity = fstatSync(rootDescriptor, { bigint: true });
  if (!safeRoot(rootIdentity)) throw new Error("unsafe root");
  opened.push({
    descriptor: rootDescriptor,
    identity: rootIdentity,
    pathname: rootDir,
    kind: "directory",
  });
  options.hooks?.descriptorOpened?.(rootDescriptor);
  let parentDescriptor = rootDescriptor;
  for (const name of components.slice(0, -1)) {
    const descriptor = openSync(
      anchoredPath(anchor, parentDescriptor, name),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    descriptors.push(descriptor);
    const identity = fstatSync(descriptor, { bigint: true });
    if (!safeDirectory(identity, rootIdentity.uid)) throw new Error("unsafe directory");
    opened.push({
      descriptor,
      identity,
      pathname: anchoredPath(anchor, parentDescriptor, name),
      kind: "directory",
    });
    options.hooks?.descriptorOpened?.(descriptor);
    parentDescriptor = descriptor;
  }
  const pathname = anchoredPath(anchor, parentDescriptor, filename);
  const descriptor = openSync(
    pathname,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  descriptors.push(descriptor);
  options.hooks?.descriptorOpened?.(descriptor);
  const identity = fstatSync(descriptor, { bigint: true });
  if (!safeFile(identity, rootIdentity.uid, 0, options.maximumBytes))
    throw new Error("unsafe file");
  const sizeBytes = Number(identity.size);
  if (options.expectedBytes !== undefined && options.expectedBytes !== sizeBytes)
    throw new Error("file size changed");
  opened.push({ descriptor, identity, pathname, kind: "file" });
  return { descriptor, sizeBytes, rootIdentity, opened };
}

/** Checks that nothing opened was replaced or changed while it was read, then the digest. */
function finishHash(
  target: HashTarget,
  digest: string,
  options: DescriptorHashOptions,
): { sizeBytes: number; sha256: string } {
  for (const entry of target.opened) {
    const descriptorIdentity = fstatSync(entry.descriptor, { bigint: true });
    const pathIdentity = lstatSync(entry.pathname, { bigint: true });
    if (
      !sameIdentity(entry.identity, descriptorIdentity) ||
      !sameIdentity(entry.identity, pathIdentity) ||
      (entry.kind === "directory"
        ? !safeDirectory(descriptorIdentity, target.rootIdentity.uid)
        : !safeFile(descriptorIdentity, target.rootIdentity.uid, 0, options.maximumBytes))
    )
      throw new Error("unstable file identity");
  }
  if (options.expectedSha256 !== undefined && digest !== options.expectedSha256)
    throw new Error("file digest changed");
  return { sizeBytes: target.sizeBytes, sha256: digest };
}

export function listDescriptorAnchoredDirectory(
  rootDir: string,
  components: readonly string[],
  options: DescriptorWriteModeOption & {
    maximumEntries: number;
    descriptorAnchorRoot?: string;
    hooks?: DescriptorReadHooks;
    /**
     * Entries left out of the listing, by name and type. A skipped entry is
     * neither checked nor counted toward `maximumEntries`.
     */
    skip?: (name: string, type: DescriptorDirectoryEntry["type"]) => boolean;
  },
): DescriptorDirectoryEntry[] {
  const descriptors: number[] = [];
  const opened: OpenedEntry[] = [];
  try {
    const shared = options.allowGroupWritable === true;
    if (
      !isAbsolute(rootDir) ||
      components.length > MAX_PATH_COMPONENTS ||
      components.some((component) => !SAFE_COMPONENT.test(component)) ||
      !Number.isInteger(options.maximumEntries) ||
      options.maximumEntries < 1 ||
      options.maximumEntries > 8_192
    ) {
      throw new Error("invalid descriptor directory request");
    }
    const anchor = options.descriptorAnchorRoot ?? "/proc/self/fd";
    if (!statSync(anchor).isDirectory()) throw new Error("descriptor anchor unavailable");
    const rootDescriptor = openSync(
      rootDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    descriptors.push(rootDescriptor);
    const rootIdentity = fstatSync(rootDescriptor, { bigint: true });
    if (!safeRoot(rootIdentity, shared)) throw new Error("unsafe root");
    opened.push({
      descriptor: rootDescriptor,
      identity: rootIdentity,
      pathname: rootDir,
      kind: "directory",
    });
    options.hooks?.descriptorOpened?.(rootDescriptor);
    options.hooks?.afterRootOpen?.();
    let descriptor = rootDescriptor;
    for (const [index, name] of components.entries()) {
      const pathname = anchoredPath(anchor, descriptor, name);
      descriptor = openSync(
        pathname,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      descriptors.push(descriptor);
      const identity = fstatSync(descriptor, { bigint: true });
      if (!safeDirectory(identity, rootIdentity.uid, shared)) throw new Error("unsafe directory");
      opened.push({ descriptor, identity, pathname, kind: "directory" });
      options.hooks?.descriptorOpened?.(descriptor);
      options.hooks?.afterDirectoryOpen?.({ index, name });
    }

    const directory = opendirSync(join(anchor, String(descriptor)));
    const entries: DescriptorDirectoryEntry[] = [];
    try {
      for (;;) {
        const entry = directory.readSync();
        if (!entry) break;
        const type = entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : entry.isSymbolicLink()
              ? "symlink"
              : "other";
        if (options.skip?.(entry.name, type)) continue;
        if (entries.length >= options.maximumEntries)
          throw new Error("directory entry limit exceeded");
        if (
          !SAFE_COMPONENT.test(entry.name) ||
          Buffer.byteLength(entry.name, "utf8") > MAX_COMPONENT_BYTES
        ) {
          throw new Error("unsafe directory entry");
        }
        entries.push({ name: entry.name, type });
      }
    } finally {
      directory.closeSync();
    }
    options.hooks?.afterDirectoryRead?.();
    for (const item of opened) {
      const descriptorIdentity = fstatSync(item.descriptor, { bigint: true });
      const pathIdentity = lstatSync(item.pathname, { bigint: true });
      if (
        !sameIdentity(item.identity, descriptorIdentity) ||
        !sameIdentity(item.identity, pathIdentity) ||
        !safeDirectory(descriptorIdentity, rootIdentity.uid, shared)
      ) {
        throw new Error("unstable directory identity");
      }
    }
    return entries.sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    throw new Error("Trusted directory listing rejected");
  } finally {
    for (const descriptor of descriptors.reverse()) {
      try {
        closeSync(descriptor);
      } catch {
        // Continue closing every descriptor.
      }
    }
  }
}
