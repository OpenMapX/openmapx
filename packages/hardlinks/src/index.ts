// Shared hardlink planner used by the CLI (`openmapx data link` on the host)
// and the data-manager service (`POST /link` inside the container). Both
// places apply the same plan to the same on-disk tree — keeping the logic in
// one module avoids silent drift.
//
// The key correctness property is prune safety: consumer mounts are often
// writable (motis writes its import cache, valhalla writes tile bundles, otp
// writes graph output). A naive "delete anything in target that isn't in
// source" prune destroys those container-written files. Instead, we track
// which paths *we* linked in a sentinel manifest kept *outside* the consumer
// mount (so containers never see it), and prune only paths we previously
// managed.

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function canonicalizeExisting(p: string): string {
  let dir = resolve(p);
  const tail: string[] = [];
  for (;;) {
    if (existsSync(dir)) {
      return tail.length ? join(realpathSync(dir), ...tail) : realpathSync(dir);
    }
    const parent = dirname(dir);
    if (parent === dir) return tail.length ? join(dir, ...tail) : dir;
    tail.unshift(basename(dir));
    dir = parent;
  }
}

export interface HardlinkEntry {
  source: string;
  target: string;
  consumerService: string;
  dataType: string;
  /** Producer-instance id for multi-instance datasets; undefined for the default/only instance. */
  instance?: string;
  /** Stable target filename requested by the consumer, if any. */
  targetFilename?: string;
}

export interface ApplyHardlinkOptions {
  /**
   * The directory that plan `source`/`target` paths resolve against when they
   * are relative. Both the CLI (host `infra/docker/data/`) and the data-manager
   * service (container `/data`) pass their respective data root here.
   */
  rootDir: string;
  /**
   * When true (default), paths we previously linked but that no longer exist
   * in the producer source are removed from the target. Container-written
   * files are never touched regardless. Set to `false` to apply-only-adds for
   * debugging.
   */
  prune?: boolean;
  /**
   * Name of the sentinel directory created under `rootDir` to track which
   * paths this planner linked (for safe prune). Override if you want multiple
   * planners sharing a `rootDir` without colliding, or to match an existing
   * deployment. Defaults to `{@link DEFAULT_SENTINEL_DIR}`.
   */
  sentinelDir?: string;
}

export interface ApplyHardlinkResult {
  linked: number;
  skipped: number;
  pruned: number;
}

/**
 * The compose renderer emits plan paths relative to the compose project
 * directory (e.g. `data/osm`, `data/motis/osm-pbf`). Both the CLI's host data
 * root (`infra/docker/data/`) and the data-manager's container data root
 * (`/data`) already represent the `data/` segment — strip the leading prefix
 * so `data/osm` applied against `rootDir=/data` resolves to `/data/osm`, not
 * `/data/data/osm`.
 */
function stripDataPrefix(p: string): string {
  if (p === "data" || p === "data/") return "";
  if (p.startsWith("data/")) return p.slice("data/".length);
  return p;
}

function assertWithinRoot(label: string, pathAbs: string, rootDir: string): void {
  const rootAbs = canonicalizeExisting(rootDir);
  const real = canonicalizeExisting(pathAbs);
  const rel = relative(rootAbs, real);
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`hardlink ${label} "${pathAbs}" escapes the data root "${rootAbs}"`);
  }
}

// Fields that become a single filesystem name must stay a single name. A
// separator or a `..` here would let a plan entry address a path the
// directory-level containment check never sees.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeName(label: string, value: string): void {
  if (!SAFE_NAME.test(value) || value === "." || value === "..") {
    throw new Error(`hardlink ${label} "${value}" must be a plain name without path separators`);
  }
}

