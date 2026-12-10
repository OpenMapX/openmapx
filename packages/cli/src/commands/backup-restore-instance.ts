/**
 * `openmapx backup restore-instance <name>`: rebuilds an instance on a fresh
 * host from one instance backup in the local store, in the backup's own
 * release. Every step is recorded in `infra/docker/state/restore-instance.json`,
 * whose open record keeps every other render and start away, and a run that
 * stops is continued with `--resume` from the step that did not finish.
 *
 * Steps 1 to 3 write files only: the progress file, the recovery kit and the
 * extension state. Nothing runs on the host before them.
 */
import { randomBytes, randomUUID } from "node:crypto";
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
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { atomicWrite } from "@openmapx/core/release-files";
import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import { execa } from "execa";
import {
  assertValidBackupName,
  type BackupManifest,
  backupIntegrityProblems,
  componentFileProblem,
  isValidBackupName,
  readBackupManifest,
  sha256File,
} from "../lib/backup-common";
import { cliProcessOptions } from "../lib/execution-deadline";
import { ownContainerId } from "../lib/host-attempt-takeover";
import { loadInfraEnv } from "../lib/infra-env";
import { type reexecInImage, reexecInRelease } from "../lib/launcher-reexec";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { releaseResolutionDocker } from "../lib/release";
import { unsafeInstanceCharacter } from "./init";

type RecoveryKit = coreServices.RecoveryKit;
type RestoreInstanceState = coreServices.RestoreInstanceState;
type RestoreInstanceStep = coreServices.RestoreInstanceStep;

/** Runs this command again in the release `selector` names; resolves to that run's exit code. */
export type RestoreInstanceReexecute = (
  selector: string,
  argv: readonly string[],
  options?: { manifestDigest?: string },
) => Promise<number>;

export interface RestoreInstanceInput {
  infraDir: string;
  name: string;
  resume: boolean;
  yes: boolean;
  localRelease: boolean;
  ask: (question: string) => Promise<boolean>;
  reexecute: RestoreInstanceReexecute;
  /** The arguments a re-executed run is given; this process's own by default. */
  argv?: readonly string[];
}

