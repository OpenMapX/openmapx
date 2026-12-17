import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { extract as extractTar, pack as packTar } from "tar-stream";
import { COMPONENT_ID_PATTERN } from "../component-id";
import { fsyncTrustedDirectory } from "../release-files";
import { agentStatePaths } from "./agent-state";
import {
  communityRecordRepository,
  readCommunityRepositoryRecord,
  verifyRecordedRepository,
} from "./community-repository-records";
import { extensionRecordsDirectory, stableExtensionRecords } from "./extension-records";
import {
  type IntegrationFileDigest,
  integrationRecordsDirectory,
  readIntegrationRecords,
} from "./integration-records";

/**
 * The extension-state component of an instance backup: the operations
 * agent's extension records and the files they vouch for, which a fresh host
 * needs beside the database dump to run its extensions again.
 *
 * `extension-state.tar.gz` is a gzip-compressed tar. Every later release's
 * `restore-instance` reads its layout, so a member never changes meaning:
 *
 * - `extensions.json`: `{ "version": 1, "extensions": [{ "id", "version" }] }`,
 *   the installed extensions as `installed_extension` listed them;
 * - `extensions/`: stable parent decisions when present, including retained data;
 * - `community/`: the community repository records, with their approved
 *   grants, and their checkouts;
 * - `custom-integrations/`: the installed integrations' files;
 * - `integrations/`: the integrations' records, with each file's SHA-256.
 *
 * Each member keeps its mode. Role password files and every other path of the
 * agent's state are left out, as are the agent's staging directories.
 */

export interface InstalledExtension {
  id: string;
  version: string;
}

/** The versions a manifest can record: 1 to 256 printable ASCII characters. */
const RECORDABLE_VERSION = /^[\x20-\x7E]{1,256}$/;
const MAX_RECORDABLE_EXTENSIONS = 512;
const EXTENSION_LIST = "extensions.json";
const EXTENSION_LIST_VERSION = 1;
const MAX_EXTENSION_LIST_BYTES = 1024 * 1024;
const MAX_ARCHIVE_MEMBERS = 1_000_000;
const MAX_MEMBER_PATH_LENGTH = 4096;
const CHANGED = "Extensions changed while the backup was written; try again";
const EXISTS = "Extension state already exists on this host";
const DIFFERS = "Extension state on this host differs from the backup; reset and start again";

interface TopDirectory {
  name: "extensions" | "community" | "custom-integrations" | "integrations";
  /** Where the agent keeps it below `infra/docker`. */
  path: (infraDir: string) => string;
  /** Entries directly inside it that are only ever in flight. */
  transient: RegExp;
  /** Entries directly inside it that are records, hashed by the change check. */
  record: RegExp;
}

const TOP_DIRECTORIES: readonly TopDirectory[] = [
  {
    name: "extensions",
    path: extensionRecordsDirectory,
    transient: /\.json\.tmp-/,
    record: /\.json$/,
  },
  {
    name: "community",
    path: (infraDir) => agentStatePaths(infraDir).community,
    transient: /^\.stage-/,
    record: /^\.repository-[a-f0-9]{16}\.json$/,
  },
  {
    name: "custom-integrations",
    path: (infraDir) => agentStatePaths(infraDir).customIntegrations,
    transient: /^\.agent-stage-/,
    record: /^$/,
  },
  {
    name: "integrations",
    path: integrationRecordsDirectory,
    transient: /^\..*\.tmp$/,
    record: /^[a-z0-9][a-z0-9-]{0,63}\.json$/,
  },
];

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Refuses an extension list the backup manifest could not record: more than
 * 512 entries, an id that is not a component id, a duplicate, or a version
 * outside 1 to 256 printable ASCII characters.
 */
export function assertRecordableExtensions(extensions: readonly InstalledExtension[]): void {
  if (extensions.length > MAX_RECORDABLE_EXTENSIONS) {
    throw new Error(
      `More than ${MAX_RECORDABLE_EXTENSIONS} extensions are installed; this backup format records at most ${MAX_RECORDABLE_EXTENSIONS}`,
    );
  }
  const seen = new Set<string>();
  for (const { id, version } of extensions) {
    if (!COMPONENT_ID_PATTERN.test(id)) {
      throw new Error(`Extension ${JSON.stringify(id)} has an id this backup format cannot record`);
    }
    if (!RECORDABLE_VERSION.test(version)) {
      throw new Error(`Extension ${id} has a version this backup format cannot record`);
    }
    if (seen.has(id)) throw new Error(`Extension ${id} is installed twice`);
    seen.add(id);
  }
}

