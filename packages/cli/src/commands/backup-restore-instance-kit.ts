import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parseEnv } from "node:util";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import {
  initializeManagedCatalogPins,
  preflightCatalogPinInitialization,
  readCatalogPinSet,
} from "@openmapx/core/catalog-pins";
import { atomicWrite, fsyncTrustedDirectory } from "@openmapx/core/release-files";
import { services as coreServices } from "@openmapx/core/server";
import {
  type BackupManifest,
  componentFileProblem,
  isValidBackupName,
  readBackupManifest,
} from "../lib/backup-common";
import { ensurePlatformPrivateDirectory } from "../lib/platform-secret-files";
import {
  errorCode,
  type KitChecks,
  type KitContext,
  kitBytes,
  kitComponent,
  pathExists,
  type RecoveryKit,
  type RestoreInstanceStep,
  type RestoreRun,
  readKit,
  readStoredBackup,
  saveState,
} from "./backup-restore-instance-types";
import { unsafeInstanceCharacter } from "./init";

const ENV_FILE = ".env";
const JOURNAL_FILE = coreServices.RECOVERY_KIT_PATHS.journal;
const JOURNAL_QUESTION = "Is this the newest backup on any target? Erasures after it are lost.";
const CATALOG_SEEDS = ["transitous.lock.json", "gbfs-catalog.lock.json"];
const CATALOG_POINTER = "catalog-pins/current.json";
const OVERRIDES_PREFIX = "overrides/services/";

/** The kit's three key files. */
function keyPaths(): string[] {
  const paths = coreServices.RECOVERY_KIT_PATHS;
  return [paths.secretsKey, paths.erasureJournalKey, paths.offlinePackagePrincipalKey];
}

/** The kit's optional files that are written where the kit names them, below `infra/docker`. */
function operatorFiles(): string[] {
  return coreServices.RECOVERY_KIT_OPTIONAL_PATHS.filter(
    (path) => path !== "service-selection.json",
  );
}

/** Only the kit identifies the instance. Check candidates newest first, independently of other files. */
function journalCandidates(infraDir: string): Array<{ name: string; createdAt: string }> {
  const store = join(infraDir, "backups");
  let names: string[];
  try {
    names = readdirSync(store);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const candidates: Array<{ name: string; createdAt: string }> = [];
  for (const name of names) {
    if (!isValidBackupName(name)) continue;
    const directory = join(store, name);
    let manifest: BackupManifest;
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      manifest = readBackupManifest(join(directory, "manifest.json"));
    } catch (cause) {
      throw new Error(
        `Cannot read manifest.json for backup ${name}. Re-import it or move the directory out of the backup store after verifying journal coverage.`,
        { cause },
      );
    }
    if (manifest.name !== name) {
      throw new Error(
        `Backup directory ${name} does not match manifest.json. Restore the original directory name or re-import the backup before recovery.`,
      );
    }
    if (manifest.scope !== "instance") continue;
    candidates.push({ name, createdAt: manifest.createdAt });
  }
  return candidates.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
  );
}

/**
 * Sets each of `values` in an env file's text: its assignments are replaced,
 * or one is appended. The names in `quoted` are written in double quotes,
 * which the caller's values may not contain. Returns the text and the names
 * whose value changed.
 */
export function rewriteEnvAssignments(
  text: string,
  values: Readonly<Record<string, string>>,
  quoted: readonly string[] = [],
): { text: string; changed: string[] } {
  const current = parseEnv(text);
  let lines = text.split("\n");
  const changed: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (current[name] === value) continue;
    changed.push(name);
    const line = quoted.includes(name) ? `${name}="${value}"` : `${name}=${value}`;
    const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    if (lines.some((existing) => assignment.test(existing))) {
      lines = lines.map((existing) => (assignment.test(existing) ? line : existing));
    } else {
      if (lines.at(-1) === "") lines.pop();
      lines.push(line, "");
    }
  }
  return { text: lines.join("\n"), changed };
}

/**
 * The kit of the backup whose erasure journal this restore uses, when that is
 * not the restored backup: same key set, intact, and not newer coverage than
 * the restored backup's age.
 */
