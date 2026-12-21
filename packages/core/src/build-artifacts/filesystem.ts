/** Server-local descriptor anchoring. Never accepts archive paths without component validation. */
import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  constants as C,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
export type FileIdentity = { dev: string; ino: string };
export const identity = (s: BigIntStats): FileIdentity => ({
  dev: String(s.dev),
  ino: String(s.ino),
});
export const sameInode = (a: FileIdentity, b: FileIdentity) => a.dev === b.dev && a.ino === b.ino;
/** The opened inode lost its name, distinct from an in-place edit or an unsafe file. */
export class RegularFileReplaced extends Error {
  constructor() {
    super("Regular file changed during read");
  }
}
/** How long a writer guard waits for another live holder before refusing.
 * Holders keep a guard only for a few small synchronous reads and writes
 * (single milliseconds), but a role inspecting maintenance takes them well
 * over a hundred times a second, so a contender waits for a gap rather than
 * failing at the first collision. Two seconds is hundreds of hold times, yet
 * a guard left behind by a crashed holder is still refused once it ends. */
const GUARD_WAIT_MS = 2_000;
const guardSleep = new Int32Array(new SharedArrayBuffer(4));
/** Creates a writer guard directory, waiting with a doubling delay while
 * another holder has it; refuses with the original error after the wait. */