// Relative paths replayed out of a sentinel manifest are bookkeeping we wrote
// ourselves, but the file lives on disk and is parsed back untrusted. Only
// forward-descending POSIX paths are usable as prune targets.
function isSafeRelPath(relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\\")) return false;
  return relPath
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Reject plans where the producer source and consumer target are the same
 * directory, one contains the other, or they otherwise share an ancestor/
 * descendant relationship. Those configurations cause `linkTree` to either
 * infinite-loop or prune the source itself.
 */
function assertSourceTargetDisjoint(source: string, target: string): void {
  if (source === target) {
    throw new Error(`hardlink source and target are the same path: "${source}"`);
  }
  const sourceWithSep = source.endsWith(sep) ? source : source + sep;
  const targetWithSep = target.endsWith(sep) ? target : target + sep;
  if (target.startsWith(sourceWithSep)) {
    throw new Error(
      `hardlink target "${target}" is nested inside source "${source}" — refusing to link a tree under itself`,
    );
  }
  if (source.startsWith(targetWithSep)) {
    throw new Error(
      `hardlink source "${source}" is nested inside target "${target}" — refusing to link a tree under itself`,
    );
  }
}

/**
 * Default name of the sentinel directory created under the apply's `rootDir`.
 * Hosts can override this per call via {@link ApplyHardlinkOptions.sentinelDir}.
 */
export const DEFAULT_SENTINEL_DIR = ".hardlinks-sentinel";

interface Sentinel {
  /** Relative paths (POSIX separators) under target that we have linked in. */
  linkedPaths: string[];
  /** When the plan used `targetFilename`, record it so a rename gets pruned. */
  targetFilename?: string;
  /** The plan entry applied, so it can be re-applied without the plan. */
  entry?: HardlinkEntry;
}

function parseEntry(value: unknown): HardlinkEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  const required = ["source", "target", "consumerService", "dataType"] as const;
  if (!required.every((key) => typeof obj[key] === "string")) return undefined;
  for (const key of ["instance", "targetFilename"] as const) {
    if (obj[key] !== undefined && typeof obj[key] !== "string") return undefined;
  }
  return {
    source: obj.source as string,
    target: obj.target as string,
    consumerService: obj.consumerService as string,
    dataType: obj.dataType as string,
    ...(typeof obj.instance === "string" ? { instance: obj.instance } : {}),
    ...(typeof obj.targetFilename === "string" ? { targetFilename: obj.targetFilename } : {}),
  };
}

function sentinelPathFor(rootDir: string, sentinelDir: string, entry: HardlinkEntry): string {
  assertSafeName("consumerService", entry.consumerService);
  assertSafeName("dataType", entry.dataType);
  if (entry.instance !== undefined) assertSafeName("instance", entry.instance);
  const suffix = entry.instance ? `-${entry.instance}` : "";
  const name = `${entry.consumerService}-${entry.dataType}${suffix}.json`;
  const path = join(rootDir, sentinelDir, name);
  assertWithinRoot("sentinel", path, rootDir);
  return path;
}