async function readJournalSourceKit(
  run: KitContext,
  sourceName: string,
): Promise<RecoveryKit | null> {
  const restored = run.backup;
  const source = readStoredBackup(run.infraDir, sourceName);
  const problem = await componentFileProblem(source.directory, kitComponent(source));
  if (problem) throw new Error(`Backup ${source.name} does not match its manifest: ${problem}`);
  const kit = await readKit(source);
  if (kit.instanceId !== run.kit.instanceId) return null;
  for (const key of ["secretsKey", "erasureJournalKey"] as const) {
    const path = coreServices.RECOVERY_KIT_PATHS[key];
    if (
      source.manifest.keys[key] !== restored.manifest.keys[key] ||
      !kitBytes(kit, path).equals(kitBytes(run.kit, path))
    ) {
      throw new Error(
        `The newest instance backup ${source.name}, whose erasure journal a restore uses, belongs to another key set than ${restored.name}`,
      );
    }
  }
  return kit;
}

/** The question about the journal: whether the newest backup in the store is the newest anywhere. */
async function chooseJournalKit(run: KitContext): Promise<RecoveryKit | null> {
  const { input, deps } = run;
  for (const source of journalCandidates(run.infraDir)) {
    if (source.name === run.backup.name) return run.kit;
    const kit = await readJournalSourceKit(run, source.name);
    if (!kit) continue;
    deps.print(
      `The newest instance backup in the store is ${source.name}, created ${source.createdAt}; this restore uses its erasure journal.`,
    );
    if (input.yes) deps.print(`${JOURNAL_QUESTION} Yes (--yes)`);
    else if (!(await input.ask(JOURNAL_QUESTION))) {
      deps.error(
        input.resume
          ? "The erasure journal's backup was not confirmed; no kit file was written. Import the newest backup from your targets and run restore-instance --resume again, or pass --resume --yes."
          : "The erasure journal's backup was not confirmed; nothing was written. Import the newest backup from your targets and run restore-instance again, or pass --yes.",
      );
      return null;
    }
    if (Date.parse(run.backup.manifest.createdAt) < Date.parse(kit.journal.coverageStartedAt)) {
      throw new Error(
        `Backup ${run.backup.name} predates the erasure journal coverage of ${source.name} and cannot be restored safely`,
      );
    }
    return kit;
  }
  throw new Error("Cannot establish the newest erasure journal in the backup store");
}

/** Validate the saved platform settings and read the backup age from the kit's `.env`. */
function kitRetentionDays(kit: RecoveryKit, env: Record<string, string | undefined>): number {
  const saved = coreServices.platformConfigurationSchema.safeParse(kit.platform);
  if (!saved.success) {
    throw new Error(
      `The recovery kit's platform.json is not valid in this release (${saved.error.issues[0]?.path.join(".") || "record"})`,
    );
  }
  try {
    coreServices.resolvePlatformConfiguration({ saved: saved.data, env });
    return coreServices.hostBackupRetentionDays(env);
  } catch {
    throw new Error("The recovery kit's platform settings are not valid in this release");
  }
}

/**
 * The checks a backup's kit fails for good, before anything of it is
 * written: the journal's backup (asked), its key set and coverage, the
 * kit's service files, platform settings and retention, and the instance directory `.env`
 * will name. Null when the journal's backup was not confirmed.
 */