interface TreeEntry {
  /** The archive path; a directory's ends with `/`. */
  path: string;
  type: "file" | "directory";
  mode: number;
  size: number;
  mtimeMs: number;
  /** Where it is on the host; null for a top directory the agent does not have. */
  source: string | null;
  sha256?: string;
}

/** A regular file's bytes, read without following a link. */
function readRegularFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Every entry of the directories below `infraDir`, depth first in name
 * order, without following anything. `hash` names the files whose SHA-256 is
 * taken: the records only, or every file. Refuses anything but regular files
 * and directories.
 */
function listExtensionState(infraDir: string, hash: "records" | "all"): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const walk = (top: TopDirectory, directory: string, prefix: string, depth: number) => {
    for (const name of readdirSync(directory).sort()) {
      if (depth === 0 && top.transient.test(name)) continue;
      const source = join(directory, name);
      const path = `${prefix}${name}`;
      const stats = lstatSync(source);
      const common = { mode: stats.mode & 0o777, mtimeMs: stats.mtimeMs, source };
      if (stats.isDirectory()) {
        entries.push({ path: `${path}/`, type: "directory", size: 0, ...common });
        walk(top, source, `${path}/`, depth + 1);
      } else if (stats.isFile()) {
        const hashed = hash === "all" || (depth === 0 && top.record.test(name));
        entries.push({
          path,
          type: "file",
          size: stats.size,
          ...common,
          ...(hashed ? { sha256: sha256Of(readRegularFile(source)) } : {}),
        });
      } else {
        throw new Error(
          `The extension state holds ${path}, which is not a regular file or directory`,
        );
      }
    }
  };
  for (const top of TOP_DIRECTORIES) {
    if (top.name === "extensions" && !stableExtensionRecords(infraDir).length) continue;
    const directory = top.path(infraDir);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(directory);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      entries.push({
        path: `${top.name}/`,
        type: "directory",
        mode: 0o700,
        size: 0,
        mtimeMs: 0,
        source: null,
      });
      continue;
    }
    if (!stats.isDirectory()) {
      throw new Error(
        `The extension state holds ${top.name}, which is not a regular file or directory`,
      );
    }
    entries.push({
      path: `${top.name}/`,
      type: "directory",
      mode: stats.mode & 0o777,
      size: 0,
      mtimeMs: stats.mtimeMs,
      source: directory,
    });
    walk(top, directory, `${top.name}/`, 0);
  }
  return entries;
}

/** Paths, sizes, modification times and record digests, as one digest. */
function stateDigest(entries: readonly TreeEntry[]): string {
  return sha256Of(
    Buffer.from(
      JSON.stringify(
        entries.map((entry) => [
          entry.path,
          entry.type,
          entry.mode,
          entry.size,
          entry.mtimeMs,
          entry.sha256 ?? null,
        ]),
      ),
    ),
  );
}

/**
 * Reads what the extension-state component holds and refuses what
 * `writeExtensionState` would refuse, so a backup fails before it stops any
 * service rather than after.
 */
export function checkExtensionStateSources(
  infraDir: string,
  extensions: readonly InstalledExtension[],
): void {
  assertRecordableExtensions(extensions);
  listExtensionState(infraDir, "records");
}