function readSentinel(sentinelPath: string): Sentinel | null {
  if (!existsSync(sentinelPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(sentinelPath, "utf-8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const linkedPaths = Array.isArray(obj.linkedPaths)
      ? obj.linkedPaths.filter((x): x is string => typeof x === "string" && isSafeRelPath(x))
      : [];
    const targetFilename = typeof obj.targetFilename === "string" ? obj.targetFilename : undefined;
    return { linkedPaths, targetFilename, entry: parseEntry(obj.entry) };
  } catch {
    return null;
  }
}

/** Valhalla writes its graph into the same mount. Only the planner's PBFs
 * belong to an OSM cleanup, including ones retained across no-prune runs. */
export function managedValhallaInputs(rootDir: string) {
  const entry = {
    source: "data/osm",
    target: "data/valhalla/osm-pbf",
    dataType: "osm-pbf",
    consumerService: "valhalla",
  };
  const record = readSentinel(sentinelPathFor(resolve(rootDir), DEFAULT_SENTINEL_DIR, entry));
  if (
    record?.entry?.target !== entry.target ||
    record.entry.consumerService !== entry.consumerService ||
    record.entry.dataType !== entry.dataType
  )
    return [];
  return record.linkedPaths
    .filter((file) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.pbf$/.test(file))
    .map((file) => "valhalla/osm-pbf/" + file);
}
function recordedPaths(path: string, paths: string[], prune: boolean) {
  return prune ? paths : [...new Set([...(readSentinel(path)?.linkedPaths ?? []), ...paths])];
}

function writeSentinel(sentinelPath: string, sentinel: Sentinel): void {
  mkdirSync(dirname(sentinelPath), { recursive: true, mode: 0o755 });
  writeFileSync(sentinelPath, `${JSON.stringify(sentinel, null, 2)}\n`, { mode: 0o644 });
}

function removeSentinel(sentinelPath: string): void {
  if (existsSync(sentinelPath)) rmSync(sentinelPath, { force: true });
}

function linkFileAt(
  srcPath: string,
  tgtPath: string,
  rootAbs: string,
): { linked: number; skipped: number } {
  assertWithinRoot("source file", srcPath, rootAbs);
  assertWithinRoot("target file", tgtPath, rootAbs);
  if (existsSync(tgtPath)) {
    const srcStat = statSync(srcPath);
    const tgtStat = statSync(tgtPath);
    if (tgtStat.isFile() && srcStat.ino === tgtStat.ino && srcStat.dev === tgtStat.dev) {
      return { linked: 0, skipped: 1 };
    }
  }
  const dir = dirname(tgtPath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  // Readers must see the old or the new file, even on ENOSPC or EXDEV.
  // Never create a temporary name matching a consumer's *.pbf glob.
  const temporary = join(dir, `.openmapx-link-${randomUUID()}`);
  linkSync(srcPath, temporary);
  try {
    renameSync(temporary, tgtPath);
  } finally {
    // rename can be a no-op if a concurrent publisher linked the same inode.
    rmSync(temporary, { force: true });
  }
  return { linked: 1, skipped: 0 };
}

// The downloader keeps private checksum evidence and unpublished temporary
// files beside each extract. Neither can replace a serving input or change
// the identity of an otherwise complete download.
function consumerFile(entry: HardlinkEntry, name: string): boolean {
  if (entry.dataType !== "osm-pbf") return true;
  if (name.endsWith(".osm.pbf.openmapx.json") || /\.osm\.pbf\.tmp\.[a-z0-9]{0,8}$/.test(name))
    return false;
  // AnchoredDirectory.write publishes the checksum sidecar from .write-<UUID>.
  if (/^\.write-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name)) return false;
  if (!name.endsWith(".pbf"))
    throw Error(`Missing or ambiguous source for ${entry.consumerService}`);
  return true;
}

function collectSourceFiles(sourceDir: string, relBase = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    const abs = join(sourceDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(abs, relPath));
    } else if (entry.isFile()) {
      out.push(relPath);
    }
  }
  return out;
}

/** Check the whole refresh before changing any target. The fingerprint is
 * meaningful only on the same host, between attempts of this one request. */
export function refreshSourceIdentity(plan: readonly HardlinkEntry[], rootDir: string) {
  const hash = createHash("sha256");
  for (const entry of plan) {
    const dir = resolve(rootDir, stripDataPrefix(entry.source));
    assertWithinRoot("source", dir, resolve(rootDir));
    const names = collectSourceFiles(dir)
      .filter((name) => consumerFile(entry, name))
      .sort();
    if (!names.length || (entry.targetFilename && names.length !== 1))
      throw Error("Missing or ambiguous source for " + entry.consumerService);
    for (const name of names) {
      const file = statSync(join(dir, name), { bigint: true });
      hash.update(
        JSON.stringify([
          entry.source,
          name,
          String(file.dev),
          String(file.ino),
          String(file.size),
          String(file.mtimeNs),
        ]),
      );
    }
  }
  return hash.digest("hex");
}

function isWithinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
  let current = dir;
  while (current !== stopAt && isWithinDir(stopAt, current)) {
    if (!existsSync(current)) {
      current = dirname(current);
      continue;
    }
    const entries = readdirSync(current);
    if (entries.length > 0) break;
    rmSync(current, { recursive: true, force: true });
    current = dirname(current);
  }
}

/**
 * Mirror all files from `sourceDir` into `targetDir` via hardlinks. On repeat
 * invocations, paths that were previously linked but are no longer in source
 * are pruned (tracked via the sentinel manifest). Container-written files
 * that we never linked are left alone.
 */
function linkTreeWithSentinel(
  entry: HardlinkEntry,
  rootAbs: string,
  sourceDir: string,
  targetDir: string,
  sentinelPath: string,
  prune: boolean,
): ApplyHardlinkResult {
  const result: ApplyHardlinkResult = { linked: 0, skipped: 0, pruned: 0 };

  // A stale file sitting where the target dir needs to be (e.g. a previous
  // targetFilename single-file mode) prevents mkdirSync from creating the
  // directory. Remove the stray file first so the layout can be re-formed.
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    rmSync(targetDir, { force: true });
    result.pruned += 1;
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o755 });

  const sourcePaths = collectSourceFiles(sourceDir).filter((name) => consumerFile(entry, name));
  // The regional server opens the same immutable name for its public alias
  // and its generation ID. A later apply can unlink, never retarget, that name.
  const regional = entry.consumerService === "tileserver" && entry.dataType === "tile-mbtiles";
  if (regional && sourcePaths.some((name) => name.startsWith(".openmapx-regional-")))
    throw Error("Reserved regional archive path");

  for (const relPath of sourcePaths) {
    const srcPath = join(sourceDir, ...relPath.split("/"));
    const tgtPath = join(targetDir, ...relPath.split("/"));
    const r = linkFileAt(srcPath, tgtPath, rootAbs);
    result.linked += r.linked;
    result.skipped += r.skipped;
  }

  if (regional && sourcePaths.includes("tiles.mbtiles")) {
    const archive = join(targetDir, "tiles.mbtiles");
    const current = statSync(archive, { bigint: true });
    const same = readSentinel(sentinelPath)?.linkedPaths.find((name) => {
      if (!/^\.openmapx-regional-[a-f0-9-]{36}\.mbtiles$/.test(name)) return false;
      const path = join(targetDir, name);
      assertWithinRoot("regional archive", path, rootAbs);
      const old = statSync(path, { bigint: true, throwIfNoEntry: false });
      return old && old.ino === current.ino && old.dev === current.dev;
    });
    const name = same ?? `.openmapx-regional-${randomUUID()}.mbtiles`;
    if (!same) linkSync(archive, join(targetDir, name));
    sourcePaths.push(name);
  }
  if (prune) {
    const sourceSet = new Set(sourcePaths);
    const old = readSentinel(sentinelPath);
    const previouslyLinked = old?.linkedPaths ?? [];
    for (const relPath of previouslyLinked) {
      if (sourceSet.has(relPath)) continue;
      const tgtPath = join(targetDir, ...relPath.split("/"));
      assertWithinRoot("prune target", tgtPath, rootAbs);
      if (existsSync(tgtPath)) {
        rmSync(tgtPath, { force: true });
        result.pruned += 1;
        pruneEmptyDirs(dirname(tgtPath), targetDir);
      }
    }
    // If the consumer previously used targetFilename and the plan now uses
    // tree mode (or vice versa), the old single file is captured via
    // `previouslyLinked`, so no extra handling needed here.
  }

  writeSentinel(sentinelPath, {
    linkedPaths: recordedPaths(sentinelPath, sourcePaths, prune),
    entry,
  });
  return result;
}

