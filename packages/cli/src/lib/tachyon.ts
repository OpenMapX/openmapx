import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { hostLeases } from "./backup-schedule";
import { assertCliExecutionAvailable } from "./execution-deadline";
import { currentHostLease, withHostTargets } from "./host-effect";
import { withInstalledCommandSignals } from "./installed-command-container";
import { openUpdateRefusal } from "./open-update-guard";
import { availableBytes } from "./openfreemap-download";
import { log } from "./output";
import { sha256File } from "./sha256-file";
import { codePattern, downloadTachyonIndex, tachyonCatalog } from "./tachyon-registry";

export class UnrecognizedTachyonSources extends Error {
  constructor(index: string) {
    super(
      `Unrecognized Tachyon sources for ${index}. No indexes were installed. Download other indexes separately or build a country index from a Photon dump. See https://docs.openmapx.org/guides/geocoders/#prepare-a-country-index`,
    );
  }
}

// Keep in sync with the conditional register credits on the Tachyon source.
// A new supplier requires a terms and attribution review before installation.
const registers: Record<string, RegExp> = {
  at: /^Österreichisches Adressregister, BEV \(CC BY 4\.0\)(?:, [0-9.-]+)?$/,
  be: /^BeST Address, BOSA \/ Regions of Belgium \(Open Data \/ CC0\)$/,
  ch: /^Amtliches Gebäudeadressverzeichnis, swisstopo \(Open Data\)$/,
  cz: /^RÚIAN Address Register, ČÚZK \(Open Data\)$/,
  fr: /^Base Adresse Nationale, IGN\/Etalab \(Licence Ouverte 2\.0\)$/,
  lu: /^BD-Adresses \(CACLR\), ACT Luxembourg \(CC0\)$/,
};

function regular(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw Error(`Expected a regular file at ${path}`);
  return file;
}

// Read only the bounded JSON Meta section shared by v3 and v4. Tachyon
// validates the search tables itself on reload and keeps its last good mapping.
function inspect(path: string, code: string) {
  if (!regular(path)) throw Error(`Missing index: ${path}`);
  const fd = openSync(path, "r");
  try {
    function read(offset: number, length: number) {
      const buf = Buffer.alloc(length);
      if (readSync(fd, buf, 0, length, offset) !== length) throw Error(`Truncated index: ${path}`);
      return buf;
    }
    const header = read(0, 16);
    const version = header.readUInt8(7);
    const count = Number(header.readBigUInt64LE(8));
    if (header.toString("utf8", 0, 7) !== "TACHYON" || ![3, 4].includes(version) || count > 128)
      throw Error(`Unsupported index: ${path}`);
    const sections = read(16, count * 24);
    for (let i = 0; i < sections.length; i += 24) {
      if (sections.readBigUInt64LE(i) !== 1n) continue;
      const offset = Number(sections.readBigUInt64LE(i + 8));
      const size = Number(sections.readBigUInt64LE(i + 16));
      if (!Number.isSafeInteger(offset) || size > 4 * 1024 * 1024) break;
      const meta = z
        .object({
          cc: z.literal(code),
          entries: z.int().positive(),
          data_date: z.string().regex(/^(?:\d{4}-\d{2}-\d{2})?$/),
          sources: z.array(z.string()),
          rev: z.number().optional(),
        })
        .parse(JSON.parse(read(offset, size).toString()));
      if (version === 4 && meta.rev !== 1 && meta.rev !== 2)
        throw Error(`Unsupported v4 layout in ${path}`);
      return { ...meta, version };
    }
    throw Error(`Missing or oversized index metadata: ${path}`);
  } finally {
    closeSync(fd);
  }
}

const planetFile = ".planet.json";

// Only an explicit worldwide installation may follow new publications. Remember
// which codes existed then so a removed file can never look like a new country.
function planetCodes(dir: string) {
  const file = services.readOwnedStateFile(join(dir, planetFile), 8192);
  if (!file) return;
  const codes = z.array(z.string().regex(codePattern)).min(2).parse(JSON.parse(file.toString()));
  const known = new Set(codes);
  if (!known.has("world") || codes.length !== known.size)
    throw Error("Invalid Tachyon worldwide selection");
  return known;
}