export async function checkKit(context: KitContext): Promise<KitChecks | null> {
  const { manifest, name } = context.backup;
  const hostDir =
    process.env.OPENMAPX_LAUNCHER_VERSION === undefined
      ? realpathSync(context.rootDir)
      : context.rootDir;
  const unsafe = unsafeInstanceCharacter(hostDir);
  if (unsafe !== null) {
    throw new Error(
      `The instance directory ${JSON.stringify(hostDir)} contains ${unsafe}, which infra/docker/.env cannot hold`,
    );
  }
  // The renders read it; refused here, as they would refuse it.
  const configuration = context.kit.entries.get(coreServices.RECOVERY_KIT_CONFIGURATION_PATH);
  if (configuration) coreServices.parseRecoveryKitConfiguration(configuration.bytes);
  if (context.kit.serviceOverrides.length) await checkedOverrideRelease(context);
  const journalKit = await chooseJournalKit(context);
  if (journalKit === null) return null;
  const kitEnv = kitBytes(context.kit, coreServices.RECOVERY_KIT_PATHS.env).toString("utf8");
  const retentionDays = kitRetentionDays(context.kit, parseEnv(kitEnv));
  const expiry = coreServices.backupRetentionExpiry(
    manifest.createdAt,
    retentionDays,
    manifest.expiresAt,
  );
  if (Date.parse(expiry) < Date.now()) {
    throw new Error(
      `Backup ${name} exceeds the ${retentionDays}-day retention of its recovery kit and cannot be restored`,
    );
  }
  return { journalKit, hostDir };
}

/**
 * Removes the temporary copies an interrupted write of `path` left beside
 * it, which may hold a key or the whole `.env`: this command's
 * `.<name>.<16 hex>.tmp` and `atomicWrite`'s `<name>.tmp-<pid>-<uuid>`.
 */
function removeTemporaryCopies(path: string): void {
  const directory = dirname(path);
  const name = basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leftover = new RegExp(
    `^(?:\\.${name}\\.[0-9a-f]{16}\\.tmp|${name}\\.tmp-\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`,
  );
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  let removed = false;
  for (const entry of entries) {
    if (!leftover.test(entry)) continue;
    const candidate = join(directory, entry);
    if (!lstatSync(candidate).isFile()) continue;
    unlinkSync(candidate);
    removed = true;
  }
  if (removed) fsyncTrustedDirectory(directory);
}

interface KitFile {
  /** Relative to `infra/docker`. */
  path: string;
  bytes: Buffer;
  mode: number;
}

/** Writes `bytes` with `mode`, replacing what is there by a rename; the file and directory synced. */
function writeFileReplacing(path: string, bytes: Buffer, mode: number): void {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    fchmodSync(fd, mode);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    try {
      unlinkSync(temporary);
    } catch {
      // Not created, or already renamed.
    }
    throw error;
  }
  fsyncTrustedDirectory(directory);
}

/** Refuses a kit file whose parent below `infra/docker` exists as something other than a directory. */
function assertDirectoriesOrMissing(infraDir: string, path: string): void {
  const parts = path.split("/").slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const directory = parts.slice(0, depth).join("/");
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(join(infraDir, directory));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    if (!stats.isDirectory()) throw new Error(`infra/docker/${directory} is not a directory`);
    if (
      (path.startsWith(OVERRIDES_PREFIX) || path.startsWith("state/host/")) &&
      (stats.uid !== process.geteuid?.() || (stats.mode & 0o022) !== 0)
    )
      throw new Error("Unsafe service overrides directory");
    if (
      path === coreServices.FEED_OVERLAY_PATH &&
      (stats.uid !== process.geteuid?.() ||
        (stats.mode & 0o022) !== 0 ||
        (directory === dirname(path) && stats.gid !== process.getegid?.()))
    ) {
      throw new Error(
        `Cannot restore the transit feed overlay. Check ownership and write permissions on infra/docker/${directory}.`,
      );
    }
  }
}

/** Creates the private directories a kit file goes into; the erasure directory is always 0700. */
function prepareDirectory(infraDir: string, path: string): void {
  const directory = dirname(join(infraDir, path));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stats = lstatSync(directory);
  if (!stats.isDirectory())
    throw new Error(`infra/docker/${relative(infraDir, directory)} is not a directory`);
  if (path === JOURNAL_FILE) chmodSync(directory, 0o700);
  if (path === coreServices.FEED_OVERLAY_PATH) ensurePlatformPrivateDirectory(directory);
}

function recordKitPath(run: RestoreRun, path: string): void {
  if (!run.state.wrote.includes(path)) {
    run.state.wrote.push(path);
    saveState(run);
  }
}

