import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { GENERATED_SECRETS_DIRNAME } from "./compose-renderer";
import {
  type CommitConfigurationOptions,
  MAX_GENERATION_BYTES,
  REVISION,
  UNSAFE,
} from "./configuration-generation-types";
import {
  CONFIGURATION_DIRECTORY,
  CONFIGURATION_GENERATION_BASE_PREFIX,
  CONFIGURATION_GENERATIONS,
  CURRENT_CONFIGURATION,
  configurationGenerationBasePath,
  GENERATED_COMPOSE_FILE,
  readConfigurationGenerationBase,
} from "./deployment";
import { releaseUpdateGenerations } from "./release-updates";
import { readGenerationServiceFiles } from "./service-file-store";

const MAX_GENERATIONS = 16;
const RETAINED_GENERATIONS = `${CONFIGURATION_DIRECTORY}/.owned-service-generations.json`;

interface GenerationRetention {
  conservative: string[];
  containers: Record<string, string[]>;
}

export async function writeDurable(
  path: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    mode,
  );
  try {
    await handle.writeFile(contents);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function sameFileObservation(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/** The local POSIX directory boundary is trusted; pin and validate the final file. */
export function readGenerationFile(
  path: string,
  before: BigIntStats,
  maximum: number,
  modes: readonly bigint[],
): { contents: Buffer; mode: bigint } {
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.uid !== BigInt(process.geteuid?.() ?? 0) ||
    !modes.includes(before.mode & 0o777n) ||
    before.size < 0n ||
    before.size > BigInt(maximum)
  ) {
    throw new Error(UNSAFE);
  }
  // NONBLOCK prevents a raced-in FIFO from blocking before fstat can reject it.
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameFileObservation(before, opened)) throw new Error(UNSAFE);
    const contents = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < contents.length) {
      const count = readSync(descriptor, contents, offset, contents.length - offset, offset);
      if (count === 0) throw new Error(UNSAFE);
      offset += count;
    }
    // Never follow growth with an unbounded allocation or read-to-EOF loop.
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, offset) !== 0) throw new Error(UNSAFE);
    const after = fstatSync(descriptor, { bigint: true });
    if (!sameFileObservation(opened, after)) throw new Error(UNSAFE);
    return { contents, mode: opened.mode & 0o777n };
  } finally {
    closeSync(descriptor);
  }
}

export function readOwnGenerationFile(path: string, modes: readonly bigint[]): string {
  return readGenerationFile(
    path,
    lstatSync(path, { bigint: true }),
    MAX_GENERATION_BYTES,
    modes,
  ).contents.toString("utf8");
}

function safeGenerationTree(path: string): { entries: number; bytes: number } {
  const owner = process.geteuid?.() ?? 0;
  const rootStats = lstatSync(path);
  if (
    !rootStats.isDirectory() ||
    rootStats.isSymbolicLink() ||
    rootStats.uid !== owner ||
    (rootStats.mode & 0o777) !== 0o700
  ) {
    throw new Error(UNSAFE);
  }
  let entries = 1;
  let bytes = 0;
  // Secret files are 0444 inside their 0700 directories (see
  // commitConfigurationGeneration); every other generated file is private.
  const visit = (directory: string, secrets: boolean) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      entries += 1;
      if (entries > 1024) throw new Error(UNSAFE);
      const child = join(directory, entry.name);
      const stats = lstatSync(child);
      if (stats.uid !== owner || stats.isSymbolicLink()) throw new Error(UNSAFE);
      if (stats.isDirectory()) {
        if ((stats.mode & 0o777) !== 0o700) throw new Error(UNSAFE);
        visit(child, secrets || (directory === path && entry.name === GENERATED_SECRETS_DIRNAME));
      } else if (stats.isFile()) {
        const modes = secrets ? [0o444] : [0o400, 0o600];
        if (stats.nlink !== 1 || !modes.includes(stats.mode & 0o777)) throw new Error(UNSAFE);
        bytes += stats.size;
      } else throw new Error(UNSAFE);
      if (bytes > MAX_GENERATION_BYTES) throw new Error(UNSAFE);
    }
  };
  visit(path, false);
  return { entries, bytes };
}