function indexCodes(files: string[], suffix = ".idx") {
  return files.filter((file) => file.endsWith(suffix)).map((file) => file.slice(0, -suffix.length));
}

export function tachyonCoverageProblem(infraDir: string, loaded: Map<string, string>) {
  const dir = join(infraDir, "data", "tachyon");
  try {
    if (!lstatSync(dir).isDirectory()) throw Error();
    const files = readdirSync(dir);
    const installed = new Set(indexCodes(files));
    const expected = new Set([
      ...installed,
      ...indexCodes(files, ".idx.sha256"),
      ...(planetCodes(dir) ?? []),
    ]);
    for (const code of expected) if (!codePattern.test(code)) throw Error();
    const missing = [...expected].filter((code) => !loaded.has(code));
    const absent = [...new Set([...expected, ...loaded.keys()])].filter(
      (code) => !installed.has(code),
    );
    const different = [...installed].filter(
      (code) =>
        loaded.has(code) && inspect(join(dir, `${code}.idx`), code).data_date !== loaded.get(code),
    );
    const describe = (codes: string[]) =>
      codes.length > 6 ? `${codes.length} indexes` : codes.join(", ");
    return [
      missing.length && `Missing from service: ${describe(missing)}`,
      absent.length && `Missing from disk: ${describe(absent)}`,
      different.length && `Different data date: ${describe(different)}`,
    ]
      .filter(Boolean)
      .join(". ");
  } catch {
    return "Could not verify local Tachyon coverage. Check data tachyon status";
  }
}

const stageDirectory = ".update";
const readyFile = "ready.json";

export function tachyonStatus(infraDir: string) {
  const dir = join(infraDir, "data", "tachyon");
  const files = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(dir)
        .filter((file) => file.endsWith(".idx") || file.endsWith(".idx.previous"))
        .sort()
    : [];
  if (!files.length) log.info("No Tachyon indexes on disk.");
  let failed = false;
  for (const file of files) {
    const code = file.split(".")[0];
    if (!code || !codePattern.test(code)) continue;
    try {
      const meta = inspect(join(dir, file), code);
      log.info(
        `${file}  v${meta.version}  ${meta.data_date || "undated"}  ${meta.entries} entries  ${JSON.stringify(meta.sources)}`,
      );
    } catch (error) {
      log.err(`${file}: ${(error as Error).message}`);
      failed = true;
    }
  }
  if (existsSync(join(dir, stageDirectory, readyFile)))
    log.warn(
      "An interrupted update is waiting. The next Tachyon command that changes files completes it.",
    );
  return !failed;
}

function downloadSize(bytes: number) {
  if (bytes < 1e6) return `${bytes} bytes`;
  return bytes < 1e9 ? `${(bytes / 1e6).toFixed(2)} MB` : `${(bytes / 1e9).toFixed(2)} GB`;
}

function refreshEnabled(infraDir: string) {
  const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  if (!file) throw Error("Scheduled Tachyon refresh requires infra/docker/.env");
  const value = parseEnv(file.toString()).TACHYON_AUTO_REFRESH?.trim() || "true";
  if (!["true", "false", "1", "0"].includes(value)) throw Error("Invalid TACHYON_AUTO_REFRESH");
  return value === "true" || value === "1";
}

function refreshAllowed(infraDir: string) {
  if (!refreshEnabled(infraDir)) return false;
  const leases = hostLeases(infraDir);
  if (
    leases === "busy" ||
    leases.some(
      ({ targets, leaseId }) =>
        leaseId !== currentHostLease()?.leaseId && targets.includes("tachyon"),
    )
  ) {
    log.info("Tachyon refresh deferred during host maintenance.");
    return false;
  }
  return true;
}

type Catalog = Awaited<ReturnType<typeof tachyonCatalog>>;