export function acquireGuardDirectory(path: string): void {
  const deadline = Date.now() + GUARD_WAIT_MS;
  for (let delay = 1; ; delay = Math.min(delay * 2, 50)) {
    try {
      mkdirSync(path, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
    }
    // These guards protect synchronous critical sections; waiting blocks too.
    Atomics.wait(guardSleep, 0, 0, Math.min(delay, Math.max(1, deadline - Date.now())));
  }
}
function component(name: string) {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    [...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    Buffer.byteLength(name) > 255
  )
    throw Error("Unsafe filesystem component");
}
export class AnchoredDirectory {
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly anchor: string;
  private closed = false;
  constructor(
    readonly path: string,
    readonly parent?: AnchoredDirectory,
    private strict: boolean | "shared-data" = false,
    private allowSystemOwner = false,
  ) {
    if (!isAbsolute(path)) throw Error("Absolute trusted root required");
    this.fd = openSync(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    try {
      this.stat = fstatSync(this.fd, { bigint: true });
      this.anchor =
        process.platform === "linux"
          ? `/proc/self/fd/${this.fd}`
          : process.platform === "darwin"
            ? `/.vol/${this.stat.dev}/${this.stat.ino}`
            : "";
      if (
        !this.anchor ||
        !sameInode(identity(this.stat), identity(statSync(this.anchor, { bigint: true })))
      )
        throw Error("Descriptor filesystem anchoring unavailable");
      this.check();
    } catch (e) {
      closeSync(this.fd);
      throw e;
    }
  }
  check() {
    if (this.closed) throw Error("Closed directory authority");
    this.parent?.check();
    const current = fstatSync(this.fd, { bigint: true });
    const path = lstatSync(this.path, { bigint: true });
    if (
      !current.isDirectory() ||
      !path.isDirectory() ||
      (current.uid !== BigInt(process.getuid?.() ?? -1) &&
        !(this.allowSystemOwner && current.uid === 0n)) ||
      // The service data mount may be 0775. Control records still require private directories.
      (current.mode &
        BigInt(this.strict === "shared-data" ? 0o002 : this.strict ? 0o077 : 0o022)) !==
        0n ||
      !sameInode(identity(this.stat), identity(current)) ||
      !sameInode(identity(current), identity(path))
    )
      throw Error("Directory authority changed or unsafe");
  }
  /** The anchored path of one component directly below this directory. */
  name(name: string) {
    component(name);
    this.check();
    const path = resolve(this.anchor, name);
    const below = relative(this.anchor, path);
    if (below === ".." || below.startsWith("../") || isAbsolute(below) || below !== name)
      throw Error("Unsafe filesystem component");
    return path;
  }
  directory(name: string, create = false, strict = this.strict): AnchoredDirectory {
    const path = this.name(name);
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 });
        fsyncSync(this.fd);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    return new AnchoredDirectory(path, this, strict);
  }
  /** Resolve the parents of a dataset without crossing symlinks. Use the name only inside the callback. */
  withParent<T>(parts: readonly string[], action: (path: string) => T): T {
    const [first, ...rest] = parts;
    if (!first) throw Error("Missing dataset path");
    if (!rest.length) return action(this.name(first));
    const child = this.directory(first);
    try {
      return child.withParent(rest, action);
    } finally {
      child.close();
    }
  }
  list() {
    this.check();
    return readdirSync(this.anchor);
  }
  listBounded(maximum: number): string[] {
    this.check();
    const dir = opendirSync(this.anchor);
    const names: string[] = [];
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (names.length >= maximum) throw Error("Authority directory capacity exceeded");
        names.push(entry.name);
      }
      return names;
    } finally {
      dir.closeSync();
    }
  }
  hasEntries(): boolean {
    this.check();
    const dir = opendirSync(this.anchor);
    try {
      return dir.readSync() !== null;
    } finally {
      dir.closeSync();
    }
  }
  read(name: string, maximum: number, privateMode = true): Buffer {
    const path = this.name(name);
    const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (
        !before.isFile() ||
        before.nlink > 1n ||
        before.uid !== BigInt(process.getuid?.() ?? -1) ||
        (before.mode & BigInt(privateMode ? 0o077 : 0o022)) !== 0n ||
        before.size > BigInt(maximum)
      )
        throw Error("Unsafe or oversized regular file");
      // An atomic rename after open can detach the old inode before even this first stat.
      if (before.nlink === 0n) throw new RegularFileReplaced();
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let count = 0;
      while (count < buffer.length) {
        const n = readSync(fd, buffer, count, buffer.length - count, null);
        if (!n) break;
        count += n;
      }
      const bytes = buffer.subarray(0, count);
      const after = fstatSync(fd, { bigint: true });
      if (
        after.nlink === 0n ||
        !sameInode(identity(before), identity(lstatSync(path, { bigint: true })))
      )
        throw new RegularFileReplaced();
      if (
        BigInt(bytes.length) !== before.size ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      )
        throw Error("Regular file changed during read");
      this.check();
      return bytes;
    } finally {
      closeSync(fd);
    }
  }
  fileIdentity(name: string, privateMode = true): FileIdentity {
    const path = this.name(name);
    const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      const value = fstatSync(fd, { bigint: true });
      if (
        !value.isFile() ||
        value.nlink !== 1n ||
        value.uid !== BigInt(process.getuid?.() ?? -1) ||
        (value.mode & BigInt(privateMode ? 0o077 : 0o022)) !== 0n ||
        !sameInode(identity(value), identity(lstatSync(path, { bigint: true })))
      )
        throw Error("Unsafe retained record inode");
      return identity(value);
    } finally {
      closeSync(fd);
    }
  }
  write(
    name: string,
    bytes: string | Buffer,
    exclusive = false,
    beforePublish?: (inode: FileIdentity) => void,
  ) {
    const target = this.name(name);
    const temporary = exclusive ? name : `.write-${randomUUID()}`;
    const path = this.name(temporary);
    const fd = openSync(path, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    const expected = identity(fstatSync(fd, { bigint: true }));
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        beforePublish?.(expected);
        this.check();
      } finally {
        closeSync(fd);
      }
      if (!exclusive) renameSync(path, target);
      fsyncSync(this.fd);
    } catch (error) {
      // Only remove this call's unpublished temporary inode. Published or
      // exclusive evidence, and unexplained replacements, remain fenced.
      if (!exclusive) {
        try {
          const current = lstatSync(path, { bigint: true });
          if (!current.isFile() || current.nlink !== 1n || !sameInode(identity(current), expected))
            throw Error("Refusing replaced authority temporary");
          unlinkSync(path);
          fsyncSync(this.fd);
        } catch (cleanup) {
          if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT")
            throw new AggregateError([error, cleanup], "Authority write requires recovery");
        }
      }
      throw error;
    }
  }
  removeFile(name: string) {
    unlinkSync(this.name(name));
    fsyncSync(this.fd);
  }
  removeDirectory(name: string, expected: FileIdentity) {
    const child = this.directory(name);
    try {
      if (!sameInode(identity(child.stat), expected) || child.listBounded(1).length)
        throw Error("Refusing replaced or nonempty lock");
      rmdirSync(this.name(name));
      fsyncSync(this.fd);
    } finally {
      child.close();
    }
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      closeSync(this.fd);
    }
  }
}
export function withDirectories<T>(
  root: AnchoredDirectory,
  components: readonly string[],
  create: boolean,
  run: (parent: AnchoredDirectory) => T,
): T {
  const dirs: AnchoredDirectory[] = [];
  let current = root;
  try {
    for (const name of components) {
      current = current.directory(name, create);
      dirs.push(current);
    }
    return run(current);
  } finally {
    for (const dir of dirs.reverse()) dir.close();
  }
}