function linkSingleFileWithSentinel(
  entry: HardlinkEntry,
  rootAbs: string,
  sourceDir: string,
  targetDir: string,
  targetFilename: string,
  sentinelPath: string,
  prune: boolean,
): ApplyHardlinkResult {
  const result: ApplyHardlinkResult = { linked: 0, skipped: 0, pruned: 0 };

  const files = readdirSync(sourceDir, { withFileTypes: true }).filter(
    (file) => file.isFile() && consumerFile(entry, file.name),
  );
  if (files.length !== 1) {
    throw new Error(
      `cannot link ${sourceDir} as ${targetFilename}: expected exactly one source file, found ${files.length}`,
    );
  }
  const file = files[0];
  if (!file) return result;

  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    rmSync(targetDir, { force: true });
    result.pruned += 1;
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o755 });

  const tgtPath = join(targetDir, targetFilename);
  const r = linkFileAt(join(sourceDir, file.name), tgtPath, rootAbs);
  result.linked += r.linked;
  result.skipped += r.skipped;

  if (prune) {
    const old = readSentinel(sentinelPath);
    // If the previous apply used a different filename, prune it. Previously
    // linked tree-mode files (in subdirs) also go here.
    for (const relPath of old?.linkedPaths ?? []) {
      if (relPath === targetFilename) continue;
      const prev = join(targetDir, ...relPath.split("/"));
      assertWithinRoot("prune target", prev, rootAbs);
      if (existsSync(prev)) {
        rmSync(prev, { force: true });
        result.pruned += 1;
        pruneEmptyDirs(dirname(prev), targetDir);
      }
    }
  }

  writeSentinel(sentinelPath, {
    linkedPaths: recordedPaths(sentinelPath, [targetFilename], prune),
    targetFilename,
    entry,
  });
  return result;
}

/**
 * Apply a hardlink plan to disk.
 *
 * **Correctness model.** Each consumer `{ consumerService, dataType, instance }`
 * tuple has a sentinel JSON stored at `<rootDir>/.openmapx-hardlinks/…`
 * listing the relative paths we linked on the previous apply. A new apply:
 *
 * 1. re-links every current source file into the target (skip if already
 *    hardlinked by inode match);
 * 2. for every path in the old sentinel that is no longer in source, delete
 *    it from target (only when `prune !== false`);
 * 3. writes a new sentinel with the current linked set.
 *
 * Files created inside the target by the consumer container (e.g. motis's
 * `/motis-data/data/nigiri.cache`, valhalla's `valhalla_tiles.tar`) are never
 * in a sentinel and are therefore never touched.
 */