function restoredSelection(rootDir: string) {
  try {
    return readCatalogPinSet(rootDir);
  } catch {
    throw new Error("The selected transit catalogues changed during recovery");
  }
}

/** Check the launcher's release before fencing a fresh host and again on resume. */
async function checkedOverrideRelease({ deps, kit }: KitContext) {
  const registry = await deps.registry();
  const release = coreServices.releaseServiceFiles(registry.list());
  coreServices.checkOverrideRelease(kit.serviceOverrides, release);
  return release;
}

/**
 * The launcher has switched to the recorded release. Only that release's
 * built-in files and Traefik's supported dynamic files may be restored.
 * Check the destination even for an empty kit: an extra rule could grant access.
 */
export async function serviceOverrideFiles(run: RestoreRun, complete: boolean): Promise<KitFile[]> {
  const { infraDir, kit, state } = run;
  const entries = kit.serviceOverrides;
  const serviceRoot = join(infraDir, "overrides/services");
  if (!entries.length && !pathExists(join(infraDir, "overrides"))) return [];
  try {
    assertDirectoriesOrMissing(infraDir, `${OVERRIDES_PREFIX}check`);
    if (!entries.length) {
      if (pathExists(serviceRoot)) throw new Error("Unexpected overrides");
      return [];
    }
    const release = await checkedOverrideRelease(run);
    const files = entries.map(({ key, bytes }) => ({
      path: OVERRIDES_PREFIX + key,
      bytes,
      mode: 0o600,
    }));
    for (const file of files) assertDirectoriesOrMissing(infraDir, file.path);
    if (!complete) {
      for (const file of files) {
        if (state.wrote.includes(file.path)) removeTemporaryCopies(join(infraDir, file.path));
      }
    }
    const current = coreServices.readServiceOverrides(
      infraDir,
      release,
      undefined,
      coreServices.RECOVERY_OVERRIDE_LIMITS,
    );
    if (current.ignored.length || (complete && current.active.length !== entries.length))
      throw new Error("Unexpected overrides");
    for (const file of current.active) {
      const key = `${file.serviceId}/${file.path}`;
      const path = OVERRIDES_PREFIX + key;
      if (
        !state.wrote.includes(path) ||
        !entries.find((entry) => entry.key === key)?.bytes.equals(file.bytes) ||
        (lstatSync(join(infraDir, path)).mode & 0o777) !== 0o600
      )
        throw new Error("Conflicting override");
    }
    // Preserve the review baseline, never the source installation's state directory.
    return [...files, coreServices.recoveredOverrideHistory(entries)];
  } catch {
    throw new Error(
      "Cannot restore service overrides. Check the recorded release, directory permissions and any files already present. Keep the site private until you verify its access rules.",
    );
  }
}

/** Refuse foreign inputs before writing any file. The checkout defaults never become restore targets. */
function transitFiles(run: RestoreRun): KitFile[] {
  const { infraDir, state, kit, rootDir } = run;
  const overlay = kit.entries.get(coreServices.FEED_OVERLAY_PATH);
  const pair = kit.catalogPins;
  const files: KitFile[] = [];
  assertDirectoriesOrMissing(infraDir, coreServices.FEED_OVERLAY_PATH);
  if (overlay)
    files.push({ path: coreServices.FEED_OVERLAY_PATH, bytes: overlay.bytes, mode: 0o600 });
  else if (pathExists(join(infraDir, coreServices.FEED_OVERLAY_PATH)))
    throw new Error("A local transit feed overlay is already present. Restore on a fresh host.");

  assertDirectoriesOrMissing(infraDir, CATALOG_POINTER);
  const store = join(infraDir, "catalog-pins");
  if (pathExists(store) && readdirSync(store).length) {
    if (!pair || !state.wrote.includes(CATALOG_POINTER))
      throw new Error("The transit catalogue store is not empty. Restore on a fresh host.");
    const current = restoredSelection(rootDir);
    if (current && current.generationId !== pair.generationId)
      throw new Error("The selected transit catalogues differ from this backup");
  }
  checkCheckoutDefaults(run);
  return files;
}