export function generationDigest(path: string): string {
  safeGenerationTree(path);
  const digest = createHash("sha256").update("openmapx-trusted-generation-v1\0");
  let entries = 1;
  let bytes = 0;
  const visit = (directory: string, prefix = "", secrets = false) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const child = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (++entries > 1024) throw new Error(UNSAFE);
      const stats = lstatSync(child, { bigint: true });
      digest
        .update(entry.isDirectory() ? "d\0" : "f\0")
        .update(relative)
        .update("\0");
      if (entry.isDirectory()) {
        if (
          !stats.isDirectory() ||
          stats.uid !== BigInt(process.geteuid?.() ?? 0) ||
          (stats.mode & 0o777n) !== 0o700n
        ) {
          throw new Error(UNSAFE);
        }
        digest.update(String(stats.mode & 0o777n)).update("\0");
        visit(
          child,
          relative,
          secrets || (directory === path && entry.name === GENERATED_SECRETS_DIRNAME),
        );
      } else {
        const { contents, mode } = readGenerationFile(
          child,
          stats,
          MAX_GENERATION_BYTES - bytes,
          secrets ? [0o444n] : [0o400n, 0o600n],
        );
        bytes += contents.length;
        digest.update(String(mode)).update("\0").update(contents).update("\0");
      }
    }
  };
  visit(path);
  return digest.digest("base64url");
}

function relativeTo(from: string, to: string): string {
  const fromParts = from === "." ? [] : from.split("/");
  const toParts = to.split("/");
  let common = 0;
  while (common < fromParts.length && fromParts[common] === toParts[common]) common += 1;
  return [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)].join("/");
}

/** The current pointer's link text: the generation, relative to the pointer's directory. */
export function pointerTarget(revisionId: string): string {
  return join(relativeTo(dirname(CURRENT_CONFIGURATION), CONFIGURATION_GENERATIONS), revisionId);
}