/** What a run reaches outside its files, replaced in tests. */
export interface RestoreInstanceDeps {
  docker(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  ownContainerId(): Promise<string | null>;
  euid(): number | undefined;
  /** The group of the Docker socket; throws when it cannot be read. */
  dockerSocketGroup(): number;
  /** Fills this process's environment from `infra/docker/.env`. */
  loadEnv(): void;
  print(line: string): void;
  error(line: string): void;
}

const DOCKER_SOCKET = "/var/run/docker.sock";
const ENV_FILE = ".env";
const JOURNAL_FILE = "data/erasure/journal.jsonl";
const JOURNAL_QUESTION = "Is this the newest backup on any target? Erasures after it are lost.";
const LOCAL_RELEASE_REFUSAL =
  "This backup was made by a locally built release; pass --local-release to restore it with this CLI";
const NO_LAUNCHER_REFUSAL =
  "Run restore-instance through the openmapx launcher, which can switch to the backup's release";
const NO_CONTAINER_ID = "Cannot identify this launcher container; run openmapx control status";
const NO_SELECTOR = "This backup's release has no registry digest and no version to select it by";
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

function defaultDeps(rootDir: string): RestoreInstanceDeps {
  return {
    docker: async (args) => {
      const result = await execa("docker", [...args], {
        ...cliProcessOptions(60_000),
        reject: false,
      });
      return {
        exitCode: result.exitCode ?? 1,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
      };
    },
    ownContainerId: () => ownContainerId(),
    euid: () => process.geteuid?.(),
    dockerSocketGroup: () => statSync(DOCKER_SOCKET).gid,
    loadEnv: () => loadInfraEnv(rootDir),
    print: (line) => log.info(line),
    error: (line) => log.err(line),
  };
}

/**
 * The selector that names a backup's release in the registry: its registry
 * digest, or, when none was recorded, its release id when that is a product
 * version.
 */
export function backupReleaseSelector(release: {
  release: string;
  ociDigest: string | null;
}): string {
  if (release.ociDigest !== null) return `sha256:${release.ociDigest}`;
  if (coreServices.PRODUCT_VERSION_PATTERN.test(release.release)) return release.release;
  throw new Error(NO_SELECTOR);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** Whether every file a manifest lists is a regular file of the listed size. */
function filesPresent(directory: string, manifest: BackupManifest): boolean {
  return [...manifest.components, ...manifest.foreignComponents].every((component) => {
    try {
      const stats = lstatSync(join(directory, component.file));
      return stats.isFile() && stats.size === component.sizeBytes;
    } catch {
      return false;
    }
  });
}

/**
 * The newest instance backup in the local store that is not corrupt: a
 * readable manifest naming its own directory, a recovery kit, and every file
 * it lists present at its size. A fresh host takes its erasure journal from
 * it. Null when the store holds none.
 */
export function journalSourceBackup(infraDir: string): { name: string; createdAt: string } | null {
  const store = join(infraDir, "backups");
  let names: string[];
  try {
    names = readdirSync(store);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  let newest: { name: string; createdAt: string; time: number } | null = null;
  for (const name of names) {
    if (!isValidBackupName(name)) continue;
    const directory = join(store, name);
    let manifest: BackupManifest;
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      manifest = readBackupManifest(join(directory, "manifest.json"));
    } catch {
      continue;
    }
    if (manifest.name !== name || manifest.scope !== "instance") continue;
    if (!manifest.components.some((component) => component.kind === "recovery-kit")) continue;
    if (!filesPresent(directory, manifest)) continue;
    const time = Date.parse(manifest.createdAt);
    if (newest === null || time > newest.time || (time === newest.time && name > newest.name)) {
      newest = { name, createdAt: manifest.createdAt, time };
    }
  }
  return newest === null ? null : { name: newest.name, createdAt: newest.createdAt };
}

interface StoredBackup {
  name: string;
  directory: string;
  manifestPath: string;
  manifest: BackupManifest;
}

function readStoredBackup(infraDir: string, name: string): StoredBackup {
  assertValidBackupName(name);
  const directory = join(infraDir, "backups", name);
  const manifestPath = join(directory, "manifest.json");
  const manifest = readBackupManifest(manifestPath);
  if (manifest.name !== name)
    throw new Error(`The manifest of backup ${name} names another backup`);
  return { name, directory, manifestPath, manifest };
}

function kitComponent(backup: StoredBackup): coreServices.BackupRecoveryKitComponent {
  const component = backup.manifest.components.find(
    (candidate): candidate is coreServices.BackupRecoveryKitComponent =>
      candidate.kind === "recovery-kit",
  );
  if (!component) {
    throw new Error(
      `Backup ${backup.name} has no recovery kit; restore-instance needs an instance backup`,
    );
  }
  return component;
}

function readKit(backup: StoredBackup): Promise<RecoveryKit> {
  return coreServices.readRecoveryKit(join(backup.directory, kitComponent(backup).file));
}

/** The bytes of a kit entry the kit reader guarantees. */
function kitBytes(kit: RecoveryKit, path: string): Buffer {
  const entry = kit.entries.get(path);
  if (!entry) throw new Error(`The recovery kit has no ${path}`);
  return entry.bytes;
}

/**
 * Re-executes in the backup's release unless this run already is that
 * release: returns the re-executed run's exit code, or null to go on here.
 */
async function switchToBackupRelease(
  input: RestoreInstanceInput,
  deps: RestoreInstanceDeps,
  backup: StoredBackup,
): Promise<number | null> {
  const release = backup.manifest.release;
  if (release === null) {
    if (!input.localRelease) throw new Error(LOCAL_RELEASE_REFUSAL);
    return null;
  }
  const canonical = `sha256:${release.manifestDigest}`;
  if (process.env.OPENMAPX_LAUNCHER_RELEASE === canonical) {
    deps.print(`Running restore-instance in release ${release.release} (${canonical})`);
    return null;
  }
  if (process.env.OPENMAPX_LAUNCHER_VERSION === undefined) throw new Error(NO_LAUNCHER_REFUSAL);
  const selector = backupReleaseSelector(release);
  // The launcher passes only its own variables, and this host has no `.env`
  // yet: the backup's manifest repository comes from its kit.
  const env = parseEnv(
    kitBytes(await readKit(backup), coreServices.RECOVERY_KIT_PATHS.env).toString("utf8"),
  );
  const repository = env[coreServices.RELEASE_REPOSITORY_ENV];
  if (repository) process.env[coreServices.RELEASE_REPOSITORY_ENV] = repository;
  return input.reexecute(selector, input.argv ?? process.argv.slice(2), {
    manifestDigest: canonical,
  });
}

/** What the kit's checks read: the run's input, the backup and its kit. */
interface KitContext {
  input: RestoreInstanceInput;
  deps: RestoreInstanceDeps;
  infraDir: string;
  rootDir: string;
  backup: StoredBackup;
  kit: RecoveryKit;
}

/** What the kit's checks decided: the journal's kit and the instance directory `.env` names. */
interface KitChecks {
  journalKit: RecoveryKit;
  hostDir: string;
}

/** One restore-instance run in this process. */
interface RestoreRun extends KitContext {
  /** The launcher container this run is in; null outside the launcher. */
  launcherContainerId: string | null;
  state: RestoreInstanceState;
  /** Set when this process already checked the kit, before it created the progress file. */
  checked: KitChecks | null;
}

function saveState(run: RestoreRun): void {
  coreServices.writeRestoreInstanceState(run.infraDir, run.state);
}

function recordStep(run: RestoreRun, step: RestoreInstanceStep): void {
  run.state.steps[step] = { at: new Date().toISOString() };
  saveState(run);
}

/** Refuses a host whose compose project already has containers or volumes. */
async function assertNoComposeObjects(deps: RestoreInstanceDeps): Promise<void> {
  const filter = `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`;
  for (const args of [
    ["container", "ls", "--all", "--quiet", "--filter", filter],
    ["volume", "ls", "--quiet", "--filter", filter],
  ]) {
    const result = await deps.docker(args);
    if (result.exitCode !== 0) {
      throw new Error(
        `docker ${args.slice(0, 2).join(" ")} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
    if (result.stdout.trim() !== "") {
      throw new Error(
        `The compose project ${coreServices.STACK_PROJECT} already has containers or volumes on this host; restore-instance needs a fresh host`,
      );
    }
  }
}

/**
 * Step 1: the preconditions, then the progress file, created only when none
 * exists. A first run also checks the kit and asks about the journal before
 * it creates the file, so a backup refused for good leaves the host unfenced.
 * A resume checks the same backup instead, and neither the host's emptiness
 * nor its keys. Returns "complete" for a run that already completed and
 * "stopped" when the journal's backup was not confirmed.
 */
async function startOrResume(
  input: RestoreInstanceInput,
  deps: RestoreInstanceDeps,
  infraDir: string,
  backup: StoredBackup,
  launcherContainerId: string | null,
): Promise<RestoreRun | "complete" | "stopped"> {
  const rootDir = resolve(infraDir, "..", "..");
  const owner = coreServices.checkoutOwner(infraDir);
  const euid = deps.euid();
  if (euid === undefined || euid === 0 || euid !== owner.uid) {
    throw new Error(`Run restore-instance as the owner of ${rootDir} (uid ${owner.uid})`);
  }
  const { manifest, name } = backup;
  if (manifest.scope !== "instance") {
    throw new Error(
      `Backup ${name} is a ${manifest.scope} backup; restore-instance needs an instance backup`,
    );
  }
  const refusal = coreServices.fullRestoreRefusal(manifest);
  if (refusal) throw new Error(refusal);
  // The manifest's own ceiling; the kit's retention applies once its settings are read.
  const expiry = coreServices.backupRetentionExpiry(manifest.createdAt, 36500, manifest.expiresAt);
  if (Date.parse(expiry) < Date.now()) {
    throw new Error(`Backup ${name} expired on ${expiry} and cannot be restored`);
  }
  const problems = await backupIntegrityProblems(backup.directory, manifest);
  if (problems.length > 0) {
    throw new Error(`Backup ${name} does not match its manifest: ${problems.join("; ")}`);
  }
  const kit = await readKit(backup);
  const manifestSha256 = await sha256File(backup.manifestPath);
  const cliRelease = process.env.OPENMAPX_LAUNCHER_RELEASE || null;

  if (input.resume) {
    const state = coreServices.readRestoreInstanceState(infraDir);
    if (state === null) {
      throw new Error("No restore-instance run is open on this host; start one without --resume");
    }
    if (state.backup !== name) {
      throw new Error(`The open restore-instance run restores backup ${state.backup}, not ${name}`);
    }
    if (state.manifestSha256 !== manifestSha256) {
      throw new Error(
        `The manifest of backup ${name} changed since the open run started; reset and start again`,
      );
    }
    if (state.cliRelease !== cliRelease) {
      throw new Error(
        `The open restore-instance run started in release ${state.cliRelease ?? "of this checkout"}, and only that release resumes it`,
      );
    }
    if (state.completedAt !== null) {
      deps.print(`The restore-instance run of backup ${name} completed at ${state.completedAt}`);
      return "complete";
    }
    return {
      input,
      deps,
      infraDir,
      rootDir,
      backup,
      kit,
      launcherContainerId,
      state,
      checked: null,
    };
  }

  const open = coreServices.readRestoreInstanceState(infraDir);
  if (open !== null) {
    throw new Error(
      open.completedAt === null
        ? `A restore-instance run of backup ${open.backup} is already open on this host; pass --resume to continue it`
        : `This host was already restored from backup ${open.backup}; restore-instance needs a fresh host`,
    );
  }
  await assertNoComposeObjects(deps);
  if (pathExists(join(infraDir, "secrets", "secrets-key"))) {
    throw new Error(
      "infra/docker/secrets/secrets-key exists; restore-instance needs a fresh host, where nothing was rendered",
    );
  }
  const checked = await checkKit({ input, deps, infraDir, rootDir, backup, kit });
  if (checked === null) return "stopped";
  const now = new Date().toISOString();
  const state: RestoreInstanceState = {
    version: 1,
    runId: randomUUID(),
    backup: name,
    manifestSha256,
    cliRelease,
    startedAt: now,
    steps: { "1": { at: now } },
    wrote: [],
    lease: null,
    completedAt: null,
  };
  coreServices.writeRestoreInstanceState(infraDir, state, { exclusive: true });
  return { input, deps, infraDir, rootDir, backup, kit, launcherContainerId, state, checked };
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
async function readJournalSourceKit(run: KitContext, sourceName: string): Promise<RecoveryKit> {
  const restored = run.backup;
  const source = readStoredBackup(run.infraDir, sourceName);
  if (
    source.manifest.keys.secretsKey !== restored.manifest.keys.secretsKey ||
    source.manifest.keys.erasureJournalKey !== restored.manifest.keys.erasureJournalKey
  ) {
    throw new Error(
      `The newest instance backup ${source.name}, whose erasure journal a restore uses, belongs to another key set than ${restored.name}`,
    );
  }
  const problem = await componentFileProblem(source.directory, kitComponent(source));
  if (problem) throw new Error(`Backup ${source.name} does not match its manifest: ${problem}`);
  return readKit(source);
}

/** The question about the journal: whether the newest backup in the store is the newest anywhere. */
async function chooseJournalKit(run: KitContext): Promise<RecoveryKit | null> {
  const { input, deps } = run;
  const source = journalSourceBackup(run.infraDir);
  if (source === null || source.name === run.backup.name) return run.kit;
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
  const kit = await readJournalSourceKit(run, source.name);
  if (Date.parse(run.backup.manifest.createdAt) < Date.parse(kit.journal.coverageStartedAt)) {
    throw new Error(
      `Backup ${run.backup.name} predates the erasure journal coverage of ${source.name} and cannot be restored safely`,
    );
  }
  return kit;
}

/** The kit's retention, from its saved platform settings and its `.env`. */
function kitRetentionDays(kit: RecoveryKit, env: Record<string, string | undefined>): number {
  const saved = coreServices.platformConfigurationSchema.safeParse(kit.platform);
  if (!saved.success) {
    throw new Error(
      `The recovery kit's platform.json is not valid in this release (${saved.error.issues[0]?.path.join(".") || "record"})`,
    );
  }
  try {
    return coreServices.resolvePlatformConfiguration({ saved: saved.data, env }).values
      .backupRetentionDays;
  } catch {
    throw new Error("The recovery kit's platform settings are not valid in this release");
  }
}

/**
 * The checks a backup's kit fails for good, before anything of it is
 * written: the journal's backup (asked), its key set and coverage, the
 * kit's platform settings and retention, and the instance directory `.env`
 * will name. Null when the journal's backup was not confirmed.
 */
async function checkKit(context: KitContext): Promise<KitChecks | null> {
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
  if (removed) fsyncDirectory(directory);
}

interface KitFile {
  /** Relative to `infra/docker`. */
  path: string;
  bytes: Buffer;
  mode: number;
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
  fsyncDirectory(directory);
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
}

/**
 * Step 2: the recovery kit. Chooses the journal, refuses before writing
 * anything when a kit file exists that this run did not write, then writes
 * each file after listing it in the progress file. `.env` is the kit's with
 * this host's user, Docker group and instance directory.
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
  let dockerGid: number;
  try {
    dockerGid = deps.dockerSocketGroup();
  } catch (error) {
    throw new Error(
      `The group of the Docker socket ${DOCKER_SOCKET} cannot be read (${(error as Error).message}), so DOCKER_GID cannot be set`,
    );
  }
  const env = rewriteEnvAssignments(
    kitEnv,
    {
      UID: String(owner.uid),
      GID: String(owner.gid),
      DOCKER_GID: String(dockerGid),
      OPENMAPX_HOST_DIR: hostDir,
    },
    ["OPENMAPX_HOST_DIR"],
  );

  const selection = kit.entries.get("service-selection.json");
  const files: KitFile[] = [
    { path: ENV_FILE, bytes: Buffer.from(env.text), mode: 0o600 },
    {
      path: coreServices.RESTORE_INSTANCE_PLATFORM_FILE,
      bytes: kitBytes(kit, paths.platform),
      mode: 0o600,
    },
    { path: coreServices.INSTANCE_ID_FILE, bytes: kitBytes(kit, paths.instanceId), mode: 0o644 },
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
    if (!state.wrote.includes(file.path)) {
      state.wrote.push(file.path);
      saveState(run);
    }
    prepareDirectory(infraDir, file.path);
    const target = join(infraDir, file.path);
    if (file.path === coreServices.RESTORE_INSTANCE_PLATFORM_FILE) {
      atomicWrite(target, file.bytes.toString("utf8"), 0o600);
    } else {
      writeFileReplacing(target, file.bytes, file.mode);
    }
  }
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
  run.deps.print(
    extensions.length === 0
      ? "The backup has no extensions"
      : `Restored the extension state of ${extensions.map((extension) => extension.id).join(", ")}`,
  );
  return true;
}

/** The steps that write files only, in order. Each returns false when it stopped on purpose. */
const FILE_STEPS: ReadonlyArray<{
  step: RestoreInstanceStep;
  title: string;
  run: (run: RestoreRun) => Promise<boolean>;
}> = [
  { step: "2", title: "recovery kit", run: writeRecoveryKitFiles },
  { step: "3", title: "extension state", run: restoreExtensions },
];

/** Rebuilds the instance from backup `name`; resolves to the command's exit code. */
export async function restoreInstance(
  input: RestoreInstanceInput,
  overrides: Partial<RestoreInstanceDeps> = {},
): Promise<number> {
  const infraDir = resolve(input.infraDir);
  const deps = { ...defaultDeps(resolve(infraDir, "..", "..")), ...overrides };
  try {
    // The manifest is read first, and nothing else, so the backup's release runs every step.
    const backup = readStoredBackup(infraDir, input.name);
    const switched = await switchToBackupRelease(input, deps, backup);
    if (switched !== null) return switched;
    let launcherContainerId: string | null = null;
    if (process.env.OPENMAPX_LAUNCHER_VERSION !== undefined) {
      launcherContainerId = await deps.ownContainerId();
      if (launcherContainerId === null) throw new Error(NO_CONTAINER_ID);
    }
    // A resumed run reads the settings an earlier run wrote.
    if (input.resume) deps.loadEnv();
    const run = await startOrResume(input, deps, infraDir, backup, launcherContainerId);
    if (run === "complete") return 0;
    if (run === "stopped") return 1;
    for (const step of FILE_STEPS) {
      if (run.state.steps[step.step]) continue;
      deps.print(`Step ${step.step}: ${step.title}`);
      if (!(await step.run(run))) return 1;
      recordStep(run, step.step);
    }
    deps.error(
      "This release of restore-instance ends after step 3; steps 4 to 9 cannot run yet. The files steps 1 to 3 wrote stay.",
    );
    return 1;
  } catch (error) {
    deps.error((error as Error).message);
    return 1;
  }
}

async function askOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    log.err(`${question} Nobody can answer on this terminal; pass --yes to answer yes.`);
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    prompt.close();
  }
}

/**
 * Re-executes in the backup's release, resolving it in the manifest
 * repository this process names, which a run on a fresh host took from the
 * backup's kit; there is no `.env` to read it from yet.
 */
export function reexecuteInBackupRelease(
  selector: string,
  argv: readonly string[],
  options: { manifestDigest?: string } = {},
  injected: {
    docker?: coreServices.ReleaseResolutionDocker;
    pull?: (reference: string) => Promise<void>;
    run?: typeof reexecInImage;
  } = {},
): Promise<number> {
  return reexecInRelease(selector, argv, {
    ...options,
    resolve: (named) =>
      coreServices.resolveReleaseManifest(named, {
        repository: process.env[coreServices.RELEASE_REPOSITORY_ENV] || undefined,
        docker: injected.docker ?? releaseResolutionDocker(),
      }),
    ...(injected.pull ? { pull: injected.pull } : {}),
    ...(injected.run ? { run: injected.run } : {}),
  });
}

export function registerRestoreInstanceCommand(backup: Command): void {
  backup
    .command("restore-instance <name>")
    .description(
      "Rebuild this instance on a fresh host from an instance backup in the local store, in the backup's release",
    )
    .option("--resume", "Continue the open run from the step that did not finish")
    .option("--yes", "Answer yes when asked whether the newest backup here is the newest anywhere")
    .option("--local-release", "Restore a backup a locally built release made, with this CLI")
    .action(
      async (
        name: string,
        options: { resume?: boolean; yes?: boolean; localRelease?: boolean },
      ) => {
        const code = await restoreInstance({
          infraDir: repoPaths().infraDir,
          name,
          resume: Boolean(options.resume),
          yes: Boolean(options.yes),
          localRelease: Boolean(options.localRelease),
          ask: askOnTerminal,
          reexecute: reexecuteInBackupRelease,
        });
        if (code !== 0) process.exit(code);
      },
    );
}