function checkCheckoutDefaults(run: RestoreRun): void {
  const { infraDir, rootDir, kit } = run;
  if (CATALOG_SEEDS.some((path) => pathExists(join(infraDir, path)))) {
    // A checkout's tracked defaults can predate the selected pair. Only a
    // complete, valid pair may remain, and only under a restored selection.
    if (!run.release && kit.catalogPins) {
      try {
        if (preflightCatalogPinInitialization(rootDir)) return;
      } catch {
        throw new Error("The checkout's transit catalogue lock files are incomplete or invalid");
      }
    }
    throw new Error(
      "The host already has transit catalogue lock files. Restore with an empty catalogue store and no bootstrap files.",
    );
  }
}

/** The bootstrap takes its own MOTIS lease, before the all-services restore lease. */
async function initializeRestoredCatalogues(run: RestoreRun): Promise<void> {
  const { infraDir, rootDir, kit } = run;
  if (!kit.catalogPins) return;
  recordKitPath(run, CATALOG_POINTER);
  ensurePlatformPrivateDirectory(join(infraDir, "catalog-pins"));
  provisionControlDirectories(infraDir);
  const installation = openControlInstallation({
    infraDir,
    role: "host-cli",
    serviceIds: ["motis"],
  });
  try {
    const restored = await initializeManagedCatalogPins({
      rootDir,
      installation,
      restored: kit.catalogPins,
    });
    if (restored?.generationId !== kit.catalogPins.generationId)
      throw new Error("The selected transit catalogues differ from this backup");
  } finally {
    closeControlInstallation(installation);
  }
}

/** An interruption may leave the restored inputs unattended before first start. */
export function verifyRestoredTransit(run: RestoreRun): void {
  const { kit, rootDir, infraDir } = run;
  const overlay = kit.entries.get(coreServices.FEED_OVERLAY_PATH);
  try {
    const local = coreServices.readRecoveryFeedOverlay(infraDir);
    if (overlay ? !local?.equals(overlay.bytes) : local !== null) throw new Error();
  } catch {
    throw new Error("The local transit feed overlay changed during recovery");
  }
  checkCheckoutDefaults(run);
  if (kit.catalogPins) {
    if (restoredSelection(rootDir)?.generationId !== kit.catalogPins.generationId)
      throw new Error("The selected transit catalogues changed during recovery");
  } else if (pathExists(join(infraDir, CATALOG_POINTER))) {
    throw new Error("Unexpected transit catalogues appeared during recovery");
  }
}

/**
 * Step 2: the recovery kit. Chooses the journal, refuses before writing
 * anything when a kit file exists that this run did not write, then writes
 * each file after listing it in the progress file. `.env` is the kit's with
 * this host's user and instance directory and no provider approvals.
 */