async function planDownload(
  dir: string,
  requested: string[],
  refresh: boolean,
  reviewed?: Catalog,
  cancel?: AbortSignal,
) {
  const managed = new Map<string, string>();
  let known: Set<string> | undefined;
  // A new installation gets all published indexes. A regional installation
  // must explicitly request planet to expand its coverage.
  let selection: string[] | "planet" = requested;
  if (!requested.length) {
    const files = lstatSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir) : [];
    const installed = indexCodes(files);
    if (refresh) {
      // Only a successful explicit download opts a file into scheduled updates.
      for (const code of installed) {
        if (!codePattern.test(code)) continue;
        const hash = services.readOwnedStateFile(join(dir, `${code}.idx.sha256`), 64)?.toString();
        if (hash) managed.set(code, hash);
      }
      if (!managed.size) return;
      known = planetCodes(dir);
      // A manually reduced set remains regional until the next planet download.
      selection =
        known && [...known].every((code) => installed.includes(code))
          ? "planet"
          : [...managed.keys()];
    } else selection = installed.length ? installed : "planet";
  } else if (requested.length === 1 && requested[0] === "planet") {
    selection = "planet";
  }
  if (selection !== "planet" && selection.some((code) => !codePattern.test(code)))
    throw Error("Use planet alone, or two-letter country codes and optional world");
  // An interactive confirmation covers exactly the two blobs in the preview.
  if (
    reviewed &&
    (selection === "planet" ||
      reviewed.length !== requested.length ||
      reviewed.some(({ code }, i) => code !== requested[i]))
  )
    throw Error("Tachyon selection changed after preview");
  const indexes = reviewed ?? (await tachyonCatalog(selection, cancel));
  const changes = [];
  const markers = new Map<string, string>();
  let bytes = 0;
  for (const index of indexes) {
    const active = join(dir, index.name);
    const current = regular(active);
    if (refresh && !current) {
      // Only a genuinely new shard. Never re-enroll a rollback or an orphaned backup.
      if (
        selection !== "planet" ||
        known?.has(index.code) ||
        regular(`${active}.previous`) ||
        regular(`${active}.sha256`)
      )
        continue;
    } else if (refresh) {
      const expected = managed.get(index.code);
      if (!expected || expected === index.sha256) continue;
      if (
        (await sha256File(active, cancel)) !== expected ||
        inspect(active, index.code).data_date > index.date
      ) {
        log.info(`Skipping modified or newer ${index.name}`);
        continue;
      }
    }
    markers.set(`${index.name}.sha256`, index.sha256);
    if (
      !refresh &&
      current?.size === index.bytes &&
      (await sha256File(active, cancel)) === index.sha256
    )
      continue;
    changes.push({ index, active, current });
    bytes += index.bytes;
  }
  log.info(
    `${selection === "planet" ? "Worldwide" : "Selected"} Tachyon indexes: ${changes.length} of ${indexes.length} to download, ${downloadSize(bytes)}`,
  );
  if (selection === "planet") {
    const planet = new Set([...(known ?? []), ...indexes.map((index) => index.code)]);
    if (planet.size !== known?.size) markers.set(planetFile, JSON.stringify([...planet]));
  }
  return { changes, markers, bytes };
}

const stagedBackup = "previous";
const stagedName =
  /^(?:previous|ready\.json(?:\.new)?|\.planet\.json|(?:[a-z]{2}|world)\.idx(?:\.sha256)?)$/;

/** Tells whether somebody replaced or removed an index since it was checked. */
function identity(file: Stats | undefined) {
  return file ? `${file.ino} ${file.mtimeMs}` : "none";
}

/**
 * Drops from a ready stage what was damaged since its command ended, so that it
 * neither replaces a working index nor vouches for one.
 */
async function dropDamaged(dir: string, stage: string, cancel?: AbortSignal) {
  const names = readdirSync(stage);
  for (const code of new Set([...indexCodes(names), ...indexCodes(names, ".idx.sha256")])) {
    const name = `${code}.idx`;
    const staged = join(stage, name);
    const waiting = names.includes(name);
    // An index that is in place already has only its checksum here.
    const file = waiting ? staged : join(dir, name);
    const sha256 = names.includes(`${name}.sha256`) && readFileSync(`${staged}.sha256`, "utf8");
    if (sha256 && regular(file) && (await sha256File(file, cancel)) === sha256) continue;
    if (waiting) {
      // A refresh gets an index later only if it is not listed as known.
      rmSync(join(stage, planetFile), { force: true });
      rmSync(staged);
      log.warn(
        `Did not install the downloaded ${name} because it is damaged. Repeat the download if it is missing or old`,
      );
    }
    rmSync(`${staged}.sha256`, { force: true });
  }
  try {
    planetCodes(stage);
  } catch {
    rmSync(join(stage, planetFile));
  }
}