export function applyHardlinkPlan(
  plan: HardlinkEntry[],
  opts: ApplyHardlinkOptions,
): ApplyHardlinkResult {
  const prune = opts.prune !== false;
  const sentinelDir = opts.sentinelDir ?? DEFAULT_SENTINEL_DIR;
  const rootAbs = resolve(opts.rootDir);
  const result: ApplyHardlinkResult = { linked: 0, skipped: 0, pruned: 0 };

  // A vanished required producer isn't an instruction to erase a serving
  // generation. Check all retained inputs before touching the first target.
  if (prune)
    for (const entry of plan) {
      if (
        ![
          "osm-pbf",
          "osrm-graph",
          "otp-graph",
          "tile-fonts",
          "tile-mbtiles",
          "pelias-whosonfirst-data",
          "pelias-placeholder-data",
        ].includes(entry.dataType)
      )
        continue;
      const previous = readSentinel(sentinelPathFor(rootAbs, sentinelDir, entry));
      if (!previous?.linkedPaths.length) continue;
      const target = resolve(rootAbs, stripDataPrefix(entry.target));
      assertWithinRoot("target", target, rootAbs);
      if (!previous.linkedPaths.some((name) => existsSync(join(target, name)))) continue;
      const source = resolve(rootAbs, stripDataPrefix(entry.source));
      assertWithinRoot("source", source, rootAbs);
      if (
        !existsSync(source) ||
        !collectSourceFiles(source).some((name) => consumerFile(entry, name))
      )
        throw Error(
          "Source missing for " +
            entry.consumerService +
            ". Restore its input or explicitly clean the dataset.",
        );
    }
  for (const entry of plan) {
    const rawSource = isAbsolute(entry.source) ? entry.source : stripDataPrefix(entry.source);
    const rawTarget = isAbsolute(entry.target) ? entry.target : stripDataPrefix(entry.target);
    const source = isAbsolute(rawSource) ? rawSource : resolve(rootAbs, rawSource);
    const target = isAbsolute(rawTarget) ? rawTarget : resolve(rootAbs, rawTarget);

    assertWithinRoot("source", source, rootAbs);
    assertWithinRoot("target", target, rootAbs);
    assertSourceTargetDisjoint(source, target);
    if (entry.targetFilename !== undefined) {
      assertSafeName("targetFilename", entry.targetFilename);
    }

    const sentinelPath = sentinelPathFor(rootAbs, sentinelDir, entry);

    if (!existsSync(source) || !statSync(source).isDirectory()) {
      // Producer disappeared — drop everything we previously linked, but leave
      // any container-written artifacts alone.
      if (prune) {
        const old = readSentinel(sentinelPath);
        for (const relPath of old?.linkedPaths ?? []) {
          const tgtPath = join(target, ...relPath.split("/"));
          assertWithinRoot("prune target", tgtPath, rootAbs);
          if (existsSync(tgtPath)) {
            rmSync(tgtPath, { force: true });
            result.pruned += 1;
            pruneEmptyDirs(dirname(tgtPath), target);
          }
        }
        removeSentinel(sentinelPath);
        // The target directory itself stays, even when empty: a plan entry
        // exists only while its consumer mounts the target, and removing it
        // would let Docker recreate it as root, where this pipeline could no
        // longer link into it.
      }
      continue;
    }

    const r = entry.targetFilename
      ? linkSingleFileWithSentinel(
          entry,
          rootAbs,
          source,
          target,
          entry.targetFilename,
          sentinelPath,
          prune,
        )
      : linkTreeWithSentinel(entry, rootAbs, source, target, sentinelPath, prune);
    result.linked += r.linked;
    result.skipped += r.skipped;
    result.pruned += r.pruned;
  }

  return result;
}

/**
 * Whether applying `plan` under `rootDir` could change anything: some
 * producer source exists to link from, or a sentinel records links that a
 * prune could remove. It only reads; nothing is linked or removed.
 */
export function hardlinkPlanHasWork(
  plan: readonly HardlinkEntry[],
  opts: Pick<ApplyHardlinkOptions, "rootDir" | "sentinelDir">,
): boolean {
  const rootAbs = resolve(opts.rootDir);
  const sentinels = join(rootAbs, opts.sentinelDir ?? DEFAULT_SENTINEL_DIR);
  if (existsSync(sentinels) && readdirSync(sentinels).some((name) => name.endsWith(".json"))) {
    return true;
  }
  return plan.some((entry) => {
    const rawSource = isAbsolute(entry.source) ? entry.source : stripDataPrefix(entry.source);
    return existsSync(isAbsolute(rawSource) ? rawSource : resolve(rootAbs, rawSource));
  });
}

/**
 * The plan entries last applied under `rootDir`, as their sentinels record
 * them. A service that cannot read the host's generated plan, such as
 * data-manager, re-applies some of them after replacing a producer file, whose
 * consumer copy otherwise keeps the old inode. Sentinels written before
 * entries were recorded are skipped until the plan is next applied.
 */
export function appliedHardlinkEntries(
  rootDir: string,
  sentinelDir: string = DEFAULT_SENTINEL_DIR,
): HardlinkEntry[] {
  const directory = join(resolve(rootDir), sentinelDir);
  if (!existsSync(directory)) return [];
  const entries: HardlinkEntry[] = [];
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(".json")) continue;
    const entry = readSentinel(join(directory, name))?.entry;
    if (entry) entries.push(entry);
  }
  return entries;
}