async function writeRecoveryKitFiles(run: RestoreRun): Promise<boolean> {
  const { infraDir, kit, deps, state } = run;
  // A first run checked the kit before it fenced the host; a resume checks it here.
  const checked = run.checked ?? (await checkKit(run));
  if (checked === null) return false;
  const { journalKit, hostDir } = checked;

  const paths = coreServices.RECOVERY_KIT_PATHS;
  const kitEnv = kitBytes(kit, paths.env).toString("utf8");
  const owner = coreServices.checkoutOwner(infraDir);
  // A nonempty environment pin overrides the database reset in restore replay.
  // Leave credentials and provider choices in place for the operator's review.
  const flags = [
    "DATA_USE_ALLOW_NON_COMMERCIAL",
    "DATA_USE_ALLOW_GREY_AREA",
    "BASEMAP_ONLINE_APPROVED",
    "MAPTILER_SATELLITE_PROXY_APPROVED",
  ];
  const saved = parseEnv(kitEnv);
  const reset: Record<string, string> = {};
  if (saved.DATA_USE_APPROVED_SOURCES) reset.DATA_USE_APPROVED_SOURCES = "";
  for (const key of flags) {
    const value = saved[key]?.trim();
    if (value && value !== "false" && value !== "0") reset[key] = "";
  }
  const env = rewriteEnvAssignments(
    kitEnv,
    {
      ...reset,
      UID: String(owner.uid),
      GID: String(owner.gid),
      OPENMAPX_HOST_DIR: hostDir,
    },
    ["OPENMAPX_HOST_DIR"],
  );

  const selection = kit.entries.get("service-selection.json");
  const configuration = kit.entries.get(coreServices.RECOVERY_KIT_CONFIGURATION_PATH);
  const files: KitFile[] = [
    { path: ENV_FILE, bytes: Buffer.from(env.text), mode: 0o600 },
    {
      path: coreServices.RESTORE_INSTANCE_PLATFORM_FILE,
      bytes: kitBytes(kit, paths.platform),
      mode: 0o600,
    },
    { path: coreServices.INSTANCE_ID_FILE, bytes: kitBytes(kit, paths.instanceId), mode: 0o644 },
    ...(configuration
      ? [
          {
            path: coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE,
            bytes: configuration.bytes,
            mode: 0o600,
          },
        ]
      : []),
    ...(selection
      ? [
          {
            path: relative(infraDir, coreServices.serviceSelectionPath(infraDir)),
            bytes: selection.bytes,
            mode: 0o600,
          },
        ]
      : []),
    ...keyPaths().map((path) => ({ path, bytes: kitBytes(kit, path), mode: 0o444 })),
    { path: JOURNAL_FILE, bytes: kitBytes(journalKit, paths.journal), mode: 0o600 },
    ...transitFiles(run),
    ...(await serviceOverrideFiles(run, false)),
    ...operatorFiles().flatMap((path) => {
      const entry = kit.entries.get(path);
      return entry ? [{ path, bytes: entry.bytes, mode: (entry.mode & 0o600) | 0o400 }] : [];
    }),
  ];
  for (const file of files) {
    assertDirectoriesOrMissing(infraDir, file.path);
    if (!state.wrote.includes(file.path) && pathExists(join(infraDir, file.path))) {
      throw new Error(
        `infra/docker/${file.path} exists, and this restore-instance run did not write it; reset and start again`,
      );
    }
  }
  for (const file of files) removeTemporaryCopies(join(infraDir, file.path));

  for (const file of files) {
    recordKitPath(run, file.path);
    prepareDirectory(infraDir, file.path);
    const target = join(infraDir, file.path);
    if (file.path === coreServices.RESTORE_INSTANCE_PLATFORM_FILE) {
      atomicWrite(target, file.bytes.toString("utf8"), 0o600);
    } else {
      writeFileReplacing(target, file.bytes, file.mode);
    }
  }
  await initializeRestoredCatalogues(run);
  for (const key of env.changed) deps.print(`Rewrote ${key} in infra/docker/.env for this host`);
  // Later steps, and the release resolution, read the kit's settings.
  deps.loadEnv();
  return true;
}

/** Step 3: the extension records and the files they vouch for. */
async function restoreExtensions(run: RestoreRun): Promise<boolean> {
  const { name, directory, manifest } = run.backup;
  const component = manifest.components.find(
    (candidate): candidate is coreServices.BackupExtensionStateComponent =>
      candidate.kind === "extension-state",
  );
  if (!component) throw new Error(`Backup ${name} has no extension state`);
  const { extensions } = await coreServices.restoreExtensionState(
    run.infraDir,
    join(directory, component.file),
    { allowExisting: "verify", expected: component.extensions },
  );
  coreServices.restoreExtensionValues(run.infraDir, run.kit.entries);
  run.deps.print(
    extensions.length === 0
      ? "The backup has no extensions"
      : `Restored the extension state of ${extensions.map((extension) => extension.id).join(", ")}`,
  );
  return true;
}

/** The steps that write files only, in order. Each returns false when it stopped on purpose. */
export const FILE_STEPS: ReadonlyArray<{
  step: RestoreInstanceStep;
  title: string;
  run: (run: RestoreRun) => Promise<boolean>;
}> = [
  { step: "2", title: "recovery kit", run: writeRecoveryKitFiles },
  { step: "3", title: "extension state", run: restoreExtensions },
];