/**
 * Moves a ready stage into place, where `checked` tells which file each index
 * was meant to replace. Every step can be repeated and the stage goes last, so
 * the next command continues where a killed or failed one stopped.
 */
function publishStage(dir: string, stage: string, checked: Record<string, string>) {
  for (const name of readdirSync(stage).filter((file) => file.endsWith(".idx"))) {
    const live = join(dir, name);
    const staged = join(stage, name);
    const current = regular(live);
    if (identity(current) !== checked[name]) {
      rmSync(`${staged}.sha256`, { force: true });
      rmSync(staged);
      log.info(`Left ${name} alone because it changed after the download`);
      continue;
    }
    // Replace files by renaming, never by writing through a live mmap.
    if (current) {
      const backup = join(stage, stagedBackup);
      rmSync(backup, { force: true });
      linkSync(live, backup);
      renameSync(backup, `${live}.previous`);
    }
    renameSync(staged, live);
    log.ok(`Installed ${name}`);
  }
  for (const name of readdirSync(stage))
    if (name === planetFile || name.endsWith(".sha256"))
      renameSync(join(stage, name), join(dir, name));
  rmSync(stage, { recursive: true });
}

/** Finishes an update that was ready when its command ended, or removes an unfinished one. Tells whether it finished one. */
async function finishInterrupted(dir: string, stage: string, cancel?: AbortSignal) {
  const stat = lstatSync(stage, { throwIfNoEntry: false });
  if (!stat) return false;
  const refusal = `${stage} is not what an interrupted Tachyon command leaves. Nothing was changed. Move it out of ${dir} and try again.`;
  const names = stat.isDirectory() ? readdirSync(stage) : [];
  if (
    !stat.isDirectory() ||
    names.some((name) => !stagedName.test(name) || !lstatSync(join(stage, name)).isFile())
  )
    throw Error(refusal);
  if (!names.includes(readyFile)) {
    rmSync(stage, { recursive: true });
    return false;
  }
  let checked: Record<string, string>;
  try {
    checked = z
      .record(z.string(), z.string())
      .parse(JSON.parse(readFileSync(join(stage, readyFile), "utf8")));
  } catch {
    throw Error(refusal);
  }
  log.info("Finishing the interrupted Tachyon update.");
  await dropDamaged(dir, stage, cancel);
  publishStage(dir, stage, checked);
  return true;
}

function installedDate(dir: string, code: string) {
  const name = `${code}.idx`;
  try {
    return `${name} ${inspect(join(dir, name), code).data_date || "undated"}`;
  } catch (error) {
    return `${name} (${(error as Error).message})`;
  }
}