function addMember(
  tar: ReturnType<typeof packTar>,
  entry: TreeEntry,
  mtime: Date,
  contents?: Buffer,
): Promise<void> {
  const header = {
    name: entry.path,
    type: entry.type,
    mode: entry.mode,
    mtime,
    uid: 0,
    gid: 0,
  };
  if (entry.type === "directory" || contents !== undefined) {
    return new Promise((resolve, reject) => {
      const done = (error?: Error | null) => (error ? reject(error) : resolve());
      const bytes = contents ?? Buffer.alloc(0);
      tar.entry({ ...header, size: bytes.length }, bytes, done);
    });
  }
  // A file is streamed: the archive may be larger than memory allows.
  const fd = openSync(
    entry.source as string,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const stats = fstatSync(fd);
  if (!stats.isFile() || stats.size !== entry.size) {
    closeSync(fd);
    return Promise.reject(new Error(`${entry.path} changed while it was archived`));
  }
  return new Promise((resolve, reject) => {
    const sink = tar.entry({ ...header, size: entry.size }, (error) =>
      error ? reject(error) : resolve(),
    );
    const source = createReadStream("", { fd, autoClose: true });
    source.on("error", (error) => {
      sink.destroy(error);
      reject(error);
    });
    source.pipe(sink);
  });
}

async function writeArchive(
  outFile: string,
  list: Buffer,
  entries: readonly TreeEntry[],
  /** Runs once `outFile` exists and is this writer's own. */
  onCreated: () => void,
): Promise<void> {
  const fd = openSync(
    outFile,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  onCreated();
  try {
    fchmodSync(fd, 0o600);
    const tar = packTar();
    const written = pipeline(tar, createGzip(), createWriteStream("", { fd, autoClose: false }));
    try {
      const now = new Date();
      await addMember(
        tar,
        {
          path: EXTENSION_LIST,
          type: "file",
          mode: 0o600,
          size: list.length,
          mtimeMs: 0,
          source: null,
        },
        now,
        list,
      );
      for (const entry of entries) {
        await addMember(tar, entry, entry.source === null ? now : new Date(entry.mtimeMs));
      }
      tar.finalize();
      await written;
    } catch (error) {
      tar.destroy(error as Error);
      await written.catch(() => undefined);
      throw error;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `extension-state.tar.gz` and returns the extensions it lists, as
 * `readInstalledExtensions` reads them from `installed_extension`.
 *
 * The agent holds no lock while it changes its stores, so the copy detects
 * changes instead: it digests both trees (paths, sizes, modification times
 * and each record's SHA-256), copies, and digests again. A difference copies
 * again, up to `readAttempts` times (three by default), then fails.
 */
export async function writeExtensionState(
  infraDir: string,
  outFile: string,
  options: {
    readInstalledExtensions: () => Promise<InstalledExtension[]>;
    readAttempts?: number;
    /** Runs after each copy, before the second digest. */
    afterCopy?: () => void | Promise<void>;
  },
): Promise<{ extensions: InstalledExtension[] }> {
  const attempts = options.readAttempts ?? 3;
  const extensions = (await options.readInstalledExtensions()).map(({ id, version }) => ({
    id,
    version,
  }));
  assertRecordableExtensions(extensions);
  const list = Buffer.from(
    `${JSON.stringify({ version: EXTENSION_LIST_VERSION, extensions }, null, 2)}\n`,
  );
  // An entry removed while the trees are read counts as a change.
  const digestOrNull = () => {
    try {
      const entries = listExtensionState(infraDir, "records");
      return { entries, digest: stateDigest(entries) };
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  };
  let created = false;
  try {
    for (let attempt = 1; ; attempt += 1) {
      const before = digestOrNull();
      if (before !== null) {
        let copyError: { error: unknown } | undefined;
        try {
          await writeArchive(outFile, list, before.entries, () => {
            created = true;
          });
        } catch (error) {
          // Nothing was created, so a file at the output path is someone else's: never removed.
          if (!created) throw error;
          copyError = { error };
        }
        if (!copyError) await options.afterCopy?.();
        if (digestOrNull()?.digest === before.digest) {
          if (copyError) throw copyError.error;
          return { extensions };
        }
        rmSync(outFile, { force: true });
        created = false;
      }
      if (attempt >= attempts) throw new Error(CHANGED);
    }
  } catch (error) {
    if (created) rmSync(outFile, { force: true });
    throw error;
  }
}

function isMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}

function isMissingOrEmpty(path: string): boolean {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
  return stats.isDirectory() && readdirSync(path).length === 0;
}

/** Removes a staging tree, opening every directory first so a read-only one is no obstacle. */
function removeStaging(path: string): void {
  const open = (directory: string) => {
    chmodSync(directory, 0o700);
    for (const name of readdirSync(directory)) {
      const child = join(directory, name);
      if (lstatSync(child).isDirectory()) open(child);
    }
  };
  try {
    if (lstatSync(path).isDirectory()) open(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  rmSync(path, { recursive: true, force: true });
}

const STAGING_PREFIX = ".extension-state-";
const STAGING_LEFTOVER = /^\.extension-state-[A-Za-z0-9]{6}$/;

/**
 * Removes the staging directories a killed restore left in the agent's state
 * directory. Only a restore creates them, and restores run one at a time.
 */
function removeStagingLeftovers(stateDirectory: string): void {
  let names: string[];
  try {
    names = readdirSync(stateDirectory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    const path = join(stateDirectory, name);
    if (STAGING_LEFTOVER.test(name) && lstatSync(path).isDirectory()) removeStaging(path);
  }
}

function parseExtensionList(bytes: Buffer): InstalledExtension[] {
  const invalid = new Error(`The extension state archive's ${EXTENSION_LIST} is invalid`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid;
  }
  const value = raw as { version?: unknown; extensions?: unknown } | null;
  if (
    !value ||
    typeof value !== "object" ||
    value.version !== EXTENSION_LIST_VERSION ||
    !Array.isArray(value.extensions)
  ) {
    throw invalid;
  }
  const extensions = value.extensions.map((entry: unknown) => {
    const { id, version } = (entry ?? {}) as { id?: unknown; version?: unknown };
    if (typeof id !== "string" || typeof version !== "string") throw invalid;
    return { id, version };
  });
  assertRecordableExtensions(extensions);
  return extensions;
}

/**
 * Extracts `archive` into the agent state directory below `stagingInfra`,
 * writing every member itself. Refuses a member that is not a regular file or
 * a directory, a path that is absolute or steps out, a path outside the
 * layout or below a directory the archive did not list, and a duplicate.
 */
async function extractArchive(
  archive: string,
  stagingInfra: string,
): Promise<InstalledExtension[]> {
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error("The extension state archive must be a regular file");
  }
  mkdirSync(agentStatePaths(stagingInfra).directory, { recursive: true, mode: 0o700 });
  const source = createReadStream("", { fd, autoClose: true });
  const gunzip = createGunzip();
  const tar = extractTar();
  source.on("error", (error) => gunzip.destroy(error));
  gunzip.on("error", (error) => tar.destroy(error));
  source.pipe(gunzip).pipe(tar);

  const seen = new Set<string>();
  const directories = new Map<string, { path: string; mode: number }>();
  let list: Buffer | undefined;
  let count = 0;
  try {
    for await (const entry of tar) {
      const { name, type } = entry.header;
      const mode = (entry.header.mode ?? 0) & 0o777;
      count += 1;
      if (count > MAX_ARCHIVE_MEMBERS) {
        throw new Error("The extension state archive has too many members");
      }
      if (type !== "file" && type !== "directory") {
        throw new Error(
          `The extension state archive holds ${JSON.stringify(name)}, which is not a regular file or directory`,
        );
      }
      const path = type === "directory" && name.endsWith("/") ? name.slice(0, -1) : name;
      const components = path.split("/");
      if (
        path.length > MAX_MEMBER_PATH_LENGTH ||
        components.some(
          (component) =>
            component === "" || component === "." || component === ".." || component.includes("\0"),
        )
      ) {
        throw new Error(`The extension state archive holds an unsafe path ${JSON.stringify(name)}`);
      }
      if (seen.has(path)) {
        throw new Error(`The extension state archive holds ${JSON.stringify(name)} twice`);
      }
      seen.add(path);

      let target: string;
      if (components.length === 1) {
        const top = TOP_DIRECTORIES.find((candidate) => candidate.name === path);
        if (path === EXTENSION_LIST && type === "file") {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of entry) {
            length += (chunk as Buffer).length;
            if (length > MAX_EXTENSION_LIST_BYTES) {
              throw new Error(`The extension state archive's ${EXTENSION_LIST} is too large`);
            }
            chunks.push(chunk as Buffer);
          }
          list = Buffer.concat(chunks);
          continue;
        }
        if (!top || type !== "directory") {
          throw new Error(
            `The extension state archive holds an unknown path ${JSON.stringify(name)}`,
          );
        }
        target = top.path(stagingInfra);
      } else {
        const parent = components.slice(0, -1).join("/");
        const top = TOP_DIRECTORIES.find((candidate) => candidate.name === components[0]);
        if (!top || !directories.has(parent)) {
          throw new Error(
            `The extension state archive holds ${JSON.stringify(name)} outside a directory it lists`,
          );
        }
        target = join(top.path(stagingInfra), ...components.slice(1));
      }

      if (type === "directory") {
        mkdirSync(target, { mode: 0o700 });
        directories.set(path, { path: target, mode });
        entry.resume();
        continue;
      }
      const out = openSync(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        for await (const data of entry) {
          const chunk = data as Buffer;
          let written = 0;
          while (written < chunk.length) {
            written += writeSync(out, chunk, written, chunk.length - written);
          }
        }
        fchmodSync(out, mode);
        fsyncSync(out);
      } finally {
        closeSync(out);
      }
    }
  } finally {
    source.destroy();
  }

  if (list === undefined) throw new Error(`The extension state archive has no ${EXTENSION_LIST}`);
  for (const top of TOP_DIRECTORIES) {
    if (top.name !== "extensions" && !directories.has(top.name)) {
      throw new Error(`The extension state archive has no ${top.name}/`);
    }
  }
  // Deepest first, so a read-only directory is closed only once its contents exist.
  for (const directory of [...directories.values()].sort(
    (left, right) => right.path.length - left.path.length,
  )) {
    chmodSync(directory.path, directory.mode);
  }
  return parseExtensionList(list);
}

function fileDigest(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error("Invalid integration file");
    const hash = createHash("sha256");
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) return hash.digest("hex");
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

/** The regular files below `directory` with their SHA-256, sorted by path, or null. */
function integrationFiles(directory: string): IntegrationFileDigest[] | null {
  const files: IntegrationFileDigest[] = [];
  const walk = (path: string, prefix: string): boolean => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stats = lstatSync(child);
      if (stats.isDirectory()) {
        if (!walk(child, relative)) return false;
      } else if (stats.isFile()) {
        files.push({ path: relative, sha256: fileDigest(child) });
      } else {
        return false;
      }
    }
    return true;
  };
  try {
    if (!lstatSync(directory).isDirectory() || !walk(directory, "")) return null;
  } catch {
    return null;
  }
  return files.sort((left, right) => (left.path < right.path ? -1 : 1));
}

export function verifyIntegrationFiles(
  directory: string,
  expected: readonly IntegrationFileDigest[],
) {
  const files = integrationFiles(directory);
  return files !== null && sameFiles(expected, files);
}
function sameFiles(
  left: readonly IntegrationFileDigest[],
  right: readonly IntegrationFileDigest[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (file, index) => file.path === right[index]?.path && file.sha256 === right[index]?.sha256,
    )
  );
}

/**
 * Verifies the extracted state as the agent's readers would trust it: every
 * repository record against its checkout, every integration's files against
 * its record.
 */
function verifyExtracted(stagingInfra: string): void {
  const community = agentStatePaths(stagingInfra).community;
  for (const repository of readdirSync(community)
    .map(communityRecordRepository)
    .filter((value): value is string => value !== null)
    .sort()) {
    let record: ReturnType<typeof readCommunityRepositoryRecord>;
    try {
      record = readCommunityRepositoryRecord(community, repository);
    } catch {
      throw new Error(`Extension ${repository} does not verify: its repository record is invalid`);
    }
    if (record === null) continue;
    try {
      verifyRecordedRepository(join(community, repository), record);
    } catch {
      throw new Error(
        `Extension ${record.extensionId ?? repository} does not verify: its checkout does not match its record`,
      );
    }
  }

  let reading: ReturnType<typeof readIntegrationRecords>;
  try {
    reading = readIntegrationRecords(stagingInfra);
  } catch (error) {
    throw new Error(
      `The extension state's integration records cannot be read: ${(error as Error).message}`,
    );
  }
  const [unreadable] = reading.unreadable;
  if (unreadable !== undefined) {
    throw new Error(`Extension ${unreadable} does not verify: its integration record is invalid`);
  }
  const store = agentStatePaths(stagingInfra).customIntegrations;
  for (const [integrationId, record] of reading.records) {
    // The file lists a reader trusts, as `acceptedManifestDigests` decides.
    const accepted: IntegrationFileDigest[][] = [];
    if (record.status === "ok") accepted.push(record.files);
    // A transaction being prepared may already have swapped the files.
    if (record.pending?.phase === "prepared" && record.pending.next.status === "ok") {
      accepted.push(record.pending.next.files);
    }
    if (accepted.length === 0) continue;
    const directory = join(store, integrationId);
    // A fresh install being prepared may not have placed its files yet; nothing there is trusted.
    if (record.status !== "ok" && isMissing(directory)) continue;
    const files = integrationFiles(directory);
    if (files === null || !accepted.some((candidate) => sameFiles(candidate, files))) {
      throw new Error(
        `Extension ${record.extensionId ?? integrationId} does not verify: the files of integration ${integrationId} do not match its record`,
      );
    }
  }
}

/**
 * Whether the host's copy of each of `tops` equals the extracted one, by
 * path, type, mode and SHA-256.
 */
function sameState(stagingInfra: string, infraDir: string, tops: readonly TopDirectory[]): boolean {
  const comparable = (infra: string) =>
    JSON.stringify(
      listExtensionState(infra, "all")
        .filter((entry) => tops.some((top) => entry.path.startsWith(`${top.name}/`)))
        .map((entry) => [entry.path, entry.type, entry.mode, entry.sha256 ?? null]),
    );
  try {
    return comparable(stagingInfra) === comparable(infraDir);
  } catch {
    return false;
  }
}

/** The first difference between two extension lists, by id, or null when they list the same. */
function extensionListDifference(
  archived: readonly InstalledExtension[],
  expected: readonly InstalledExtension[],
): string | null {
  const inArchive = new Map(archived.map(({ id, version }) => [id, version]));
  const inManifest = new Map(expected.map(({ id, version }) => [id, version]));
  for (const id of [...new Set([...inArchive.keys(), ...inManifest.keys()])].sort()) {
    const archivedVersion = inArchive.get(id);
    const expectedVersion = inManifest.get(id);
    if (archivedVersion === expectedVersion) continue;
    if (archivedVersion === undefined) {
      return `the manifest lists extension ${id} ${expectedVersion}, which the archive does not`;
    }
    if (expectedVersion === undefined) {
      return `the archive lists extension ${id} ${archivedVersion}, which the manifest does not`;
    }
    return `extension ${id} is version ${archivedVersion} in the archive and ${expectedVersion} in the manifest`;
  }
  return null;
}

/** Renames the extracted `tops` into place, undoing the renames when one fails. */
function publishExtracted(
  stagingInfra: string,
  infraDir: string,
  tops: readonly TopDirectory[],
): void {
  const moved: Array<{ from: string; to: string }> = [];
  try {
    for (const top of tops) {
      const from = top.path(stagingInfra);
      const to = top.path(infraDir);
      // Only an empty directory is left in place by the caller's check.
      try {
        rmdirSync(to);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      renameSync(from, to);
      moved.push({ from, to });
    }
  } catch (error) {
    for (const { from, to } of moved.reverse()) {
      try {
        renameSync(to, from);
      } catch {
        // The staging directory is removed by the caller either way.
      }
    }
    throw error;
  }
  fsyncTrustedDirectory(agentStatePaths(infraDir).directory);
}

/**
 * Onto a host without extension state. With `allowExisting: "verify"` (a
 * resumed restore-instance), each directory the host already holds is
 * compared with the archive and a difference refuses; the missing or empty
 * ones are then put in place, so a restore killed between its renames
 * completes on resume.
 *
 * The archive is extracted into a temporary sibling in the agent's state
 * directory and verified there, every repository record with
 * `verifyRecordedRepository` and every integration file against its recorded
 * SHA-256, before anything is renamed into place; a refusal leaves nothing
 * behind. Staging directories a killed restore left are removed first.
 *
 * With `expected` (the extensions the backup's manifest lists for this
 * archive), an archive whose `extensions.json` lists others is refused,
 * naming the first difference, before anything is put in place.
 */
export async function restoreExtensionState(
  infraDir: string,
  archive: string,
  options: { allowExisting?: "verify"; expected?: readonly InstalledExtension[] } = {},
): Promise<{ extensions: InstalledExtension[] }> {
  const stateDirectory = agentStatePaths(infraDir).directory;
  removeStagingLeftovers(stateDirectory);
  const present = TOP_DIRECTORIES.filter((top) => !isMissingOrEmpty(top.path(infraDir)));
  if (present.length > 0 && options.allowExisting !== "verify") throw new Error(EXISTS);
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(stateDirectory, STAGING_PREFIX));
  try {
    const extensions = await extractArchive(archive, staging);
    if (options.expected !== undefined) {
      const difference = extensionListDifference(extensions, options.expected);
      if (difference !== null) {
        throw new Error(
          `The extension state archive does not match the backup's manifest: ${difference}`,
        );
      }
    }
    stableExtensionRecords(staging);
    verifyExtracted(staging);
    if (present.length > 0 && !sameState(staging, infraDir, present)) throw new Error(DIFFERS);
    publishExtracted(
      staging,
      infraDir,
      TOP_DIRECTORIES.filter((top) => !present.includes(top) && !isMissing(top.path(staging))),
    );
    return { extensions };
  } finally {
    removeStaging(staging);
  }
}