/** The applied generation's name, or null before the first render. */
export function currentConfigurationGeneration(infraDir: string): string | null {
  const current = join(infraDir, CURRENT_CONFIGURATION);
  let target: string;
  try {
    const stats = lstatSync(current);
    // The pointer is this user's: one swapped in by anyone else is refused.
    if (!stats.isSymbolicLink() || stats.uid !== (process.geteuid?.() ?? 0)) {
      throw new Error(UNSAFE);
    }
    target = readlinkSync(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const expected = pointerTarget("cfg1_");
  if (
    !target.startsWith(expected) ||
    !/^cfg1_[A-Za-z0-9_-]{43}$/.test(target.slice(expected.length - "cfg1_".length))
  ) {
    throw new Error(`${current} points outside ${CONFIGURATION_GENERATIONS}`);
  }
  const absolute = resolve(dirname(current), target);
  if (!absolute.startsWith(`${resolve(infraDir, CONFIGURATION_GENERATIONS)}/`)) {
    throw new Error(`${current} points outside ${CONFIGURATION_GENERATIONS}`);
  }
  safeGenerationTree(absolute);
  return basename(absolute);
}

/** The applied generation's directory, or null before the first render. */
export function appliedGenerationDirectory(infraDir: string): string | null {
  const active = currentConfigurationGeneration(infraDir);
  return active ? join(infraDir, CONFIGURATION_GENERATIONS, active) : null;
}

export function hasGenerations(infraDir: string): boolean {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  try {
    const metadata = lstatSync(generations);
    const owner = process.geteuid?.() ?? 0;
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== owner ||
      (metadata.mode & 0o777) !== 0o700
    ) {
      throw new Error(UNSAFE);
    }
    return readdirSync(generations).some((name) => REVISION.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Validate a retained generation with the same filesystem rules as the active pointer. */
export function configurationGenerationComposeFile(infraDir: string, revisionId: string): string {
  if (!REVISION.test(revisionId)) throw new Error(UNSAFE);
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  const root = lstatSync(generations);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    root.uid !== (process.geteuid?.() ?? 0) ||
    (root.mode & 0o777) !== 0o700
  )
    throw new Error(UNSAFE);
  const path = join(generations, revisionId);
  safeGenerationTree(path);
  return join(path, GENERATED_COMPOSE_FILE);
}

export function ensureConfigurationGenerationBase(infraDir: string, revisionId: string): boolean {
  try {
    readConfigurationGenerationBase(infraDir, revisionId);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  symlinkSync(`generations/${revisionId}`, configurationGenerationBasePath(infraDir, revisionId));
  readConfigurationGenerationBase(infraDir, revisionId);
  return true;
}

function readGenerationRetention(infraDir: string): GenerationRetention {
  const path = join(infraDir, RETAINED_GENERATIONS);
  try {
    const metadata = lstatSync(path, { bigint: true });
    const { contents } = readGenerationFile(path, metadata, 64 * 1024, [0o600n]);
    const raw = JSON.parse(contents.toString("utf8")) as GenerationRetention;
    if (
      !raw ||
      Object.keys(raw).sort().join(",") !== "conservative,containers" ||
      !Array.isArray(raw.conservative) ||
      !raw.containers ||
      typeof raw.containers !== "object" ||
      Array.isArray(raw.containers)
    )
      throw new Error(UNSAFE);
    const values = Object.values(raw.containers);
    if (
      Object.keys(raw.containers).length > 256 ||
      Object.keys(raw.containers).some((id) => !/^[a-f0-9]{64}$/.test(id)) ||
      values.some((ids) => !Array.isArray(ids) || ids.length > 256)
    )
      throw new Error(UNSAFE);
    const revisions = [...raw.conservative, ...values.flat()];
    if (
      revisions.length > 512 ||
      revisions.some((id) => typeof id !== "string" || !REVISION.test(id)) ||
      new Set(revisions).size > 256
    )
      throw new Error(UNSAFE);
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // No ownership observation is recorded yet. Startup and host-only
      // renders must not prune generations that running containers may use.
      const generations = join(infraDir, CONFIGURATION_GENERATIONS);
      let entries: string[];
      try {
        const stat = lstatSync(generations);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          stat.uid !== (process.geteuid?.() ?? 0) ||
          (stat.mode & 0o777) !== 0o700
        )
          throw new Error(UNSAFE);
        entries = readdirSync(generations).filter((name) => REVISION.test(name));
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT")
          return { conservative: [], containers: {} };
        throw missing;
      }
      if (entries.length > 256) throw new Error(UNSAFE);
      for (const revision of entries) configurationGenerationComposeFile(infraDir, revision);
      return { conservative: entries, containers: {} };
    }
    throw error;
  }
}

/** The generations retention keeps, or null when every generation must be kept. */
function retainedConfigurationGenerations(infraDir: string): Set<string> | null {
  const retained = readGenerationRetention(infraDir);
  const updates = releaseUpdateGenerations(infraDir);
  if (updates === null) return null;
  return new Set([
    ...retained.conservative,
    ...Object.values(retained.containers).flat(),
    ...updates,
  ]);
}

export async function retainConfigurationGenerations(
  infraDir: string,
  owned?: CommitConfigurationOptions["ownedServiceGenerations"],
  observed?: readonly string[],
): Promise<void> {
  const previous = readGenerationRetention(infraDir);
  let retained = previous;
  if (owned) {
    if (
      owned.length > 256 ||
      new Set(owned.map((entry) => entry.containerId)).size !== owned.length
    )
      throw new Error(UNSAFE);
    if (
      observed &&
      (observed.length > 256 ||
        observed.some((id) => !/^[a-f0-9]{64}$/.test(id)) ||
        new Set(observed).size !== observed.length)
    )
      throw new Error(UNSAFE);
    // A missing verified claim is not evidence of cleanup. Retain previously
    // owned IDs still observed by Docker even when their image/provenance no longer verifies.
    const containers: Record<string, string[]> = Object.fromEntries(
      Object.entries(previous.containers).filter(([id]) => !observed || observed.includes(id)),
    );
    for (const entry of owned) {
      if (
        !/^[a-f0-9]{64}$/.test(entry.containerId) ||
        entry.revisionIds.some((id) => !REVISION.test(id))
      )
        throw new Error(UNSAFE);
      // Labels on a live immutable Docker ID do not change, so the first
      // recorded generation of a container stays its generation.
      containers[entry.containerId] = previous.containers[entry.containerId] ?? [
        ...new Set(entry.revisionIds),
      ];
    }
    // Generations applied by CLI renders have no per-container attribution.
    // Only a complete empty inventory proves that conservative group is unused.
    retained = { conservative: observed?.length === 0 ? [] : previous.conservative, containers };
  } else {
    const active = currentConfigurationGeneration(infraDir);
    if (active)
      retained = { ...previous, conservative: [...new Set([...previous.conservative, active])] };
  }
  if (new Set([...retained.conservative, ...Object.values(retained.containers).flat()]).size > 256)
    throw new Error(UNSAFE);
  const encoded = `${JSON.stringify(retained)}\n`;
  if (
    [...retained.conservative, ...Object.values(retained.containers).flat()].length > 512 ||
    Buffer.byteLength(encoded) > 64 * 1024
  )
    throw new Error(UNSAFE);
  const path = join(infraDir, RETAINED_GENERATIONS);
  // The generation writer is exclusive. A fixed staging name bounds crash leftovers.
  const temporary = `${path}.tmp`;
  try {
    const stat = lstatSync(temporary);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== (process.geteuid?.() ?? 0) ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > 64 * 1024
    )
      throw new Error(UNSAFE);
    rmSync(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await writeDurable(temporary, encoded, 0o600);
    renameSync(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function initializeOwnedConfigurationGenerations(infraDir: string): Promise<void> {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  try {
    lstatSync(generations);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(generations, { mode: 0o700 });
  }
  const generationRoot = lstatSync(generations);
  const owner = process.geteuid?.() ?? 0;
  if (
    !generationRoot.isDirectory() ||
    generationRoot.isSymbolicLink() ||
    generationRoot.uid !== owner ||
    (generationRoot.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      `${generations} must be a 0700 directory owned by uid ${owner} (it is uid ${generationRoot.uid}); render as the user the stack runs as`,
    );
  }
  const active = currentConfigurationGeneration(infraDir);
  const entries = readdirSync(generations, { withFileTypes: true });
  if (entries.length > MAX_GENERATIONS + 256 + 8)
    throw new Error(`${generations} has too many entries`);
  const temporaryPaths: string[] = [];
  const complete: Array<{ name: string; path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const path = join(generations, entry.name);
    if (/^\.cfg1_[A-Za-z0-9_-]{43}\.[a-f0-9]{32}\.tmp$/.test(entry.name)) {
      safeGenerationTree(path);
      temporaryPaths.push(path);
      continue;
    }
    if (!REVISION.test(entry.name))
      throw new Error(`Unexpected entry in ${generations}: ${entry.name}`);
    safeGenerationTree(path);
    complete.push({ name: entry.name, path, mtimeMs: lstatSync(path).mtimeMs });
  }
  const pointerTemporaries: string[] = [];
  const generationBases: { revisionId: string; path: string }[] = [];
  const pointerDirectory = dirname(join(infraDir, CURRENT_CONFIGURATION));
  const pointerName = new RegExp(`^\\.${basename(CURRENT_CONFIGURATION)}\\.[a-f0-9]{32}\\.tmp$`);
  const targetName = new RegExp(`^${pointerTarget("cfg1_")}[A-Za-z0-9_-]{43}$`);
  for (const entry of readdirSync(pointerDirectory, { withFileTypes: true })) {
    if (entry.name.startsWith(basename(CONFIGURATION_GENERATION_BASE_PREFIX))) {
      const revisionId = entry.name.slice(basename(CONFIGURATION_GENERATION_BASE_PREFIX).length);
      generationBases.push({
        revisionId,
        path: readConfigurationGenerationBase(infraDir, revisionId),
      });
      continue;
    }
    if (!pointerName.test(entry.name)) continue;
    const path = join(pointerDirectory, entry.name);
    const stats = lstatSync(path);
    if (!stats.isSymbolicLink() || stats.uid !== owner) throw new Error(UNSAFE);
    if (!targetName.test(readlinkSync(path))) throw new Error(UNSAFE);
    pointerTemporaries.push(path);
  }
  for (const path of [...temporaryPaths, ...pointerTemporaries]) rmSync(path, { recursive: true });
  if (temporaryPaths.length > 0) await syncDirectory(generations);
  if (pointerTemporaries.length > 0) await syncDirectory(pointerDirectory);
  // Keep space for the next generation and prune only after every existing
  // entry has passed validation.
  // An update record that cannot be read may name any generation: nothing is pruned.
  const retained = retainedConfigurationGenerations(infraDir);
  const removable = complete
    .filter((entry) => retained !== null && entry.name !== active && !retained.has(entry.name))
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let retainedCount = complete.length;
  while (retainedCount > MAX_GENERATIONS - 1) {
    const oldest = removable.shift();
    if (!oldest) break;
    rmSync(oldest.path, { recursive: true });
    retainedCount -= 1;
  }
  if (complete.some((entry) => !existsSync(entry.path))) await syncDirectory(generations);
  let basesChanged = false;
  for (const base of generationBases) {
    if (!existsSync(join(generations, base.revisionId))) {
      rmSync(base.path);
      basesChanged = true;
    }
  }
  for (const entry of complete)
    if (existsSync(entry.path))
      basesChanged = ensureConfigurationGenerationBase(infraDir, entry.name) || basesChanged;
  if (basesChanged) await syncDirectory(pointerDirectory);
  if (active && !existsSync(join(generations, active))) {
    throw new Error(`The applied generation ${active} is missing`);
  }
}

/** `<serviceId>/<hash>` of every service-file tree a retained generation records. */
export function recordedServiceFileTrees(infraDir: string): Set<string> {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  const recorded = new Set<string>();
  for (const name of readdirSync(generations)) {
    if (!REVISION.test(name)) continue;
    for (const [serviceId, hash] of readGenerationServiceFiles(join(generations, name)) ?? []) {
      recorded.add(`${serviceId}/${hash}`);
    }
  }
  return recorded;
}