/** Run every change except a dry run through {@link withTachyonWriter}. */
export async function changeTachyon(
  infraDir: string,
  action: "download" | "rollback" | "refresh",
  requested: string[],
  dryRun = false,
  reviewed?: Catalog,
  cancel?: AbortSignal,
) {
  const refresh = action === "refresh";
  if (refresh && requested.length) throw Error("Tachyon refresh accepts no selection");
  if (refresh && !refreshAllowed(infraDir)) return;
  const codes = [...new Set(requested.map((code) => code.toLowerCase()))];
  if (action === "rollback" && (!codes.length || codes.some((code) => !codePattern.test(code))))
    throw Error("Use two-letter country codes or world");
  const root = join(infraDir, "data");
  const dir = join(root, "tachyon");
  for (const path of [root, dir]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (refresh) return;
      if (dryRun) continue;
      mkdirSync(path, { mode: 0o755 });
      chmodSync(path, 0o755);
    } else if (!stat.isDirectory()) throw Error(`Expected a directory at ${path}`);
  }
  if (dryRun) {
    await planDownload(dir, codes, refresh);
    return;
  }
  // Staging on the same filesystem makes every replacement an atomic rename.
  // The host lease admits one writer, so nobody else still uses this directory.
  const stage = join(dir, stageDirectory);
  // The update replaced the previous files that a rollback was meant to restore.
  if ((await finishInterrupted(dir, stage, cancel)) && action === "rollback")
    throw Error(
      `Nothing was rolled back. An interrupted update had to be completed first. Installed now: ${codes.map((code) => installedDate(dir, code)).join(", ")}. Check openmapx data tachyon status and repeat the command if you still want to roll back.`,
    );
  mkdirSync(stage, { mode: 0o700 });
  const stageFile = (name: string, content: string) =>
    writeFileSync(join(stage, name), content, { flag: "wx", mode: 0o600, flush: true });
  try {
    const checked: Record<string, string> = {};
    if (action !== "rollback") {
      const plan = await planDownload(dir, codes, refresh, reviewed, cancel);
      if (!plan || (!plan.changes.length && !plan.markers.size)) return;
      const { changes, markers, bytes } = plan;
      // All changed files coexist in staging. Existing copies already occupy
      // space and hard-linking the live files allocates no second copy.
      if (bytes && availableBytes(stage) < bytes + 5 * 1024 ** 3)
        throw Error(
          `Not enough space for ${downloadSize(bytes)} of Tachyon indexes plus 5 GiB reserve`,
        );
      for (const { index } of changes) {
        const path = join(stage, index.name);
        log.info(`Downloading ${index.name} (${downloadSize(index.bytes)}, ${index.date})`);
        await downloadTachyonIndex(index, path, cancel);
        const meta = inspect(path, index.code);
        if (meta.version !== 4 || meta.rev !== 2 || meta.data_date !== index.date)
          throw Error(`Unexpected format or date for ${index.name}`);
        if (
          !meta.sources.includes("OpenStreetMap (ODbL) via a Photon dump") ||
          meta.sources.some(
            (s) =>
              s !== "OpenStreetMap (ODbL) via a Photon dump" && !registers[index.code]?.test(s),
          )
        )
          throw new UnrecognizedTachyonSources(index.name);
        chmodSync(path, 0o644);
      }
      // A local build may have been published while the downloads ran. Check
      // all live paths again before installing any part of the batch.
      for (const { index, active, current } of changes) {
        checked[index.name] = identity(current);
        if (identity(regular(active)) !== checked[index.name])
          throw Error(`Tachyon index changed during download: ${index.name}`);
        regular(`${active}.previous`);
      }
      // A repeat download can enroll an existing prebuilt index without
      // touching its mmap or previous copy.
      for (const [name, content] of markers) stageFile(name, content);
    } else {
      for (const code of codes) {
        const name = `${code}.idx`;
        regular(join(dir, name));
        inspect(join(dir, `${name}.previous`), code);
      }
    }
    assertCliExecutionAvailable();
    cancel?.throwIfAborted();
    if (refresh && !refreshAllowed(infraDir)) return;
    const refusal = openUpdateRefusal(infraDir, `data tachyon ${action}`);
    if (refusal) throw Error(refusal);
    if (action === "rollback") {
      for (const code of codes) {
        const live = join(dir, `${code}.idx`);
        rmSync(`${live}.sha256`, { force: true });
        renameSync(`${live}.previous`, live);
        log.ok(`Installed ${code}.idx`);
      }
    } else {
      stageFile(`${readyFile}.new`, JSON.stringify(checked));
      renameSync(join(stage, `${readyFile}.new`), join(stage, readyFile));
      publishStage(dir, stage, checked);
    }
    if (action === "rollback" || Object.keys(checked).length)
      log.info("Check /health for loaded dates and reloadFailed after the next 30-second scan.");
  } finally {
    // Once the update is ready, the next command finishes it.
    if (!existsSync(join(stage, readyFile))) rmSync(stage, { recursive: true, force: true });
  }
}

/** Setup, manual changes and the host timer share one host lease, and a signal stops them cleanly. */
export function withTachyonWriter(
  infraDir: string,
  action: "download" | "rollback" | "refresh",
  run: (cancel: AbortSignal) => Promise<void>,
) {
  return withInstalledCommandSignals(undefined, (cancel) =>
    withHostTargets(
      {
        kind: `data.tachyon.${action}`,
        targets: ["tachyon"],
        budgetMs: 24 * 3600_000,
        infraDir,
        // The change only moves files, so its error tells how it ended, whatever Docker says.
        contained: () => true,
      },
      async () => {
        try {
          await run(cancel);
        } catch (error) {
          if (!cancel.aborted) throw error;
          throw Error("Interrupted. The requested Tachyon change was not made.");
        }
      },
    ),
  );
}
